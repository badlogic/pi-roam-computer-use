//! Pictures of one window, also while others cover it; never of the whole screen.

use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::{
	BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject,
	SelectObject,
};
use windows::Win32::Graphics::Imaging::{
	CLSID_WICImagingFactory, GUID_ContainerFormatPng, GUID_WICPixelFormat24bppBGR, GUID_WICPixelFormat32bppBGR,
	IWICBitmapFrameEncode, IWICImagingFactory, WICBitmapEncoderNoCache, WICBitmapInterpolationModeFant,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

use crate::apps::{Frame, Target, Window, target};
use crate::system::desktop_shown;
use crate::wire::{Answer, Failure, Request, failure, fields};

/// The longest edge a model takes without scaling a picture down itself.
const LONGEST_EDGE: u32 = 1568;

/// A picture in memory: 32 bits per pixel, blue first, no row padding, the top row first.
pub struct Picture {
	pub width: u32,
	pub height: u32,
	pub pixels: Vec<u8>,
}

/// The `screenshot` request.
pub fn screenshot(request: &Request) -> Result<Answer, Failure> {
	picture(&target(request)?, request)
}

/// A picture of a target's window as PNG, one pixel per point unless that is too large; of `region`, sharper.
pub fn picture(target: &Target, request: &Request) -> Result<Answer, Failure> {
	let window = &target.window;
	if !window.on_screen {
		let why = "this window is minimized or on another desktop: Windows keeps no picture of it";
		return Err(failure("not_on_screen", why));
	}
	let whole = window.whole();
	let part = match request.region.as_deref() {
		None => whole,
		Some(&[x, y, width, height]) => Frame { x, y, width, height }.inside(&whole),
		Some(_) => return Err(failure("bad_request", "a region is x, y, width, height")),
	};
	if part.width < 1.0 || part.height < 1.0 {
		return Err(failure("bad_request", "the region is outside the window"));
	}
	let most = f64::from(request.size.unwrap_or(LONGEST_EDGE).clamp(64, 4096));
	// A part of a window is asked for to see it better: as sharp as the screen.
	let sharpest = if request.region.is_none() && request.size.is_none() {
		1.0
	} else {
		window.scale
	};
	let scale = f64::min(sharpest, most / part.width.max(part.height));
	let picture = crop(&print(window)?, window, &part);
	let size = [part.width, part.height].map(|points| ((points * scale).round() as u32).max(1));
	let bytes = png(&picture, size[0], size[1])?;
	let described = json!({
		"window": window.fields(), "mimeType": "image/png", "width": size[0], "height": size[1],
		"region": part.numbers(), "pixelsPerPoint": scale,
	});
	Ok(Answer {
		fields: fields(described),
		bytes: Some(bytes),
	})
}

/// The window as it looks now, only to tell whether it changes; nothing where there is no picture of it.
pub fn glance(target: &Target) -> Option<Vec<u8>> {
	let shown = target.window.on_screen && desktop_shown();
	shown
		.then(|| print(&target.window).ok())
		.flatten()
		.map(|picture| picture.pixels)
}

/// Whether the window looks other than `before` within half a second.
pub fn changes(target: &Target, before: &[u8]) -> bool {
	let deadline = Instant::now() + Duration::from_millis(500);
	loop {
		std::thread::sleep(Duration::from_millis(60));
		if glance(target).is_some_and(|now| now != before) {
			return true;
		}
		if Instant::now() > deadline {
			return false;
		}
	}
}

/// Has Windows draw the window as it composes it, covered or not, with what the graphics card drew in it.
const RENDER_FULL_CONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

/// The whole window, its invisible border too.
fn print(window: &Window) -> Result<Picture, Failure> {
	let mut outer = RECT::default();
	unsafe {
		GetWindowRect(window.handle, &mut outer)?;
		let (width, height) = (outer.right - outer.left, outer.bottom - outer.top);
		let info = BITMAPINFO {
			bmiHeader: BITMAPINFOHEADER {
				biSize: size_of::<BITMAPINFOHEADER>() as u32,
				biWidth: width,
				// The top row first.
				biHeight: -height,
				biPlanes: 1,
				biBitCount: 32,
				biCompression: BI_RGB.0,
				..Default::default()
			},
			..Default::default()
		};
		let context = CreateCompatibleDC(None);
		let mut bits = std::ptr::null_mut();
		let bitmap = CreateDIBSection(Some(context), &info, DIB_RGB_COLORS, &mut bits, None, 0);
		let printed = bitmap.map(|bitmap| {
			let before = SelectObject(context, bitmap.into());
			let drawn = PrintWindow(window.handle, context, RENDER_FULL_CONTENT).as_bool();
			let pixels = std::slice::from_raw_parts(bits.cast::<u8>(), (width * height * 4) as usize).to_vec();
			SelectObject(context, before);
			let _ = DeleteObject(bitmap.into());
			drawn.then_some(Picture {
				width: width as u32,
				height: height as u32,
				pixels,
			})
		});
		let _ = DeleteDC(context);
		printed?.ok_or_else(|| failure("failed", "Windows gave no picture of this window"))
	}
}

/// The `part` of a printed window, in the window's points.
fn crop(picture: &Picture, window: &Window, part: &Frame) -> Picture {
	let mut outer = RECT::default();
	let _ = unsafe { GetWindowRect(window.handle, &mut outer) };
	let start =
		|edge: i32, inner: i32, points: f64| (f64::from(inner - edge) + points * window.scale).round().max(0.0) as u32;
	let left = start(outer.left, window.pixels.left, part.x).min(picture.width - 1);
	let top = start(outer.top, window.pixels.top, part.y).min(picture.height - 1);
	let width = ((part.width * window.scale).round() as u32).clamp(1, picture.width - left);
	let height = ((part.height * window.scale).round() as u32).clamp(1, picture.height - top);
	let row = |y: u32| {
		let from = ((top + y) * picture.width + left) as usize * 4;
		&picture.pixels[from..from + width as usize * 4]
	};
	Picture {
		width,
		height,
		pixels: (0..height).flat_map(row).copied().collect(),
	}
}

/// `picture` as PNG of `width` by `height` pixels.
pub fn png(picture: &Picture, width: u32, height: u32) -> Result<Vec<u8>, Failure> {
	unsafe {
		let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_ALL)?;
		let format = &GUID_WICPixelFormat32bppBGR;
		let source = factory.CreateBitmapFromMemory(
			picture.width,
			picture.height,
			format,
			picture.width * 4,
			&picture.pixels,
		)?;
		let scaled = factory.CreateBitmapScaler()?;
		scaled.Initialize(&source, width, height, WICBitmapInterpolationModeFant)?;
		let stream = CreateStreamOnHGlobal(Default::default(), true)?;
		let encoder = factory.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())?;
		encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
		let mut frame: Option<IWICBitmapFrameEncode> = None;
		encoder.CreateNewFrame(&mut frame, std::ptr::null_mut())?;
		let frame = frame.ok_or_else(|| failure("failed", "no PNG from Windows"))?;
		frame.Initialize(None)?;
		frame.SetSize(width, height)?;
		frame.SetPixelFormat(&mut GUID_WICPixelFormat24bppBGR.clone())?;
		frame.WriteSource(&scaled, std::ptr::null())?;
		frame.Commit()?;
		encoder.Commit()?;
		let mut about = STATSTG::default();
		stream.Stat(&mut about, STATFLAG_NONAME)?;
		stream.Seek(0, STREAM_SEEK_SET, None)?;
		let mut bytes = vec![0; about.cbSize as usize];
		stream.Read(bytes.as_mut_ptr().cast(), bytes.len() as u32, None).ok()?;
		Ok(bytes)
	}
}
