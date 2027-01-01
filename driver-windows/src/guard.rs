//! The promise of the background: an action leaves the window in front, the keyboard, the order of the windows and the
//! pointer as they were. All are read before and after; a change nobody at the computer can have made fails the action,
//! loudly. An app in front is worked on like any other: whoever asks for that shares it with who uses it.

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use windows::Win32::UI::WindowsAndMessaging::{
	GA_ROOT, GUITHREADINFO, GetAncestor, GetCursorPos, GetForegroundWindow, GetGUIThreadInfo, IsWindow,
	SetForegroundWindow, WindowFromPoint,
};

use crate::apps::{Target, app, app_process, front_process, owner, window_order};
use crate::elements::{Element, Reader};
use crate::promise::{self, Broken};
use crate::wire::{Answer, Failure, Fields, Request, failure, fields};
use crate::{menus, person, screenshot, system, turn};

/// What must not change (`promise.rs`), and the window in front, to give it back.
struct Surroundings {
	seen: promise::Surroundings,
	front_window: HWND,
}

impl Surroundings {
	fn now() -> Self {
		let mut pointer = POINT::default();
		let _ = unsafe { GetCursorPos(&mut pointer) };
		Surroundings {
			seen: promise::Surroundings {
				front: front_process(),
				keyboard: keyboard_owner(),
				pointer: (pointer.x, pointer.y),
				order: window_order()
					.into_iter()
					.map(|(window, pid)| (window.0 as isize, pid))
					.collect(),
			},
			front_window: unsafe { GetForegroundWindow() },
		}
	}

	fn fields(&self) -> Value {
		let name = |pid: u32| if pid == 0 { String::new() } else { app(pid).name };
		let seen = &self.seen;
		json!({
			"front": name(seen.front),
			"keyboard": seen.keyboard.map_or("unknown".to_owned(), name),
			"pointer": [seen.pointer.0, seen.pointer.1],
			"windowOrder": seen.order.iter().take(6).map(|(window, _)| window).collect::<Vec<_>>(),
		})
	}
}

/// Whether `target`'s app is in front now.
pub fn is_in_front(target: &Target) -> bool {
	front_process() == target.app.pid
}

/// Whether an action on `target` may do what the person at the computer notices.
pub fn may_disturb(request: &Request, target: &Target) -> bool {
	promise::may_disturb(request.may_disturb, front_process(), target.app.pid)
}

/// The process that gets what is typed.
fn keyboard_owner() -> Option<u32> {
	let mut info = GUITHREADINFO {
		cbSize: size_of::<GUITHREADINFO>() as u32,
		..Default::default()
	};
	unsafe {
		GetGUIThreadInfo(0, &mut info).ok()?;
		let window = if info.hwndFocus.is_invalid() {
			info.hwndActive
		} else {
			info.hwndFocus
		};
		(!window.is_invalid()).then(|| app_process(GetAncestor(window, GA_ROOT)))
	}
}

/// Whether an action on `target` may take its next step: it is still wanted, the screen is not locked, and nobody drags in a
/// window of an app behind. Asked right before every single step, by whichever thread takes it.
pub fn go_on(target: &Target) -> Result<(), Failure> {
	turn::go_on()?;
	system::need_desktop()?;
	if is_dragged(target) {
		Err(dragging(target))
	} else {
		Ok(())
	}
}

/// Whether someone holds a mouse button over the target's window, at the computer or from afar, though its app is behind: it
/// may be dragged onto without coming to the front. In an app in front that is no reason to wait.
fn is_dragged(target: &Target) -> bool {
	!is_in_front(target)
		&& unsafe {
			let mut pointer = POINT::default();
			[VK_LBUTTON, VK_RBUTTON]
				.into_iter()
				.any(|button| GetAsyncKeyState(button.0.into()) < 0)
				&& GetCursorPos(&mut pointer).is_ok()
				&& GetAncestor(WindowFromPoint(pointer), GA_ROOT) == target.window.handle
		}
}

fn dragging(target: &Target) -> Failure {
	let name = &target.app.name;
	let message = format!("Someone is dragging in this window of {name}: nothing more was done. Try again later.");
	failure("busy", message)
}

