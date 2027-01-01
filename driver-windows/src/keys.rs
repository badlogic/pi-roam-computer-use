//! Keys by the names requests use, on this computer's own layout.

use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

use crate::wire::{Failure, failure};

/// Modifiers held with a key.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Modifiers {
	pub shift: bool,
	pub ctrl: bool,
	pub alt: bool,
	pub win: bool,
}

impl Modifiers {
	/// The keys to hold.
	pub fn keys(self) -> Vec<VIRTUAL_KEY> {
		[
			(self.ctrl, VK_CONTROL),
			(self.shift, VK_SHIFT),
			(self.alt, VK_MENU),
			(self.win, VK_LWIN),
		]
		.into_iter()
		.filter_map(|(held, key)| held.then_some(key))
		.collect()
	}
}

/// A key with its modifiers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Chord {
	pub key: VIRTUAL_KEY,
	pub with: Modifiers,
}

/// The keys that have names.
const NAMED: [(&str, VIRTUAL_KEY); 31] = [
	("return", VK_RETURN),
	("enter", VK_RETURN),
	("tab", VK_TAB),
	("space", VK_SPACE),
	("escape", VK_ESCAPE),
	("esc", VK_ESCAPE),
	("backspace", VK_BACK),
	("delete", VK_DELETE),
	("insert", VK_INSERT),
	("left", VK_LEFT),
	("right", VK_RIGHT),
	("up", VK_UP),
	("down", VK_DOWN),
	("home", VK_HOME),
	("end", VK_END),
	("pageup", VK_PRIOR),
	("pagedown", VK_NEXT),
	("menu", VK_APPS),
	("printscreen", VK_SNAPSHOT),
	("f1", VK_F1),
	("f2", VK_F2),
	("f3", VK_F3),
	("f4", VK_F4),
	("f5", VK_F5),
	("f6", VK_F6),
	("f7", VK_F7),
	("f8", VK_F8),
	("f9", VK_F9),
	("f10", VK_F10),
	("f11", VK_F11),
	("f12", VK_F12),
];

/// The modifiers `names` name. `cmd` is Ctrl here: what is Command on a Mac.
fn modifiers(names: &[&str]) -> Result<Modifiers, Failure> {
	let mut with = Modifiers::default();
	for name in names {
		match name.to_lowercase().as_str() {
			"ctrl" | "control" | "cmd" | "command" => with.ctrl = true,
			"shift" => with.shift = true,
			"alt" | "option" => with.alt = true,
			"win" | "windows" | "super" => with.win = true,
			_ => {
				return Err(failure(
					"bad_request",
					format!("{name} is no modifier: ctrl, shift, alt, win"),
				));
			}
		}
	}
	Ok(with)
}

/// The key and modifiers `text` names: `ctrl+shift+s`, `return`, `alt+left`.
pub fn chord(text: &str) -> Result<Chord, Failure> {
	// The plus key itself ends the chord: `ctrl++`.
	let (names, name) = match text.strip_suffix("+") {
		Some(rest) => (rest.strip_suffix("+").unwrap_or(""), "+"),
		None => text.rsplit_once('+').unwrap_or(("", text)),
	};
	let names: Vec<&str> = names.split('+').filter(|name| !name.is_empty()).collect();
	let mut with = modifiers(&names)?;
	let wanted = name.to_lowercase();
	if let Some((_, key)) = NAMED.iter().find(|(named, _)| *named == wanted) {
		return Ok(Chord { key: *key, with });
	}
	let mut characters = name.chars();
	if let (Some(character), None) = (characters.next(), characters.next())
		&& let Some(found) = key_of(character).or_else(|| key_of(character.to_lowercase().next()?))
	{
		with.shift |= found.with.shift;
		with.ctrl |= found.with.ctrl;
		with.alt |= found.with.alt;
		return Ok(Chord { key: found.key, with });
	}
	let named: Vec<&str> = NAMED.iter().map(|(name, _)| *name).collect();
	let message = format!(
		"{name} is no key: one character of this keyboard, or {}",
		named.join(", ")
	);
	Err(failure("bad_request", message))
}

/// The character `text` is, where it names a key by what it writes, with nothing held: `5`, `=`.
pub fn character(text: &str) -> Option<char> {
	let mut characters = text.chars();
	characters.next().filter(|_| characters.next().is_none())
}

/// The keyboard layout of the app in front, and whether Caps Lock is on: what a key writes there.
pub struct Typing {
	layout: HKL,
	capitals: bool,
}

impl Typing {
	pub fn now() -> Self {
		unsafe {
			let thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
			Typing {
				layout: GetKeyboardLayout(thread),
				capitals: GetKeyState(VK_CAPITAL.0.into()) & 1 != 0,
			}
		}
	}

