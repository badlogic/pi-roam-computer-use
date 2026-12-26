//! The screen as Windows composes it (Desktop Duplication): the newest picture and which rectangles are new, the pointer
//! drawn into it. No border is shown and nothing on the screen notices.

use windows::Win32::Foundation::{HMODULE, POINT, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
	D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
	D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext,
	ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{
	DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
	CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
	DXGI_OUTDUPL_POINTER_SHAPE_INFO, DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR,
	DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
	IDXGIResource,
};
use windows::Win32::Graphics::Gdi::{DISPLAY_DEVICEW, EnumDisplayDevicesW, GetMonitorInfoW, HMONITOR, MONITORINFO};
use windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;
use windows::core::{Interface, PCWSTR, Result};

use crate::changes::Rect;
use crate::clock;
use crate::pixels::Pixels;

/// A display of this computer.
pub struct Display {
	/// Its number in answers: its place in Windows' list.
	pub id: u32,
	pub name: String,
	/// Where it is on the desktop, in pixels.
	pub area: RECT,
	pub main: bool,
	adapter: IDXGIAdapter1,
	output: IDXGIOutput1,
	turned: bool,
}

/// The displays in use, the main one first.
pub fn displays() -> Vec<Display> {
	let mut found = Vec::new();
	unsafe {
		let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
			return found;
		};
		for adapter in (0..).map_while(|at| factory.EnumAdapters1(at).ok()) {
			for output in (0..).map_while(|at| adapter.EnumOutputs(at).ok()) {
				let (Ok(about), Ok(output)) = (output.GetDesc(), output.cast::<IDXGIOutput1>()) else {
					continue;
				};
				if !about.AttachedToDesktop.as_bool() {
					continue;
				}
				let straight = [DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED].contains(&about.Rotation);
				found.push(Display {
					id: found.len() as u32,
					name: monitor_name(&about.DeviceName),
					area: about.DesktopCoordinates,
					main: is_main(about.Monitor),
					adapter: adapter.clone(),
					output,
					turned: !straight,
				});
			}
		}
	}
	found.sort_by_key(|display| !display.main);
	found
}

fn is_main(monitor: HMONITOR) -> bool {
	let mut about = MONITORINFO {
		cbSize: size_of::<MONITORINFO>() as u32,
		..Default::default()
	};
	unsafe { GetMonitorInfoW(monitor, &mut about) }.as_bool() && about.dwFlags & MONITORINFOF_PRIMARY != 0
}

/// The name of the monitor on a display, else the display's own.
fn monitor_name(device: &[u16; 32]) -> String {
	let mut about = DISPLAY_DEVICEW {
		cb: size_of::<DISPLAY_DEVICEW>() as u32,
		..Default::default()
	};
	let named = unsafe { EnumDisplayDevicesW(PCWSTR(device.as_ptr()), 0, &mut about, 0) }.as_bool();
	let units: &[u16] = if named { &about.DeviceString } else { device };
	String::from_utf16_lossy(units).trim_end_matches('\0').to_owned()
}

/// Why there is no new picture.
pub enum Missing {
	/// Nothing changed in the time given.
	Quiet,
	/// The display shows something else now: another size, the lock screen, an administrator's prompt.
	Lost,
}

/// What a wait for the next picture brought: where it is new.
pub type Next = std::result::Result<Vec<Rect>, Missing>;

/// A display being captured.
pub struct Capture {
	duplication: IDXGIOutputDuplication,
	context: ID3D11DeviceContext,
	/// Where a picture goes to be read by the processor.
	shared: ID3D11Texture2D,
	/// The screen without its pointer, and with it.
	bare: Pixels,
	pub shown: Pixels,
	pointer: Pointer,
	/// Nothing has come yet: the first picture is new everywhere.
	first: bool,
	/// When the newest picture came, by the computer's clock in microseconds.
	pub at: u64,
}

