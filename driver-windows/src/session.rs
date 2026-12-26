//! Who is signed in at this computer's screen, and whether this process sees that desktop: a program started over SSH or
//! by a service runs in another session and sees none.

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
	GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, LookupAccountNameW, PSID, SID_NAME_USE,
	TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER, TokenIntegrityLevel, TokenUser,
};
use windows::Win32::System::RemoteDesktop::{
	ProcessIdToSessionId, WTS_CONNECTSTATE_CLASS, WTS_INFO_CLASS, WTS_SESSION_INFOW, WTSActive, WTSDomainName,
	WTSEnumerateSessionsW, WTSFreeMemory, WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSUserName,
};
use windows::Win32::System::Threading::{
	GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::core::{HSTRING, PWSTR, Result};

/// Where the person's desktop is, seen from this process.
pub enum Desktop {
	/// This process is in it.
	Here(u32),
	/// It is session `u32`, of this process's own user.
	Elsewhere(u32),
	/// There is none to work on, and why.
	None(&'static str),
}

impl Desktop {
	pub fn is_here(&self) -> bool {
		matches!(self, Desktop::Here(_))
	}
}

/// Finds the desktop of the user this process runs as.
pub fn desktop() -> Desktop {
	let own = own_session();
	let user = user_sid();
	let mut nearest =
		"Nobody is signed in at this computer. Computer use needs a person's desktop: sign in at its screen.";
	for (id, state) in sessions() {
		let Some(sid) = session_user(id) else { continue };
		if Some(&sid) != user.as_ref() {
			nearest = "Another user is signed in at this computer. Computer use works on the desktop of the user this \
				connection signs in as.";
			continue;
		}
		if state != WTSActive {
			nearest = "You are signed in at this computer, but nobody is connected to that desktop now: sign in again at \
				its screen or by Remote Desktop.";
			continue;
		}
		return if own == Some(id) {
			Desktop::Here(id)
		} else {
			Desktop::Elsewhere(id)
		};
	}
	Desktop::None(nearest)
}

/// Whether session `id` is locked; also where Windows does not say.
pub fn locked(id: u32) -> bool {
	let read = |bytes: &[u16]| {
		let info = unsafe { &*bytes.as_ptr().cast::<WTSINFOEXW>() };
		// 1 unlocked, 0 locked, anything else unknown.
		info.Level != 1 || unsafe { info.Data.WTSInfoExLevel1.SessionFlags } != 1
	};
	query(id, WTSSessionInfoEx, read).unwrap_or(true)
}

/// The session process `pid` runs in.
pub fn session_of(pid: u32) -> Option<u32> {
	let mut id = 0;
	unsafe { ProcessIdToSessionId(pid, &mut id) }.ok().map(|()| id)
}

/// The session this process runs in.
pub fn own_session() -> Option<u32> {
	session_of(std::process::id())
}

fn sessions() -> Vec<(u32, WTS_CONNECTSTATE_CLASS)> {
	let mut rows: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
	let mut count = 0;
	unsafe {
		if WTSEnumerateSessionsW(None, 0, 1, &mut rows, &mut count).is_err() {
			return Vec::new();
		}
		let found = std::slice::from_raw_parts(rows, count as usize)
			.iter()
			.map(|row| (row.SessionId, row.State))
			.collect();
		WTSFreeMemory(rows.cast());
		found
	}
}

/// Reads one piece of information of session `id`.
fn query<T>(id: u32, what: WTS_INFO_CLASS, read: impl Fn(&[u16]) -> T) -> Option<T> {
	let mut buffer = PWSTR::null();
	let mut bytes = 0;
	unsafe {
		WTSQuerySessionInformationW(None, id, what, &mut buffer, &mut bytes).ok()?;
		let value = read(std::slice::from_raw_parts(buffer.0, bytes as usize / 2));
		WTSFreeMemory(buffer.0.cast());
		Some(value)
	}
}

/// The user of session `id`; nothing where nobody is signed in.
fn session_user(id: u32) -> Option<String> {
	let text = |units: &[u16]| String::from_utf16_lossy(units).trim_end_matches('\0').to_owned();
	let user = query(id, WTSUserName, text).filter(|user| !user.is_empty())?;
	let domain = query(id, WTSDomainName, text).unwrap_or_default();
	account_sid(&format!("{domain}\\{user}"))
}

fn account_sid(name: &str) -> Option<String> {
	let mut sid = [0u8; 256];
	let mut domain = [0u16; 256];
	let (mut sid_size, mut domain_size) = (sid.len() as u32, domain.len() as u32);
	let mut used = SID_NAME_USE::default();
	let at = PSID(sid.as_mut_ptr().cast());
	unsafe {
		let domain = Some(PWSTR(domain.as_mut_ptr()));
		LookupAccountNameW(
			None,
			&HSTRING::from(name),
			Some(at),
			&mut sid_size,
			domain,
			&mut domain_size,
			&mut used,
		)
		.ok()?;
		sid_text(at)
	}
}

fn sid_text(sid: PSID) -> Option<String> {
	let mut text = PWSTR::null();
	unsafe {
		ConvertSidToStringSidW(sid, &mut text).ok()?;
		let value = text.to_string().ok();
		windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(text.0.cast())));
		value
	}
}

/// The user this process runs as, as a SID.
pub fn user_sid() -> Option<String> {
	let bytes = token_information(unsafe { GetCurrentProcess() }, TokenUser).ok()?;
	sid_text(unsafe { &*bytes.as_ptr().cast::<TOKEN_USER>() }.User.Sid)
}

/// Whether process `pid` runs above this one (as administrator): Windows keeps ordinary programs away from it. A process
/// that does not even tell counts as above.
pub fn elevated_above(pid: u32) -> bool {
	unsafe {
		let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
			return true;
		};
		let theirs = integrity(process);
		let _ = CloseHandle(process);
		let own = integrity(GetCurrentProcess()).unwrap_or(0);
		theirs.is_none_or(|theirs| theirs > own)
	}
}

fn integrity(process: HANDLE) -> Option<u32> {
	let bytes = token_information(process, TokenIntegrityLevel).ok()?;
	unsafe {
		let sid = (*bytes.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
		Some(*GetSidSubAuthority(sid, u32::from(*GetSidSubAuthorityCount(sid)) - 1))
	}
}

/// A token's information, in memory aligned for the structures Windows writes there.
fn token_information(process: HANDLE, what: TOKEN_INFORMATION_CLASS) -> Result<Vec<u64>> {
	unsafe {
		let mut token = HANDLE::default();
		OpenProcessToken(process, TOKEN_QUERY, &mut token)?;
		let mut buffer = vec![0u64; 64];
		let mut size = 0;
		let read = GetTokenInformation(
			token,
			what,
			Some(buffer.as_mut_ptr().cast()),
			(buffer.len() * 8) as u32,
			&mut size,
		);
		let _ = CloseHandle(token);
		read.map(|()| buffer)
	}
}
