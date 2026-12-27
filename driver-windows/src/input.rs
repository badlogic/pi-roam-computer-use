//! A viewer's mouse and keys, given to Windows as its own: unlike everything the agents' tools do, this moves the real
//! pointer and goes to whatever is in front, as the person's own hands would. Whose turn it is and what counts is in
//! `queue.rs`; what is held comes up by a second process when this one is killed.

use std::cell::Cell;
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
use windows::Win32::System::Threading::CREATE_BREAKAWAY_FROM_JOB;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
	GUITHREADINFO, GetCursorPos, GetForegroundWindow, GetGUIThreadInfo, GetSystemMetrics, SM_CXDOUBLECLK,
	SM_CXVIRTUALSCREEN, SM_CYDOUBLECLK, SM_CYVIRTUALSCREEN, SM_SWAPBUTTON, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
	SMTO_ABORTIFHUNG, SMTO_BLOCK, SendMessageTimeoutW, WM_NULL, WindowFromPoint,
};

use crate::apps::owner;
use crate::keys::{Typing, key_of, scan_code};
use crate::person;
use crate::queue::{Act, Area, Grip, Held, KeyOf, Queue, World};
use crate::session::elevated_above;
use crate::system::desktop_shown;

/// The queue of everyone's input, started with the first hands.
static QUEUE: LazyLock<Queue> = LazyLock::new(|| Queue::start(Computer::default()));

/// Gives the viewer of `grip` hands over `area`, unless they were given back since `asked`; answers whether it has them.
/// None where they could not be taken back again: where the person at the computer goes unnoticed, or nothing would let go
/// of what is held.
pub fn give(grip: &Grip, asked: u32, area: Area) -> Result<bool, &'static str> {
	if !person::is_noticed() {
		return Err("Windows does not let the driver notice this computer's own mouse and keyboard");
	}
	if !RELEASER.lock().unwrap().start() {
		return Err("the process that lets go of held keys could not be started");
	}
	Ok(grip.give(asked, &QUEUE, area, &Computer::default()))
}

/// Waits until what was held is let go, but no longer than `most`.
pub fn settle(most: Duration) {
	QUEUE.settle(most);
}

/// This computer.
#[derive(Default)]
struct Computer {
	/// Where the pointer was sent last, and when: Windows moves it a moment later.
	pointer: Cell<Option<(POINT, Instant)>>,
	/// The last press of a button: which, where and when.
	pressed: Cell<Option<(Held, POINT, Instant)>>,
}

impl World for Computer {
	fn is_noticed(&self) -> bool {
		person::is_noticed()
	}

	fn is_used(&self) -> bool {
		person::uses()
	}

	fn is_shown(&self) -> bool {
		desktop_shown()
	}

	/// Windows drops input for a program run as administrator, and everything while one is in front, and does not always
	/// say so.
	fn takes(&self, act: &Act) -> bool {
		let at = match act {
			Act::Follow | Act::Count(..) => return true,
			Act::Press(Held::Button(_), _) | Act::Wheel { .. } => {
				let sent = self.pointer.get().filter(|(_, sent)| sent.elapsed() < MOVES);
				Some(sent.map_or_else(pointer, |(at, _)| at))
			}
			Act::Move { .. } | Act::Press(Held::Key(_), _) | Act::Character(_) => None,
		};
		let under = at.map(|at| unsafe { WindowFromPoint(at) });
		!person::is_administrator_in_front()
			&& under.is_none_or(|window| window.is_invalid() || !elevated_above(owner(window).0))
	}

	fn is_theirs(&self, what: Held) -> bool {
		person::holds_key(match what {
			Held::Button(button) => [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON][usize::from(button.min(2))].0,
			Held::Key(code) => {
				let code = u32::from(code & 0xff) | if code & 0x100 == 0 { 0 } else { 0xe000 };
				unsafe { MapVirtualKeyW(code, MAPVK_VSC_TO_VK) as u16 }
			}
		})
	}

	fn perform(&self, act: &Act, area: &Area) -> bool {
		if let Act::Move { x, y } = act {
			let (x, y) = pixel(*x, *y, *area);
			let at = POINT {
				x: x.round() as i32,
				y: y.round() as i32,
			};
			self.pointer.set(Some((at, Instant::now())));
		}
		if let Act::Count(button, more) = act {
			return self.place_press(*button, *more, area);
		}
		if let Act::Press(button @ Held::Button(_), true) = act {
			let at = self.pointer.get().map_or_else(pointer, |(at, _)| at);
			self.pressed.set(Some((*button, at, Instant::now())));
		}
		perform(act, area)
	}