	/// The code of the key that writes `character` by itself or with Shift, and whether Shift is needed. None where it
	/// takes more, only prepares an accent, or goes to an input method (Chinese, Japanese, Korean) first.
	pub fn key(&self, character: char) -> Option<(u16, bool)> {
		const INPUT_METHODS: [usize; 3] = [0x04, 0x11, 0x12];
		let mut units = [0; 2];
		let [unit] = character.encode_utf16(&mut units) else {
			return None;
		};
		if INPUT_METHODS.contains(&(self.layout.0 as usize & 0x3ff)) {
			return None;
		}
		let [key, held] = (unsafe { VkKeyScanExW(*unit, self.layout) } as u16).to_le_bytes();
		// Neither Ctrl nor Alt; 0xff is no key at all.
		if held > 1 {
			return None;
		}
		let code = unsafe { MapVirtualKeyExW(key.into(), MAPVK_VK_TO_VSC_EX, Some(self.layout)) };
		let code = (code & 0xff) as u16 | if code & 0xff00 == 0 { 0 } else { 0x100 };
		let shift = held == 1;
		// With Caps Lock on it is the other way round for letters.
		[shift, !shift]
			.into_iter()
			.find(|shift| self.writes(key, code, *shift) == Some(*unit))
			.map(|shift| (code, shift))
	}

	/// What a key writes; none for one that writes several characters, or prepares an accent.
	fn writes(&self, key: u8, code: u16, shift: bool) -> Option<u16> {
		let mut state = [0; 256];
		state[usize::from(VK_SHIFT.0)] = if shift { 0x80 } else { 0 };
		state[usize::from(VK_CAPITAL.0)] = u8::from(self.capitals);
		let mut written = [0; 4];
		// 4: the keyboard itself notices nothing of the question.
		let count = unsafe { ToUnicodeEx(key.into(), code.into(), &state, &mut written, 4, Some(self.layout)) };
		(count == 1).then_some(written[0])
	}
}

/// The key that writes `character` on this computer's layout, with what must be held for it.
pub fn key_of(character: char) -> Option<Chord> {
	let mut units = [0; 2];
	let [unit] = character.encode_utf16(&mut units) else {
		return None;
	};
	let found = unsafe { VkKeyScanW(*unit) };
	if found == -1 {
		return None;
	}
	let [key, held] = (found as u16).to_le_bytes();
	let with = Modifiers {
		shift: held & 1 != 0,
		ctrl: held & 2 != 0,
		alt: held & 4 != 0,
		win: false,
	};
	Some(Chord {
		key: VIRTUAL_KEY(key.into()),
		with,
	})
}

/// Keys the keyboard sends with an extra mark: those between the letters and the number pad.
pub fn extended(key: VIRTUAL_KEY) -> bool {
	#[rustfmt::skip]
	let keys = [
		VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN, VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_INSERT, VK_DELETE, VK_APPS, VK_LWIN,
		VK_RWIN, VK_RCONTROL, VK_RMENU, VK_SNAPSHOT, VK_DIVIDE, VK_NUMLOCK,
	];
	keys.contains(&key)
}

/// The number the keyboard itself gives `key`.
pub fn scan_code(key: VIRTUAL_KEY) -> u16 {
	unsafe { MapVirtualKeyW(key.0.into(), MAPVK_VK_TO_VSC) as u16 }
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn chords_name_a_key_and_its_modifiers() {
		let shift = Modifiers {
			shift: true,
			..Default::default()
		};
		assert_eq!(
			chord("shift+tab").unwrap(),
			Chord {
				key: VK_TAB,
				with: shift
			}
		);
		assert_eq!(
			chord("Return").unwrap(),
			Chord {
				key: VK_RETURN,
				with: Modifiers::default()
			}
		);
		assert_eq!(chord("cmd+s").unwrap(), chord("ctrl+s").unwrap());
		assert_eq!(chord("ctrl+s").unwrap().key, VK_S);
	}

	#[test]
	fn the_plus_key_ends_a_chord() {
		assert!(chord("ctrl++").unwrap().with.ctrl);
		assert_eq!(chord("+").unwrap().key, chord("ctrl++").unwrap().key);
	}

	#[test]
	fn a_key_named_by_what_it_writes_is_a_character() {
		assert_eq!(
			[character("="), character("+"), character("Ü")],
			[Some('='), Some('+'), Some('Ü')]
		);
		assert_eq!([character("return"), character("shift+a"), character("")], [None; 3]);
	}

	#[test]
	fn unknown_keys_and_modifiers_are_refused() {
		assert_eq!(chord("hyper+s").unwrap_err().code, "bad_request");
		assert_eq!(chord("nokey").unwrap_err().code, "bad_request");
	}
}
