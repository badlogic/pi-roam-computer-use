//! Input sent to one window as messages, never to the screen: the pointer stays, the keyboard stays with the app in
//! front, and nothing is raised. Classic Windows apps and Chromium take them; apps of Windows' newer kinds (WinUI, UWP)
//! read input another way and take none.

use std::time::Duration;

use serde_json::json;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::SystemServices::{MK_LBUTTON, MK_RBUTTON};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyboardState, SetKeyboardState, VIRTUAL_KEY, VK_RETURN, VK_TAB};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::apps::{child_windows, class, owner};
use crate::keys::{Chord, Modifiers, extended, scan_code};
use crate::wire::{Failure, fields};

/// How long a window may take for a message that waits for its answer.
const ANSWER_MS: u32 = 3000;

/// Sends a message and waits for its answer; nothing when the window does not answer in time.
pub fn ask(window: HWND, message: u32, first: usize, second: isize) -> Option<usize> {
	let mut answer = 0;
	unsafe {
		let (first, second) = (WPARAM(first), LPARAM(second));
		let sent = SendMessageTimeoutW(
			window,
			message,
			first,
			second,
			SMTO_ABORTIFHUNG,
			ANSWER_MS,
			Some(&mut answer),
		);
		(sent.0 != 0).then_some(answer)
	}
}

/// Sends a message with a text and waits for its answer.
pub fn ask_text(window: HWND, message: u32, first: usize, text: &str) -> Option<usize> {
	let units: Vec<u16> = text.encode_utf16().chain([0]).collect();
	ask(window, message, first, units.as_ptr() as isize)
}

/// Puts a message into a window's queue.
pub fn post(window: HWND, message: u32, first: usize, second: isize) {
	let _ = unsafe { PostMessageW(Some(window), message, WPARAM(first), LPARAM(second)) };
}

/// Classes of the windows in which Windows' newer apps take their input: not as messages.
fn takes_none(class: &str) -> bool {
	class.contains("InputSite") || class.contains("DesktopChildSiteBridge") || class.starts_with("Windows.UI.")
}

/// Whether `window` is the inside of a UWP app, as Calculator. In front it hears characters, but
/// neither Return, Escape and the arrows nor what is held with a key: `=` would arrive there as the 0 it shares a key with.
pub fn hears_characters_alone(window: HWND) -> bool {
	class(window) == "Windows.UI.Core.CoreWindow"
}

/// Whether top-level window `top` is of an app that takes input as messages.
pub fn takes_any(top: HWND) -> bool {
	class(top) != "ApplicationFrameWindow" && !child_windows(top).into_iter().any(|child| takes_none(&class(child)))
}

/// The innermost window of `top` at a point of the screen; nothing where it takes no messages.
pub fn window_at(top: HWND, point: POINT) -> Option<HWND> {
	let mut at = top;
	loop {
		let mut inner = point;
		let next = unsafe {
			let _ = ScreenToClient(at, &mut inner);
			ChildWindowFromPointEx(at, inner, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT)
		};
		if next.is_invalid() || next == at {
			break;
		}
		at = next;
	}
	(!takes_none(&class(at)) && class(at) != "ApplicationFrameWindow").then_some(at)
}

/// Whether `window` is top-level window `top` or in it.
pub fn is_in(top: HWND, window: HWND) -> bool {
	!window.is_invalid() && unsafe { GetAncestor(window, GA_ROOT) } == top
}

/// The window in top-level window `top` that has the keyboard's focus, or had it when it was in front; none where it is in
/// another window of the same app.
pub fn focus_of(top: HWND) -> Option<HWND> {
	let mut info = GUITHREADINFO {
		cbSize: size_of::<GUITHREADINFO>() as u32,
		..Default::default()
	};
	unsafe { GetGUIThreadInfo(owner(top).1, &mut info) }.ok()?;
	is_in(top, info.hwndFocus).then_some(info.hwndFocus)
}

/// Two numbers of 16 bits in one, as messages carry a place.
fn pair(x: i32, y: i32) -> isize {
	((y as u16 as u32) << 16 | x as u16 as u32) as isize
}

/// Presses `window` where it is a classic push button: its dialog hears of it as it does from the button itself. Its
/// accessibility would bring the dialog above other windows first. Answers whether it is one.
pub fn push_button(window: HWND) -> bool {
	unsafe {
		if window.is_invalid() || !class(window).eq_ignore_ascii_case("button") {
			return false;
		}
		let kind = GetWindowLongPtrW(window, GWL_STYLE) as i32 & BS_TYPEMASK;
		let Ok(parent) = GetParent(window) else { return false };
		if kind != BS_PUSHBUTTON && kind != BS_DEFPUSHBUTTON {
			return false;
		}
		post(
			parent,
			WM_COMMAND,
			GetDlgCtrlID(window) as usize & 0xffff,
			window.0 as isize,
		);
		true
	}
}