	fn note(&self, down: &[Held]) -> bool {
		RELEASER.lock().unwrap().holds(down)
	}

	fn typing(&self) -> KeyOf {
		let typing = Typing::now();
		Box::new(move |character| typing.key(character))
	}

	fn shortcut(&self, character: char) -> Option<(u16, u8)> {
		let found = key_of(character)?;
		let with = u8::from(found.with.shift) | u8::from(found.with.ctrl) << 1 | u8::from(found.with.alt) << 2;
		Some((scan_code(found.key), with))
	}
}

impl Computer {
	/// Moves the pointer to where the next press of `button` counts as the viewer meant it. Answers whether that went well.
	fn place_press(&self, button: Held, more: bool, area: &Area) -> bool {
		let time = Duration::from_millis(unsafe { GetDoubleClickTime() }.into());
		let last = self
			.pressed
			.get()
			.filter(|(before, _, when)| *before == button && when.elapsed() <= time);
		let Some((_, last, _)) = last else { return true };
		let (at, sent) = self.pointer.get().unwrap_or_else(|| (pointer(), Instant::now()));
		let within = |which| unsafe { GetSystemMetrics(which) } / 2;
		let Some(place) = press_place(
			at,
			last,
			more,
			(within(SM_CXDOUBLECLK), within(SM_CYDOUBLECLK)),
			area[0],
		) else {
			return true;
		};
		self.pointer.set(Some((place, sent)));
		send(&[mouse_move(place)])
	}
}

/// Where to press instead of `at`, soon after a press at `last`, or none where `at` is right. Windows takes two presses no
/// farther apart than `within` for a double click. So a single one goes a little aside, or a tap and then a drag of a title bar
/// would make the window as large as the screen; one `more` goes to where the last one was. Never left of `left`: another
/// display may begin there.
fn press_place(at: POINT, last: POINT, more: bool, within: (i32, i32), left: i32) -> Option<POINT> {
	let step = within.0 + 1;
	let (across, down) = ((at.x - last.x).abs(), (at.y - last.y).abs());
	if more {
		return (across <= step && down <= within.1 && at != last).then_some(last);
	}
	(across <= within.0 && down <= within.1).then_some(POINT {
		x: if last.x - step >= left {
			last.x - step
		} else {
			last.x + step
		},
		y: at.y,
	})
}

/// How long Windows may take to move the pointer to where it was sent: after that somebody else may have moved it.
const MOVES: Duration = Duration::from_millis(100);

fn pointer() -> POINT {
	let mut at = POINT::default();
	let _ = unsafe { GetCursorPos(&mut at) };
	at
}

/// Sends `events`; answers whether Windows took all of them.
fn send(events: &[INPUT]) -> bool {
	let took = unsafe { SendInput(events, size_of::<INPUT>() as i32) };
	person::sent();
	took as usize == events.len()
}

/// Moves the pointer by a pixel and back: the least that counts as somebody at the mouse, which wakes a sleeping display.
/// Answers whether Windows took it.
pub fn nudge() -> bool {
	let mut at = POINT::default();
	if unsafe { GetCursorPos(&mut at) }.is_err() {
		return send(&[mouse_step(1), mouse_step(-1)]);
	}
	let right = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN) };
	// There is nothing right of the last pixel. Back to the very place: how far a step goes is the mouse's setting.
	let step = if at.x + 1 < right { 1 } else { -1 };
	send(&[mouse_step(step), mouse_move(at)])
}

/// Moves the pointer sideways from where it is.
fn mouse_step(dx: i32) -> INPUT {
	INPUT {
		r#type: INPUT_MOUSE,
		Anonymous: INPUT_0 {
			mi: MOUSEINPUT {
				dx,
				dwFlags: MOUSEEVENTF_MOVE,
				dwExtraInfo: person::OWN,
				..Default::default()
			},
		},
	}
}

/// Moves the pointer to pixel `at` of the desktop.
fn mouse_move(at: POINT) -> INPUT {
	let part = |pixel: i32, start, length| {
		let (start, length) = unsafe { (GetSystemMetrics(start), GetSystemMetrics(length)) };
		// The middle of the pixel: Windows rounds down.
		((f64::from(pixel - start) + 0.5) * 65536.0 / f64::from(length)) as i32
	};
	INPUT {
		r#type: INPUT_MOUSE,
		Anonymous: INPUT_0 {
			mi: MOUSEINPUT {
				dx: part(at.x, SM_XVIRTUALSCREEN, SM_CXVIRTUALSCREEN),
				dy: part(at.y, SM_YVIRTUALSCREEN, SM_CYVIRTUALSCREEN),
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
				dwExtraInfo: person::OWN,
				..Default::default()
			},
		},
	}
}

