//! The way into the person's desktop. A program started over SSH or by a service runs in a session without a screen, so
//! it asks the Task Scheduler to start this same program in the desktop of the user it runs as: a task without a trigger
//! that runs only while that user is signed in, with that user's ordinary rights, deleted as soon as it runs. The two are
//! joined by two named pipes with random names that only this user may open, from this computer. The driver in the desktop
//! ends when its pipes close, so nothing stays behind.

use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};
use windows::Win32::Foundation::{ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::Storage::FileSystem::{
	CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_NONE, OPEN_EXISTING,
	PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
};
use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateGuid, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::Pipes::{
	ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
	PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::TaskScheduler::{
	ITaskFolder, ITaskService, TASK_CREATE, TASK_LOGON_INTERACTIVE_TOKEN, TASK_RUN_IGNORE_CONSTRAINTS,
	TASK_RUN_USE_SESSION_ID, TaskScheduler,
};
use windows::Win32::System::Variant::VARIANT;
use windows::core::{BSTR, HSTRING};

use crate::session::{Desktop, desktop, session_of, user_sid};
use crate::system;
use crate::wire::{Failure, Fields, Request, failure, fields, frame, hello, kind, read_frame};

/// How long the driver in the desktop may take to start.
const START: Duration = Duration::from_secs(25);

/// Serves `input` and `output` from a session without a desktop: says hello at once, hands them to a driver in the
/// desktop, and while there is none says so to every request, looking again each time.
pub fn serve(mut input: File, mut output: File) {
	say(&mut output, kind::HELLO, 0, hello());
	match open() {
		Ok(link) => return join(input, output, link),
		Err(failure) => eprintln!("computer-use: {}", failure.message),
	}
	while let Ok(asked) = read_frame(&mut input) {
		if asked.kind != kind::REQUEST {
			continue;
		}
		match open() {
			Ok(mut link) => {
				let _ = link.to.write_all(&frame(asked.kind, asked.id, &asked.body));
				return join(input, output, link);
			}
			Err(failure) => refuse(&mut output, asked.id, &asked.body, failure),
		}
	}
}

/// Writes one short message.
fn say(output: &mut File, kind: u8, id: u32, fields: Fields) {
	let _ = output.write_all(&frame(kind, id, Value::Object(fields).to_string().as_bytes()));
}

/// Answers a request without a desktop: a status says why there is none, anything else is refused with it.
fn refuse(output: &mut File, id: u32, body: &[u8], failure: Failure) {
	let asked = serde_json::from_slice::<Request>(body)
		.map(|request| request.r#do)
		.unwrap_or_default();
	match asked.as_str() {
		"status" | "permissions" => say(output, kind::ANSWER, id, without_desktop(&failure.message)),
		"ping" => say(output, kind::ANSWER, id, Fields::new()),
		_ => say(output, kind::FAILURE, id, failure.fields()),
	}
}

/// The status of a computer without a desktop to work on, and why.
pub fn without_desktop(why: &str) -> Fields {
	let mut status = system::common_status();
	status.append(&mut fields(
		json!({ "locked": true, "signedIn": false, "problem": why }),
	));
	status
}

/// The two pipes to a driver in the desktop.
struct Link {
	from: File,
	to: File,
}

/// Starts a driver in the desktop and connects to it.
fn open() -> Result<Link, Failure> {
	let session = match desktop() {
		Desktop::Here(id) | Desktop::Elsewhere(id) => id,
		Desktop::None(why) => return Err(failure("no_desktop", why)),
	};
	unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
	let name = format!("computer-use-{:032x}", unsafe { CoCreateGuid()? }.to_u128());
	let user = user_sid().ok_or_else(|| failure("failed", "Windows does not say who this connection signs in as"))?;
	let to = Waiting::new(&format!("{name}-in"), PIPE_ACCESS_OUTBOUND, &user)?;
	let from = Waiting::new(&format!("{name}-out"), PIPE_ACCESS_INBOUND, &user)?;
	let task = Task::start(&name, &user, session)?;
	let to = to.connected(session)?;
	let mut from = from.connected(session)?;
	drop(task);
	// Its hello: this side has said its own.
	read_frame(&mut from).map_err(|error| failure("failed", format!("the driver ended as it started: {error}")))?;
	Ok(Link { from, to })
}

/// Copies both ways until either side ends.
fn join(input: File, output: File, link: Link) {
	let Link { from, to } = link;
	// The end of the input closes the desktop's: the driver there ends with it, and with it the other direction.
	std::thread::spawn(move || copy(input, to));
	copy(from, output);
}

fn copy(mut from: File, mut to: File) {
	let mut buffer = vec![0; 128 << 10];
	while let Ok(count @ 1..) = from.read(&mut buffer) {
		if to.write_all(&buffer[..count]).is_err() {
			return;
		}
	}
}

/// A pipe nobody has connected to yet.
struct Waiting {
	name: HSTRING,
	pipe: File,
	/// How this side uses it.
	access: FILE_FLAGS_AND_ATTRIBUTES,
}

impl Waiting {
	/// A new pipe that only `user` may open, once, from this computer.
	fn new(name: &str, access: FILE_FLAGS_AND_ATTRIBUTES, user: &str) -> Result<Self, Failure> {
		let name = HSTRING::from(format!(r"\\.\pipe\{name}"));
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		unsafe {
			let rule = HSTRING::from(format!("D:P(A;;GA;;;{user})"));
			ConvertStringSecurityDescriptorToSecurityDescriptorW(&rule, SDDL_REVISION_1, &mut descriptor, None)?;
			let security = SECURITY_ATTRIBUTES {
				nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
				lpSecurityDescriptor: descriptor.0,
				bInheritHandle: false.into(),
			};
			let mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
			let open = access | FILE_FLAG_FIRST_PIPE_INSTANCE;
			let pipe = CreateNamedPipeW(&name, open, mode, 1, 1 << 20, 1 << 20, 0, Some(&security));
			let made = windows::core::Error::from_thread();
			LocalFree(Some(HLOCAL(descriptor.0)));
			if pipe.is_invalid() {
				return Err(made.into());
			}
			Ok(Waiting {
				name,
				pipe: File::from_raw_handle(pipe.0),
				access,
			})
		}
	}

	/// The pipe once a process of `session` has opened its other end.
	fn connected(self, session: u32) -> Result<File, Failure> {
		let (done, wait) = mpsc::channel();
		let handle = self.pipe.as_raw_handle() as isize;
		std::thread::spawn(move || {
			let connected = unsafe { ConnectNamedPipe(HANDLE(handle as _), None) };
			let _ = done.send(connected.is_ok_or_already());
		});
		match wait.recv_timeout(START) {
			Ok(true) if self.client_session() == Some(session) => Ok(self.pipe),
			Ok(_) => Err(failure(
				"failed",
				"something else answered in place of the driver in the desktop",
			)),
			Err(_) => {
				// Ends the wait above.
				drop(open_pipe(&self.name, self.access == PIPE_ACCESS_OUTBOUND));
				Err(failure(
					"no_desktop",
					"the driver did not start in the desktop in time: is its user signing out?",
				))
			}
		}
	}

	fn client_session(&self) -> Option<u32> {
		let mut pid = 0;
		unsafe { GetNamedPipeClientProcessId(HANDLE(self.pipe.as_raw_handle()), &mut pid) }.ok()?;
		session_of(pid)
	}
}

/// Whether a wait for the other end has one: it may have come before the wait.
trait Connected {
	fn is_ok_or_already(&self) -> bool;
}

impl Connected for windows::core::Result<()> {
	fn is_ok_or_already(&self) -> bool {
		self.as_ref()
			.map_or_else(|error| error.code() == ERROR_PIPE_CONNECTED.to_hresult(), |()| true)
	}
}

/// Opens the other end of a pipe, to read or to write.
fn open_pipe(name: &HSTRING, read: bool) -> windows::core::Result<File> {
	let access = if read { GENERIC_READ } else { GENERIC_WRITE };
	unsafe {
		let file = CreateFileW(
			name,
			access.0,
			FILE_SHARE_NONE,
			None,
			OPEN_EXISTING,
			FILE_FLAGS_AND_ATTRIBUTES(0),
			None,
		)?;
		Ok(File::from_raw_handle(file.0))
	}
}

/// The desktop's side of the pipes named `name`: its input and its output.
pub fn enter(name: &str) -> windows::core::Result<(File, File)> {
	let end = |suffix: &str, read| open_pipe(&HSTRING::from(format!(r"\\.\pipe\{name}-{suffix}")), read);
	Ok((end("in", true)?, end("out", false)?))
}

/// A task of the Task Scheduler, deleted when dropped; what it started runs on.
struct Task {
	folder: ITaskFolder,
	name: BSTR,
}

impl Task {
	/// Registers a task for `user` and runs it in `session`.
	fn start(name: &str, user: &str, session: u32) -> Result<Self, Failure> {
		let none = VARIANT::default();
		unsafe {
			let service: ITaskService = CoCreateInstance(&TaskScheduler, None, CLSCTX_ALL)?;
			service.Connect(&none, &none, &none, &none)?;
			let folder = service.GetFolder(&BSTR::from("\\"))?;
			let program = std::env::current_exe().map_err(|error| failure("failed", error.to_string()))?;
			let xml = BSTR::from(definition(&program.to_string_lossy(), name, user));
			let bare = BSTR::from(name);
			let logon = TASK_LOGON_INTERACTIVE_TOKEN;
			let registered = folder.RegisterTask(&bare, &xml, TASK_CREATE.0, &none, &none, logon, &none)?;
			let task = Task { folder, name: bare };
			let flags = TASK_RUN_IGNORE_CONSTRAINTS.0 | TASK_RUN_USE_SESSION_ID.0;
			registered.RunEx(&none, flags, session as i32, &BSTR::new())?;
			Ok(task)
		}
	}
}

impl Drop for Task {
	fn drop(&mut self) {
		let _ = unsafe { self.folder.DeleteTask(&self.name, 0) };
	}
}

/// The task: no trigger, the user's ordinary rights, no limit in time, a normal program's priority.
fn definition(program: &str, name: &str, user: &str) -> String {
	let program = program.replace('&', "&amp;").replace('<', "&lt;");
	format!(
		r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>Computer use: starts its driver in this desktop, deleted once it runs</Description></RegistrationInfo>
<Principals><Principal id="user"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>4</Priority><Hidden>true</Hidden></Settings>
<Actions Context="user"><Exec><Command>"{program}"</Command><Arguments>desktop {name}</Arguments></Exec></Actions>
</Task>"#
	)
}

/// A status as one line of JSON, for `computer-use permissions`.
pub fn status_line() -> String {
	let status = match desktop() {
		Desktop::Here(_) => system::status(),
		Desktop::Elsewhere(id) => system::status_of(id),
		Desktop::None(why) => without_desktop(why),
	};
	Value::Object(status).to_string()
}