impl Capture {
	/// Starts capturing `display`; fails while Windows shows a desktop of its own there.
	pub fn start(display: &Display) -> Result<Self> {
		unsafe {
			let (mut device, mut context) = (None::<ID3D11Device>, None);
			D3D11CreateDevice(
				&display.adapter,
				D3D_DRIVER_TYPE_UNKNOWN,
				HMODULE::default(),
				D3D11_CREATE_DEVICE_BGRA_SUPPORT,
				None,
				D3D11_SDK_VERSION,
				Some(&mut device),
				None,
				Some(&mut context),
			)?;
			let (device, context) = (device.unwrap(), context.unwrap());
			let duplication = display.output.DuplicateOutput(&device)?;
			let mode = duplication.GetDesc().ModeDesc;
			let about = D3D11_TEXTURE2D_DESC {
				Width: mode.Width,
				Height: mode.Height,
				MipLevels: 1,
				ArraySize: 1,
				Format: DXGI_FORMAT_B8G8R8A8_UNORM,
				SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
				Usage: D3D11_USAGE_STAGING,
				CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
				..Default::default()
			};
			let mut shared = None;
			device.CreateTexture2D(&about, None, Some(&mut shared))?;
			let picture = Pixels::new(mode.Width as usize, mode.Height as usize);
			Ok(Capture {
				duplication,
				context,
				shared: shared.unwrap(),
				bare: picture.clone(),
				shown: picture,
				pointer: Pointer::default(),
				first: true,
				at: 0,
			})
		}
	}

	/// Whether `display` can be captured: one turned on its side comes lying down.
	pub fn can(display: &Display) -> bool {
		!display.turned
	}

	/// Waits up to `patience` milliseconds for the next picture.
	pub fn next(&mut self, patience: u32) -> Next {
		let mut about = DXGI_OUTDUPL_FRAME_INFO::default();
		let mut picture = None;
		unsafe {
			if let Err(error) = self.duplication.AcquireNextFrame(patience, &mut about, &mut picture) {
				return Err(if error.code() == DXGI_ERROR_WAIT_TIMEOUT {
					Missing::Quiet
				} else {
					Missing::Lost
				});
			}
			// Never back: one of the pointer alone may be later than the screen's after it, and a viewer drops what is older.
			let at = clock::micros(Some(about.LastPresentTime.max(about.LastMouseUpdateTime)));
			self.at = self.at.max(at);
			let read = self.read(&about, picture.as_ref());
			let released = self.duplication.ReleaseFrame();
			match (read, released) {
				(Ok(rectangles), Ok(())) => Ok(rectangles),
				(Err(error), _) if error.code() != DXGI_ERROR_ACCESS_LOST => {
					eprintln!("computer-use: a picture was lost: {error:?}");
					Err(Missing::Lost)
				}
				_ => Err(Missing::Lost),
			}
		}
	}

	/// Takes over what is new in a picture; answers where.
	unsafe fn read(&mut self, about: &DXGI_OUTDUPL_FRAME_INFO, picture: Option<&IDXGIResource>) -> Result<Vec<Rect>> {
		let mut new = Vec::new();
		unsafe {
			if let Some(picture) = picture
				&& (about.LastPresentTime != 0 || self.first)
			{
				new = if self.first {
					vec![self.bare.whole()]
				} else {
					self.named(about)?
				};
				self.first = false;
				self.copy(&picture.cast()?, &new)?;
			}
			let before = self.pointer.place();
			if about.PointerShapeBufferSize > 0 {
				self.pointer.shape(&self.duplication, about.PointerShapeBufferSize)?;
			}
			if about.LastMouseUpdateTime != 0 {
				self.pointer.at = about
					.PointerPosition
					.Visible
					.as_bool()
					.then_some(about.PointerPosition.Position);
			}
			let pointers = [before, self.pointer.place()].into_iter().flatten();
			let pointers: Vec<Rect> = pointers.map(|place| place.within(&self.bare.whole())).collect();
			new.extend(pointers.into_iter().filter(|place| !place.is_empty()));
		}
		for area in &new {
			self.shown.take(&self.bare, area);
		}
		self.pointer.draw(&mut self.shown);
		Ok(new)
	}

	/// The rectangles Windows names as new: drawn, or moved there from elsewhere.
	unsafe fn named(&self, about: &DXGI_OUTDUPL_FRAME_INFO) -> Result<Vec<Rect>> {
		let whole = self.bare.whole();
		if about.TotalMetadataBufferSize == 0 {
			return Ok(vec![whole]);
		}
		let bytes = about.TotalMetadataBufferSize;
		let mut found = Vec::new();
		unsafe {
			let mut moved = vec![
				Default::default();
				bytes as usize / size_of::<windows::Win32::Graphics::Dxgi::DXGI_OUTDUPL_MOVE_RECT>()
					+ 1
			];
			let mut used = 0;
			self.duplication
				.GetFrameMoveRects(size_of_val(&moved[..]) as u32, moved.as_mut_ptr(), &mut used)?;
			let count = used as usize / size_of_val(&moved[0]);
			found.extend(moved[..count].iter().map(|moved| moved.DestinationRect));
			let mut drawn = vec![RECT::default(); bytes as usize / size_of::<RECT>() + 1];
			self.duplication
				.GetFrameDirtyRects(size_of_val(&drawn[..]) as u32, drawn.as_mut_ptr(), &mut used)?;
			found.extend(&drawn[..used as usize / size_of::<RECT>()]);
		}
		let rectangles = found
			.iter()
			.map(|area| Rect::new(area.left, area.top, area.right, area.bottom).within(&whole));
		Ok(rectangles.filter(|area| !area.is_empty()).collect())
	}

