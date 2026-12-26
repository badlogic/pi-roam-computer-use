//! The person at this computer while others control it from afar: from the start of the driver to its end it notices each
//! event of the mouse, the keyboard and a touch screen that this driver did not make. It keeps when the last one came, and
//! of keys and buttons which are down until they come up; neither leaves this process. While they use the computer nobody
//! else's input counts. While a program run as administrator is in front Windows tells no ordinary program of its events:
//! then only that there was one, and when.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, Once};
use std::time::Duration;

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::UI::Input::KeyboardAndMouse::{
	GetAsyncKeyState, GetLastInputInfo, LASTINPUTINFO, VIRTUAL_KEY, VK_CAPITAL, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
	VK_XBUTTON1, VK_XBUTTON2,
};
use windows::Win32::UI::Input::{
	GetRawInputData, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RID_HEADER, RID_INPUT, RIDEV_INPUTSINK,
	RIM_TYPEKEYBOARD, RIM_TYPEMOUSE, RegisterRawInputDevices,
};
use windows::Win32::UI::WindowsAndMessaging::{
	CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW, HWND_MESSAGE, MSG,
	RI_KEY_BREAK, RegisterClassW, WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT, WNDCLASSW,
};
use windows::core::{Result, w};

use crate::apps::owner;
use crate::session::elevated_above;

/// On every event this driver makes. What carries no such mark is the person's: Windows names no device for a program's
/// events, but neither does it for those of some touchpads.
pub const OWN: usize = 0x6d61_6363;

/// When the person last did something, in milliseconds since Windows started; 0 while nothing was seen.
static LAST: AtomicU64 = AtomicU64::new(0);

/// When this driver last sent something, likewise.
static SENT: AtomicU64 = AtomicU64::new(0);

/// When an event of theirs came last, likewise.
static HEARD: AtomicU64 = AtomicU64::new(0);

/// How long something down counts as held without another event. A key can stay down for Windows though nobody holds it, as
/// when the computer locks or sleeps under it: that must not keep everyone out for good.
const HELD: u64 = 10_000;

/// The keys and buttons they hold.
static DOWN: Mutex<Vec<u16>> = Mutex::new(Vec::new());

/// Whether their input is noticed.
static NOTICED: AtomicBool = AtomicBool::new(false);

/// For how long after their last event the others stay out.
const RESTS: Duration = Duration::from_secs(1);

/// A mouse, a keyboard, a pen and a touch screen, by their USB HID page and usage.
const DEVICES: [(u16, u16); 4] = [(1, 2), (1, 6), (0x0d, 2), (0x0d, 4)];

/// Notices the person's input from now on, on a thread of its own.
pub fn watch() {
	static ONCE: Once = Once::new();
	ONCE.call_once(|| {
		std::thread::spawn(|| {
			if let Err(error) = listen() {
				eprintln!("computer-use: the person's own input can't be told: {error:?}");
			}
			NOTICED.store(false, Ordering::Relaxed);
		});
	});
}

/// Whether the person's input is noticed: without that nobody controls this computer from afar.
pub fn is_noticed() -> bool {
	NOTICED.load(Ordering::Relaxed)
}

/// Whether the person uses the computer now: until a second after their last event, and while they hold a button or key.
pub fn uses() -> bool {
	if idle() >= RESTS && is_administrator_in_front() {
		notice_unseen();
	}
	let since = unsafe { GetTickCount64() }.saturating_sub(HEARD.load(Ordering::Relaxed));
	// Asked in any case: it drops what came up unseen.
	if idle() >= RESTS && holds() && since < HELD {
		LAST.store(unsafe { GetTickCount64() }, Ordering::Relaxed);
	}
	idle() < RESTS
}

/// How long ago the person last used the computer; very long where nothing was seen since this program started.
pub fn idle() -> Duration {
	since(&LAST)
}

/// How long ago this driver last sent something: only a viewer's input is ever sent.
pub fn since_sent() -> Duration {
	since(&SENT)
}

fn since(when: &AtomicU64) -> Duration {
	match when.load(Ordering::Relaxed) {
		0 => Duration::MAX,
		when => Duration::from_millis(unsafe { GetTickCount64() }.saturating_sub(when)),
	}
}

/// Notes that this driver sent something: it counts as the last input of all, too.
pub fn sent() {
	SENT.store(unsafe { GetTickCount64() }, Ordering::Relaxed);
}

/// Takes the last input of all for the person's, unless this driver sent something about then.
fn notice_unseen() {
	let mut last = LASTINPUTINFO {
		cbSize: size_of::<LASTINPUTINFO>() as u32,
		..Default::default()
	};
	if unsafe { GetLastInputInfo(&mut last) }.as_bool() {
		let at = whole_time(unsafe { GetTickCount64() }, last.dwTime);
		if at > SENT.load(Ordering::Relaxed) + ABOUT {
			LAST.fetch_max(at, Ordering::Relaxed);
		}
	}
}

/// How long after this driver sent something Windows may still count it.
const ABOUT: u64 = 200;

/// The whole of a time a moment before `now` of which only the lower half is told.
fn whole_time(now: u64, part: u32) -> u64 {
	now - u64::from((now as u32).wrapping_sub(part))
}

/// Whether a program run as administrator is in front: it gets the keyboard, and Windows drops what others send meanwhile.
pub fn is_administrator_in_front() -> bool {
	let front = unsafe { GetForegroundWindow() };
	!front.is_invalid() && elevated_above(owner(front).0)
}

/// Whether they hold `key` now: a modifier on either side.
pub fn holds_key(key: u16) -> bool {
	DOWN.lock().unwrap().contains(&key)
}