/// Asked before every single step of what follows: an error stops there, with nothing left held down.
pub type May<'a> = &'a dyn Fn() -> Result<(), Failure>;

/// Clicks at a point of the screen in `window`.
pub fn click(window: HWND, point: POINT, right: bool, count: u32, may: May) -> Result<(), Failure> {
	let mut inner = point;
	let _ = unsafe { ScreenToClient(window, &mut inner) };
	let at = pair(inner.x, inner.y);
	let (down, up, double, held) = if right {
		(WM_RBUTTONDOWN, WM_RBUTTONUP, WM_RBUTTONDBLCLK, MK_RBUTTON.0 as usize)
	} else {
		(WM_LBUTTONDOWN, WM_LBUTTONUP, WM_LBUTTONDBLCLK, MK_LBUTTON.0 as usize)
	};
	post(window, WM_MOUSEMOVE, 0, at);
	std::thread::sleep(Duration::from_millis(30));
	for number in 1..=count {
		may()?;
		post(window, if number % 2 == 0 { double } else { down }, held, at);
		std::thread::sleep(Duration::from_millis(30));
		post(window, up, 0, at);
		std::thread::sleep(Duration::from_millis(30));
	}
	Ok(())
}

/// What a wheel says for one step, and how far a step scrolls in most apps, in points.
const STEP: f64 = 120.0;
const POINTS_PER_STEP: f64 = 100.0;

/// Turns the wheel over a point of the screen in `window`: by points, down and right positive.
pub fn scroll(window: HWND, point: POINT, dx: f64, dy: f64, may: May) -> Result<(), Failure> {
	// The wheel turns the other way: up is positive there, right too.
	for (message, points) in [(WM_MOUSEWHEEL, -dy), (WM_MOUSEHWHEEL, dx)] {
		let mut rest = (points / POINTS_PER_STEP * STEP).round() as i32;
		while rest != 0 {
			may()?;
			let turn = rest.clamp(-120, 120);
			post(window, message, pair(0, turn) as usize, pair(point.x, point.y));
			rest -= turn;
			std::thread::sleep(Duration::from_millis(12));
		}
	}
	Ok(())
}

/// Presses and releases a key in `window`. An app asks its thread's key states for the modifiers, not the message: they
/// are set there for the moment, which reaches no other app.
pub fn key(window: HWND, chord: Chord) {
	if chord.with == Modifiers::default() {
		press(window, chord);
		return;
	}
	unsafe {
		let (own, theirs) = (GetCurrentThreadId(), owner(window).1);
		let joined = AttachThreadInput(own, theirs, true).as_bool();
		let mut before = [0; 256];
		let _ = GetKeyboardState(&mut before);
		let mut held = before;
		for key in chord.with.keys() {
			held[key.0 as usize] = 0x80;
		}
		let _ = SetKeyboardState(&held);
		press(window, chord);
		// The states must stand until the app has read the key: it has once it answers this.
		ask(window, WM_NULL, 0, 0);
		std::thread::sleep(Duration::from_millis(20));
		let _ = SetKeyboardState(&before);
		if joined {
			let _ = AttachThreadInput(own, theirs, false);
		}
	}
}

fn press(window: HWND, chord: Chord) {
	let code = (scan_code(chord.key) as isize) << 16 | isize::from(extended(chord.key)) << 24 | 1;
	// With Alt held, keys come as "system" keys and say so.
	let (down, up, context) = if chord.with.alt {
		(WM_SYSKEYDOWN, WM_SYSKEYUP, 1 << 29)
	} else {
		(WM_KEYDOWN, WM_KEYUP, 0)
	};
	post(window, down, chord.key.0.into(), code | context);
	post(window, up, chord.key.0.into(), code | context | 3 << 30);
}

/// Types `text` into `window` as characters, whatever the layout. A line break is Return, a tab Tab.
pub fn text(window: HWND, text: &str, may: May) -> Result<(), Failure> {
	let plain = |key: VIRTUAL_KEY| Chord {
		key,
		with: Modifiers::default(),
	};
	for (typed, character) in text.replace("\r\n", "\n").chars().enumerate() {
		may().map_err(|failure| failure.with(fields(json!({ "typed": typed }))))?;
		match character {
			'\n' | '\r' => key(window, plain(VK_RETURN)),
			'\t' => key(window, plain(VK_TAB)),
			_ => self::character(window, character),
		}
		std::thread::sleep(Duration::from_millis(2));
	}
	Ok(())
}

