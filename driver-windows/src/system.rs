//! What Windows and this computer are: the version, the desktop's state.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::StationsAndDesktops::{
	CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, HDESK, OpenInputDesktop,
	UOI_NAME,
};

use crate::session::{Desktop, desktop, elevated_above, locked, own_session};
use crate::wire::{Failure, Fields, failure, fields};

/// The status of the desktop this process is in.
pub fn status() -> Fields {
	match desktop() {
		Desktop::Here(id) | Desktop::Elsewhere(id) => status_of(id),
		Desktop::None(why) => crate::bridge::without_desktop(why),
	}
}

/// The status of session `id`'s desktop. Windows asks for no permissions; what it keeps away is said in `limits`.
pub fn status_of(id: u32) -> Fields {
	let mut status = common_status();
	status.append(&mut fields(
		json!({ "locked": locked(id) || desktop().is_here() && !desktop_shown(), "signedIn": true, "session": id }),
	));
	status
}

/// What a status says of every computer.
pub fn common_status() -> Fields {
	fields(json!({
		"system": "windows",
		"osVersion": version(),
		"permissions": [],
		"limits": "Programs run as administrator can't be operated. The lock screen and Windows' own prompts for an administrator's yes \
			can't be seen either.",
	}))
}

/// Windows' version as people say it, with its build: `11 (26100)`.
fn version() -> String {
	#[repr(C)]
	struct Version {
		size: u32,
		major: u32,
		minor: u32,
		build: u32,
		platform: u32,
		pack: [u16; 128],
	}
	windows::core::link!("ntdll.dll" "system" fn RtlGetVersion(version: *mut Version) -> i32);
	let mut found = Version {
		size: size_of::<Version>() as u32,
		major: 0,
		minor: 0,
		build: 0,
		platform: 0,
		pack: [0; 128],
	};
	unsafe { RtlGetVersion(&mut found) };
	// Windows 11 still counts as 10.0: only its build tells.
	let name = if found.major == 10 && found.build >= 22_000 {
		11
	} else {
		found.major
	};
	format!("{name} ({})", found.build)
}

/// Refuses while the screen does not show the person's own desktop.
pub fn need_desktop() -> Result<(), Failure> {
	if desktop_shown() {
		return Ok(());
	}
	let message = "The screen is locked, or shows a prompt for an administrator. Someone at this computer has to answer it; \
		nothing is done there.";
	Err(failure("locked", message))
}

/// How long an answer of Windows about the lock holds: it is asked before every single event.
const HOLDS: Duration = Duration::from_millis(50);

/// Whether the screen shows the person's own desktop: it is not locked, and no prompt for an administrator covers it.
pub fn desktop_shown() -> bool {
	static KNOWN: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
	let mut known = KNOWN.lock().unwrap();
	if let Some((at, shown)) = *known
		&& at.elapsed() < HOLDS
	{
		return shown;
	}
	// Both are asked: the lock screen comes up on the person's own desktop first, and moves to one of its own only once
	// somebody wants to sign in.
	let shown = input_desktop_is_own() && own_session().is_some_and(|session| !locked(session));
	*known = Some((Instant::now(), shown));
	shown
}

/// Whether what is typed goes to the desktop people work on, not to one of Windows' own.
fn input_desktop_is_own() -> bool {
	unsafe {
		let Ok(input) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else {
			return false;
		};
		let own = name(input) == "Default";
		let _ = CloseDesktop(input);
		own
	}
}

fn name(desktop: HDESK) -> String {
	let mut units = [0u16; 64];
	let size = size_of_val(&units) as u32;
	let read =
		unsafe { GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, Some(units.as_mut_ptr().cast()), size, None) };
	if read.is_err() {
		return String::new();
	}
	String::from_utf16_lossy(&units).trim_end_matches('\0').to_owned()
}

/// Why app `name` with process `pid` can't be operated, if Windows keeps this process away from it.
pub fn kept_away(pid: u32, name: &str) -> Option<String> {
	elevated_above(pid).then(|| {
		format!(
			"{name} runs as administrator: Windows keeps ordinary programs away from it. A person has to operate it, or \
			start it without administrator rights."
		)
	})
}