fn used_now() {
	let now = unsafe { GetTickCount64() };
	LAST.store(now, Ordering::Relaxed);
	HEARD.store(now, Ordering::Relaxed);
}

/// Whether they still hold something they pressed. Where it came up under a screen of Windows' own nobody said so here.
fn holds() -> bool {
	let mut down = DOWN.lock().unwrap();
	down.retain(|key| is_down(*key));
	!down.is_empty()
}

fn is_down(key: u16) -> bool {
	unsafe { GetAsyncKeyState(key.into()) < 0 }
}

/// Takes the news of every device in a window nobody sees, until the process ends.
fn listen() -> Result<()> {
	unsafe {
		let name = w!("computer-use-person");
		let class = WNDCLASSW {
			lpfnWndProc: Some(heard),
			lpszClassName: name,
			..Default::default()
		};
		RegisterClassW(&class);
		let (extra, style) = (WINDOW_EX_STYLE(0), WINDOW_STYLE(0));
		let window = CreateWindowExW(
			extra,
			name,
			None,
			style,
			0,
			0,
			0,
			0,
			Some(HWND_MESSAGE),
			None,
			None,
			None,
		)?;
		let devices = DEVICES.map(|(page, usage)| RAWINPUTDEVICE {
			usUsagePage: page,
			usUsage: usage,
			// Also while other windows are in front.
			dwFlags: RIDEV_INPUTSINK,
			hwndTarget: window,
		});
		RegisterRawInputDevices(&devices, size_of::<RAWINPUTDEVICE>() as u32)?;
		// Whoever holds something already has it from the start: this driver holds nothing yet.
		let down: Vec<u16> = (1..0xff).filter(|key| counts(*key) && is_down(*key)).collect();
		if !down.is_empty() {
			used_now();
		}
		DOWN.lock().unwrap().extend(down);
		NOTICED.store(true, Ordering::Relaxed);
		let mut message = MSG::default();
		while GetMessageW(&mut message, None, 0, 0).as_bool() {
			DispatchMessageW(&message);
		}
	}
	Ok(())
}

unsafe extern "system" fn heard(window: HWND, message: u32, first: WPARAM, second: LPARAM) -> LRESULT {
	unsafe {
		if message == WM_INPUT {
			notice(HRAWINPUT(second.0 as _));
		}
		DefWindowProcW(window, message, first, second)
	}
}

/// Takes one event, unless it is this driver's.
unsafe fn notice(event: HRAWINPUT) {
	unsafe {
		let mut head = RAWINPUTHEADER::default();
		let head_size = size_of::<RAWINPUTHEADER>() as u32;
		let mut room = head_size;
		if GetRawInputData(event, RID_HEADER, Some((&raw mut head).cast()), &mut room, head_size) != head_size {
			return used_now();
		}
		if head.dwType != RIM_TYPEMOUSE.0 && head.dwType != RIM_TYPEKEYBOARD.0 {
			return used_now();
		}
		let mut whole = RAWINPUT::default();
		let mut room = size_of::<RAWINPUT>() as u32;
		if GetRawInputData(event, RID_INPUT, Some((&raw mut whole).cast()), &mut room, head_size) == u32::MAX {
			return used_now();
		}
		let changes = if head.dwType == RIM_TYPEMOUSE.0 {
			let mouse = whole.data.mouse;
			if mouse.ulExtraInformation as usize == OWN {
				return;
			}
			buttons(mouse.Anonymous.Anonymous.usButtonFlags)
		} else {
			let keyboard = whole.data.keyboard;
			if keyboard.ExtraInformation as usize == OWN {
				return;
			}
			vec![(keyboard.VKey, u32::from(keyboard.Flags) & RI_KEY_BREAK == 0)]
		};
		used_now();
		note(&mut DOWN.lock().unwrap(), &changes);
	}
}

/// Notes which keys went down or came up.
fn note(down: &mut Vec<u16>, changes: &[(u16, bool)]) {
	for (key, is_down) in changes {
		down.retain(|one| one != key);
		if *is_down && counts(*key) {
			down.push(*key);
		}
	}
}

/// Whether holding `key` counts: Caps Lock does not, and 0xff is no key.
fn counts(key: u16) -> bool {
	key != VK_CAPITAL.0 && key < 0xff
}

/// What a mouse's event says of its buttons: two bits for each, down and up.
fn buttons(flags: u16) -> Vec<(u16, bool)> {
	const BUTTONS: [VIRTUAL_KEY; 5] = [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2];
	let said = BUTTONS.iter().enumerate().flat_map(|(at, button)| {
		[(0, true), (1, false)]
			.into_iter()
			.filter(move |(bit, _)| flags >> (at * 2 + bit) & 1 != 0)
			.map(|(_, down)| (button.0, down))
	});
	said.collect()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_time_told_by_half_is_the_last_one_before_now() {
		assert_eq!(whole_time(0x1_0000_0010, 0x8), 0x1_0000_0008);
		assert_eq!(whole_time(0x1_0000_0010, 0xffff_fff0), 0xffff_fff0);
		assert_eq!(whole_time(5, 5), 5);
	}

	#[test]
	fn what_the_person_holds_is_known_whoever_controls_the_computer() {
		let mut down = Vec::new();
		note(&mut down, &buttons(0x0001));
		note(
			&mut down,
			&[(0x41, true), (0x41, true), (VK_CAPITAL.0, true), (0xff, true)],
		);
		assert_eq!(down, [VK_LBUTTON.0, 0x41]);
		note(&mut down, &buttons(0x0002 | 0x0004));
		assert_eq!(down, [0x41, VK_RBUTTON.0]);
		note(&mut down, &[(0x41, false)]);
		note(&mut down, &buttons(0x0008));
		assert!(down.is_empty());
	}
}