/// Does `act`; answers whether Windows took all of it.
fn perform(act: &Act, area: &Area) -> bool {
	let events = match act {
		Act::Follow => {
			follow();
			return true;
		}
		// Each goes down and up, as a key does: else Windows says that something is held.
		Act::Character(character) => character
			.encode_utf16(&mut [0; 2])
			.iter()
			.flat_map(|unit| [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP].map(|flags| key(*unit, flags)))
			.collect(),
		_ => vec![event(act, area)],
	};
	let took = unsafe { SendInput(&events, size_of::<INPUT>() as i32) } as usize;
	person::sent();
	if took % 2 == 1 && matches!(act, Act::Character(_)) {
		// Cut off between down and up: that one still comes up.
		unsafe { SendInput(&events[took..=took], size_of::<INPUT>() as i32) };
	}
	took == events.len()
}

/// Waits until the window that is typed in has come to its next message, so has done what it was given before. Newer apps
/// lose letters, and mistake one for another, when more come than they follow.
fn follow() {
	// Both together less than what the person at the computer is waited for: a click of theirs is noticed after it.
	const MOST: u32 = 400;
	unsafe {
		let mut about = GUITHREADINFO {
			cbSize: size_of::<GUITHREADINFO>() as u32,
			..Default::default()
		};
		let _ = GetGUIThreadInfo(0, &mut about);
		let window = if about.hwndFocus.is_invalid() {
			GetForegroundWindow()
		} else {
			about.hwndFocus
		};
		// The first answer may come before the window looks at what was typed.
		for _ in 0..2 {
			std::thread::sleep(Duration::from_millis(1));
			SendMessageTimeoutW(
				window,
				WM_NULL,
				WPARAM(0),
				LPARAM(0),
				SMTO_BLOCK | SMTO_ABORTIFHUNG,
				MOST,
				None,
			);
		}
	}
}

/// A key's event, by its code or its character.
fn key(code: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
	INPUT {
		r#type: INPUT_KEYBOARD,
		Anonymous: INPUT_0 {
			ki: KEYBDINPUT {
				wScan: code,
				dwFlags: flags,
				dwExtraInfo: person::OWN,
				..Default::default()
			},
		},
	}
}

/// An act of the mouse or of one key as Windows takes it.
fn event(act: &Act, area: &Area) -> INPUT {
	let mouse = |flags, x, y, data: i32| INPUT {
		r#type: INPUT_MOUSE,
		Anonymous: INPUT_0 {
			mi: MOUSEINPUT {
				dx: x,
				dy: y,
				mouseData: data as u32,
				dwFlags: flags,
				dwExtraInfo: person::OWN,
				..Default::default()
			},
		},
	};
	match *act {
		Act::Move { x, y } => {
			let (x, y) = desktop_place(x, y, area);
			mouse(
				MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
				x,
				y,
				0,
			)
		}
		Act::Press(Held::Button(button), down) => {
			// Windows swaps the two again for a left-handed mouse.
			let button = if button < 2 && unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0 {
				1 - button
			} else {
				button
			};
			let (press, release) = match button {
				0 => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
				1 => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
				_ => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
			};
			mouse(if down { press } else { release }, 0, 0, 0)
		}
		Act::Press(Held::Key(code), down) => {
			let mut flags = KEYEVENTF_SCANCODE;
			if code & 0x100 != 0 {
				flags |= KEYEVENTF_EXTENDEDKEY;
			}
			if !down {
				flags |= KEYEVENTF_KEYUP;
			}
			key(code & 0xff, flags)
		}
		Act::Wheel { across, turn } => mouse(if across { MOUSEEVENTF_HWHEEL } else { MOUSEEVENTF_WHEEL }, 0, 0, turn),
		Act::Character(_) | Act::Follow | Act::Count(..) => unreachable!("no single event"),
	}
}

/// A place of the picture, 0 to 65535 each way, as a pixel of the desktop.
fn pixel(x: u16, y: u16, [left, top, right, bottom]: Area) -> (f64, f64) {
	let along = |at: u16, from: i32, to: i32| f64::from(from) + f64::from(at) / 65535.0 * f64::from(to - from - 1);
	(along(x, left, right), along(y, top, bottom))
}