/// Sends one character to `window`, whatever the layout.
pub fn character(window: HWND, character: char) {
	for unit in character.encode_utf16(&mut [0; 2]) {
		post(window, WM_CHAR, (*unit).into(), 1);
	}
}

#[cfg(test)]
mod tests {
	use std::cell::RefCell;
	use std::sync::atomic::{AtomicBool, Ordering};
	use std::sync::{Arc, mpsc};

	use windows::Win32::Foundation::LRESULT;
	use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL};
	use windows::core::w;

	use super::*;
	use crate::keys::chord;

	/// A message of a key, the key, and whether Ctrl was down for the app that read it.
	type Heard = (u32, usize, bool);

	thread_local! {
		static TELL: RefCell<Option<mpsc::Sender<Heard>>> = const { RefCell::new(None) };
	}

	fn has_ctrl() -> bool {
		unsafe { GetKeyState(VK_CONTROL.0.into()) < 0 }
	}

	/// Asks a window of these tests whether Ctrl is down for its app.
	const ASKS_CTRL: u32 = WM_APP + 1;

	unsafe extern "system" fn app(window: HWND, message: u32, first: WPARAM, second: LPARAM) -> LRESULT {
		if message == ASKS_CTRL {
			return LRESULT(has_ctrl().into());
		}
		if (WM_KEYFIRST..=WM_KEYLAST).contains(&message) {
			TELL.with_borrow(|tell| {
				let _ = tell.as_ref().unwrap().send((message, first.0, has_ctrl()));
			});
			// Slow enough for the others to be asked meanwhile.
			std::thread::sleep(Duration::from_millis(60));
		}
		unsafe { DefWindowProcW(window, message, first, second) }
	}

	/// An app with one window that has its focus, and what keys it hears. Windows keeps the keys' states by thread, so one on a
	/// thread of its own is as far from the others as another program.
	fn start_app() -> (HWND, mpsc::Receiver<Heard>) {
		let (tell, heard) = mpsc::channel();
		let (made, window) = mpsc::channel();
		std::thread::spawn(move || unsafe {
			TELL.set(Some(tell));
			let name = w!("computer-use-test-app");
			RegisterClassW(&WNDCLASSW {
				lpfnWndProc: Some(app),
				lpszClassName: name,
				..Default::default()
			});
			let (extra, style) = (WINDOW_EX_STYLE(0), WS_OVERLAPPEDWINDOW);
			let window = CreateWindowExW(extra, name, None, style, 0, 0, 200, 100, None, None, None, None).unwrap();
			let _ = made.send(window.0 as isize);
			let mut message = MSG::default();
			while GetMessageW(&mut message, None, 0, 0).as_bool() {
				DispatchMessageW(&message);
			}
		});
		(HWND(window.recv().unwrap() as _), heard)
	}

	#[test]
	fn a_shortcut_for_one_app_presses_nothing_for_another() {
		let ((agents, heard), (persons, others)) = (start_app(), start_app());
		let done = Arc::new(AtomicBool::new(false));
		let (own, asked) = (done.clone(), persons.0 as isize);
		let watch = std::thread::spawn(move || {
			let (mut times, mut ctrl) = (0, false);
			while !own.load(Ordering::Relaxed) {
				ctrl |= ask(HWND(asked as _), ASKS_CTRL, 0, 0) != Some(0);
				times += 1;
				std::thread::sleep(Duration::from_millis(1));
			}
			(times, ctrl)
		});
		key(agents, chord("ctrl+s").unwrap_or_else(|_| panic!("a shortcut")));
		assert_eq!(ask(agents, ASKS_CTRL, 0, 0), Some(0), "Ctrl came up again");
		done.store(true, Ordering::Relaxed);
		let (times, ctrl) = watch.join().unwrap();
		let heard: Vec<Heard> = heard.try_iter().collect();
		assert_eq!(heard.first(), Some(&(WM_KEYDOWN, 0x53, true)), "{heard:?}");
		assert!(times > 10, "asked {times} times");
		assert!(!ctrl, "Ctrl was down for the other app");
		assert_eq!(others.try_iter().count(), 0, "the other app heard a key");
	}
}