/// Waits up to a second for a drag in the target's window to end.
fn wait_for_drag(target: &Target) -> Result<(), Failure> {
	let deadline = Instant::now() + Duration::from_secs(1);
	while is_dragged(target) {
		if Instant::now() > deadline {
			return Err(dragging(target));
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	Ok(())
}

/// How long the effects of an action get before the surroundings are read again; longer for what is known to open: a menu
/// nobody waited for would stay open.
const SETTLE: Duration = Duration::from_millis(150);
const OPENS: Duration = Duration::from_secs(4);
const CLOSES: Duration = Duration::from_millis(500);

/// What an action did, and what it acted on where a menu may follow from it.
pub struct Done {
	pub fields: Fields,
	pub opener: Option<Element>,
	/// Whether it is known to open a menu.
	pub opens: bool,
}

impl From<Fields> for Done {
	fn from(fields: Fields) -> Self {
		Done {
			fields,
			opener: None,
			opens: false,
		}
	}
}

/// Does `act` on `target`, takes what it wants of a menu that opens, and answers what it says with the surroundings
/// before and after.
pub fn guarded(
	reader: &mut Reader,
	target: &Target,
	request: &Request,
	act: impl FnOnce(&mut Reader) -> Result<Done, Failure>,
) -> Result<Answer, Failure> {
	// Before anything is looked at: what the drag did is not the action's.
	wait_for_drag(target)?;
	let before = Surroundings::now();
	// One still fading away is no longer open.
	let menu_before = menus::is_open(target) && !menus::wait_closed(target, CLOSES);
	let started = Instant::now();
	let shown = (request.see.as_deref() == Some("changes")).then(|| reader.snapshot(target));
	let Done {
		mut fields,
		opener,
		opens,
	} = act(reader)?;
	if !menu_before
		&& menus::wait_open(
			target,
			if opens && !inside(reader, target, opener.as_ref()) {
				OPENS
			} else {
				SETTLE
			},
		) {
		let mut taken = menus::popup(reader, target, request, opener.as_ref(), &fields)?;
		fields.append(&mut taken);
	} else if request.context_menu && !menus::is_open(target) {
		return Err(failure(
			"no_action",
			"no context menu opened: the app shows none in the background",
		)
		.with(fields));
	} else if let Some(choice) = request.choose.as_ref().filter(|_| !fields.contains_key("chose")) {
		fields.insert(
			"chose".into(),
			json!(menus::choose_inside(reader, target, choice, opener.as_ref())?),
		);
	}
	let after = Surroundings::now();
	fields.insert(
		"surroundings".into(),
		json!({ "before": before.fields(), "after": after.fields() }),
	);
	// Whoever controls the computer from afar is a person at it too.
	let touched = person::idle().min(person::since_sent()) < started.elapsed();
	if touched {
		let note = "A person used this computer meanwhile: what changed around may be theirs.";
		fields.insert("note".into(), json!(note));
	}
	let pid = target.app.pid;
	if before.seen.front != pid && before.seen.raised(pid, &after.seen) {
		fields.insert("raised".into(), json!(true));
	}
	check(&before, &after, target, request, touched, &fields)?;
	seen(reader, target, request, shown, fields)
}

/// Whether `opener` opened its menu inside its own window: then none comes in one of its own.
fn inside(reader: &Reader, target: &Target, opener: Option<&Element>) -> bool {
	let deadline = Instant::now() + SETTLE;
	while !menus::is_open(target) {
		if opener
			.and_then(|item| reader.single(&item.element, &target.window))
			.is_some_and(|now| now.is("expanded"))
		{
			return !menus::wait_open(target, SETTLE);
		}
		if Instant::now() > deadline {
			break;
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	false
}

/// Fails an action that changed what it must leave alone.
fn check(
	before: &Surroundings,
	after: &Surroundings,
	target: &Target,
	request: &Request,
	touched: bool,
	fields: &Fields,
) -> Result<(), Failure> {
	let name = &target.app.name;
	let accepted = request.may_disturb;
	let Some(broken) = before.seen.broken(target.app.pid, &after.seen, touched, accepted) else {
		return Ok(());
	};
	let (code, what) = match broken {
		Broken::TookKeyboard => (
			"took_keyboard",
			format!("{name} has the keyboard now: what a person types goes there."),
		),
		// Some apps come to the front for some of what they do, whoever asks: seen for a moment, where the caller accepts that.
		Broken::TookFocus => match give_back(before) {
			true if accepted => return Ok(()),
			true => {
				let front = app(before.seen.front).name;
				let what = format!(
					"{name} came to the front with it for a moment: {front} is in front again. Say mayDisturb: true if that \
					 is all right."
				);
				("took_focus", what)
			}
			false => ("took_focus", format!("{name} came to the front with it.")),
		},
		Broken::Raised => ("raised_window", "it brought the window above others.".to_owned()),
		Broken::MovedPointer => ("moved_pointer", "the pointer moved with it.".to_owned()),
	};
	Err(failure(code, format!("The action was done, but {what}")).with(fields.clone()))
}

/// Brings the window that was in front there again, which another took; answers whether it is.
fn give_back(before: &Surroundings) -> bool {
	unsafe {
		if !IsWindow(Some(before.front_window)).as_bool() {
			return false;
		}
		// Windows lets only who has the front give it away: for the moment this thread counts as the one that has it.
		let (own, theirs) = (GetCurrentThreadId(), owner(GetForegroundWindow()).1);
		let joined = theirs != 0 && AttachThreadInput(own, theirs, true).as_bool();
		let _ = SetForegroundWindow(before.front_window);
		if joined {
			let _ = AttachThreadInput(own, theirs, false);
		}
	}
	let deadline = Instant::now() + Duration::from_millis(600);
	while front_process() != before.seen.front {
		if Instant::now() > deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(20));
	}
	true
}

/// Adds what the caller asked to see of the window after an action.
fn seen(
	reader: &mut Reader,
	target: &Target,
	request: &Request,
	shown: Option<Vec<(String, Element)>>,
	mut fields: Fields,
) -> Result<Answer, Failure> {
	if request.see.is_none() {
		return Ok(fields.into());
	}
	std::thread::sleep(SETTLE);
	if let Some(shown) = shown {
		let later = reader.snapshot(target);
		fields.insert("changes".into(), Value::Object(changes(reader, target, &shown, &later)));
	}
	if request.see.as_deref() != Some("screenshot") {
		return Ok(fields.into());
	}
	// The action may have closed its window; what it did still counts.
	match screenshot::picture(target, request) {
		Ok(picture) => {
			fields.insert("screenshot".into(), Value::Object(picture.fields));
			Ok(Answer {
				fields,
				bytes: picture.bytes,
			})
		}
		Err(failure) => {
			fields.insert("screenshotFailed".into(), json!(failure.message));
			Ok(fields.into())
		}
	}
}

/// The most rows a list of changes has.
const MOST_ROWS: usize = 25;

/// What differs in `later`: elements that came, went, or say something else; the first of each.
fn changes(reader: &mut Reader, target: &Target, before: &[(String, Element)], later: &[(String, Element)]) -> Fields {
	let find = |rows: &[(String, Element)], name: &str| rows.iter().position(|(own, _)| own == name);
	let same = |a: &Element, b: &Element| a.label == b.label && a.value == b.value && a.states == b.states;
	let came = later.iter().filter(|(name, _)| find(before, name).is_none());
	let went = before.iter().filter(|(name, _)| find(later, name).is_none());
	let changed = later
		.iter()
		.filter(|(name, item)| find(before, name).is_some_and(|at| !same(&before[at].1, item)));
	let lists: [(&str, Vec<&Element>); 3] = [
		("came", came.map(|(_, item)| item).collect()),
		("went", went.map(|(_, item)| item).collect()),
		("changed", changed.map(|(_, item)| item).collect()),
	];
	let mut fields = fields(json!({}));
	for (name, rows) in lists {
		let first = &rows[..rows.len().min(MOST_ROWS)];
		// What went shows nothing any more.
		let first: Vec<_> = if name == "went" {
			first.iter().map(|item| reader.fields(item, target.app.pid)).collect()
		} else {
			reader.text_fields(first, target)
		};
		fields.insert(name.into(), json!(first));
		if rows.len() > MOST_ROWS {
			fields.insert(format!("{name}More"), json!(rows.len() - MOST_ROWS));
		}
	}
	fields
}