/// The same place as Windows takes it, as one of the whole desktop.
fn desktop_place(x: u16, y: u16, area: &Area) -> (i32, i32) {
	let metric = |which| f64::from(unsafe { GetSystemMetrics(which) });
	// The middle of the pixel: Windows rounds down.
	let part = |pixel: f64, start: f64, length: f64| ((pixel - start + 0.5) * 65536.0 / length) as i32;
	let (across, down) = pixel(x, y, *area);
	(
		part(across, metric(SM_XVIRTUALSCREEN), metric(SM_CXVIRTUALSCREEN)),
		part(down, metric(SM_YVIRTUALSCREEN), metric(SM_CYVIRTUALSCREEN)),
	)
}

/// Lets go of what is held if this process dies: a second one that hears what is held and acts when it hears no more.
/// Started with the first hands.
struct Releaser {
	second: Option<(Child, ChildStdin)>,
	told: Vec<Held>,
}

static RELEASER: Mutex<Releaser> = Mutex::new(Releaser {
	second: None,
	told: Vec::new(),
});

impl Releaser {
	/// Starts the second process where none runs; answers whether one does.
	fn start(&mut self) -> bool {
		let second = self.second.as_mut();
		if !second.is_some_and(|(second, _)| matches!(second.try_wait(), Ok(None))) {
			self.told.clear();
			self.second = start_second();
		}
		self.second.is_some()
	}

	/// Tells it what is held; answers whether it heard.
	fn holds(&mut self, held: &[Held]) -> bool {
		if held == self.told {
			return true;
		}
		let Some((_, tell)) = &mut self.second else {
			return false;
		};
		// More than a keyboard has are nobody's.
		let held = &held[..held.len().min(255)];
		let codes = held.iter().flat_map(|what| match what {
			Held::Button(button) => [0, *button, 0],
			Held::Key(code) => [1, code.to_le_bytes()[0], code.to_le_bytes()[1]],
		});
		let codes: Vec<u8> = codes.collect();
		let heard = tell.write_all(&[&[held.len() as u8], &codes[..]].concat()).is_ok();
		self.told = held.to_vec();
		heard
	}
}

fn start_second() -> Option<(Child, ChildStdin)> {
	let start = |flags| {
		let mut command = Command::new(std::env::current_exe()?);
		command
			.arg("release")
			.stdin(Stdio::piped())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		command.creation_flags(flags).spawn()
	};
	// Out of a job that would end with this process, where the job allows it.
	let mut second = start(CREATE_BREAKAWAY_FROM_JOB.0).or_else(|_| start(0)).ok()?;
	let tell = second.stdin.take()?;
	Some((second, tell))
}

/// The second process: reads what is held until no more comes, then lets go of what it heard last.
pub fn release_when_over() {
	let mut input = std::io::stdin().lock();
	let mut held: Vec<Held> = Vec::new();
	let mut count = [0];
	while input.read_exact(&mut count).is_ok() {
		let mut codes = vec![0; usize::from(count[0]) * 3];
		if input.read_exact(&mut codes).is_err() {
			break;
		}
		held = codes
			.as_chunks::<3>()
			.0
			.iter()
			.map(|code| match code[0] {
				0 => Held::Button(code[1]),
				_ => Held::Key(u16::from_le_bytes([code[1], code[2]])),
			})
			.collect();
	}
	// Windows takes none of it while a prompt of its own is open: again then, but not for ever.
	let pc = Computer::default();
	let deadline = Instant::now() + Duration::from_secs(60);
	while !held.is_empty() && Instant::now() < deadline {
		held.retain(|what| {
			let up = Act::Press(*what, false);
			!(pc.perform(&up, &Area::default()) && pc.takes(&up))
		});
		if !held.is_empty() {
			std::thread::sleep(Duration::from_millis(200));
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn presses_are_as_far_apart_as_their_count_says() {
		let at = |x, y| POINT { x, y };
		let place = |now, last, more| press_place(now, last, more, (2, 2), 100);
		// A tap, then a drag; and farther away nothing changes.
		assert_eq!(place(at(500, 20), at(500, 20), false), Some(at(497, 20)));
		assert_eq!(place(at(503, 20), at(500, 20), false), None);
		// A click, and soon after it a double click at the same place: its two presses are together.
		assert_eq!(place(at(500, 20), at(497, 20), true), Some(at(497, 20)));
		assert_eq!(place(at(500, 20), at(500, 20), true), None);
		assert_eq!(place(at(520, 20), at(500, 20), true), None);
		// Not onto the display beside this one.
		assert_eq!(place(at(101, 5), at(101, 5), false), Some(at(104, 5)));
		assert_eq!(place(at(103, 5), at(103, 5), false), Some(at(100, 5)));
	}
}