	/// Copies `areas` of the graphics card's picture into memory.
	unsafe fn copy(&mut self, picture: &ID3D11Texture2D, areas: &[Rect]) -> Result<()> {
		unsafe {
			for area in areas {
				let part = D3D11_BOX {
					left: area.left as u32,
					top: area.top as u32,
					front: 0,
					right: area.right as u32,
					bottom: area.bottom as u32,
					back: 1,
				};
				let (x, y) = (part.left, part.top);
				self.context
					.CopySubresourceRegion(&self.shared, 0, x, y, 0, picture, 0, Some(&part));
			}
			let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
			self.context
				.Map(&self.shared, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
			for area in areas {
				let length = area.width() as usize * 4;
				for row in area.top as usize..area.bottom as usize {
					let from = mapped
						.pData
						.cast::<u8>()
						.add(row * mapped.RowPitch as usize + area.left as usize * 4);
					let to = (row * self.bare.width + area.left as usize) * 4;
					self.bare.bytes[to..to + length].copy_from_slice(std::slice::from_raw_parts(from, length));
				}
			}
			self.context.Unmap(&self.shared, 0);
		}
		Ok(())
	}
}

/// The pointer: Windows hands it over apart from the screen where the graphics card draws it.
#[derive(Default)]
struct Pointer {
	at: Option<POINT>,
	about: DXGI_OUTDUPL_POINTER_SHAPE_INFO,
	shape: Vec<u8>,
}

impl Pointer {
	unsafe fn shape(&mut self, from: &IDXGIOutputDuplication, size: u32) -> Result<()> {
		self.shape.resize(size as usize, 0);
		let mut used = 0;
		unsafe { from.GetFramePointerShape(size, self.shape.as_mut_ptr().cast(), &mut used, &mut self.about) }
	}

	/// A monochrome shape holds two pictures, one below the other.
	fn height(&self) -> usize {
		let high = self.about.Height as usize;
		if self.is(DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR.0) || self.is(DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR.0) {
			high
		} else {
			high / 2
		}
	}

	fn is(&self, kind: i32) -> bool {
		self.about.Type == kind as u32
	}

	fn place(&self) -> Option<Rect> {
		let at = self.at.filter(|_| !self.shape.is_empty())?;
		Some(Rect::new(
			at.x,
			at.y,
			at.x + self.about.Width as i32,
			at.y + self.height() as i32,
		))
	}

	fn draw(&self, on: &mut Pixels) {
		let Some(place) = self.place() else { return };
		let seen = place.within(&on.whole());
		for y in seen.top..seen.bottom {
			for x in seen.left..seen.right {
				let at = (y as usize * on.width + x as usize) * 4;
				let pixel: &mut [u8] = &mut on.bytes[at..at + 3];
				self.blend(pixel, (x - place.left) as usize, (y - place.top) as usize);
			}
		}
	}

	/// Draws the pointer's pixel at `x`, `y` over one of the screen.
	fn blend(&self, pixel: &mut [u8], x: usize, y: usize) {
		let pitch = self.about.Pitch as usize;
		if self.is(DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR.0) {
			let own = &self.shape[y * pitch + x * 4..][..4];
			let cover = u32::from(own[3]);
			for channel in 0..3 {
				let mixed = u32::from(own[channel]) * cover + u32::from(pixel[channel]) * (255 - cover);
				pixel[channel] = ((mixed + 127) / 255) as u8;
			}
		} else if self.is(DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR.0) {
			let own = &self.shape[y * pitch + x * 4..][..4];
			for channel in 0..3 {
				pixel[channel] = if own[3] == 0 {
					own[channel]
				} else {
					pixel[channel] ^ own[channel]
				};
			}
		} else {
			let bit = |row: usize| self.shape[row * pitch + x / 8] >> (7 - x % 8) & 1 != 0;
			let (keep, turn) = (bit(y), bit(y + self.height()));
			for channel in pixel {
				*channel = if keep { *channel } else { 0 } ^ if turn { 255 } else { 0 };
			}
		}
	}
}
