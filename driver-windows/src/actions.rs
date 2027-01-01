//! The actions: each on one app and window, by element where it names one, and guarded (`guard.rs`). An element's own
//! patterns come first: they need neither the focus nor the window in front. Messages are for what has no pattern.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Controls::{EM_GETSEL, EM_REPLACESEL};
use windows::Win32::UI::WindowsAndMessaging::WM_CONTEXTMENU;
use windows::core::{BSTR, Interface};

use crate::apps::{Frame, Target, class, target};
use crate::elements::{Element, Reader, TEXT_ROLES, USABLE_ROLES, is_chromium};
use crate::guard::{Done, go_on, guarded, may_disturb};
use crate::menus::{self, Wanted, need_may_disturb, need_none};
use crate::wire::{Answer, Failure, Request, failure, fields};
use crate::{keys, messages, screenshot, turn};

/// The `press` request: an element's own press, or its context menu; with `menu`, an item of the menu bar.
pub fn press(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let target = target(request)?;
	if let Some(menu) = &request.menu {
		return press_menu(reader, request, &target, menu);
	}
	if !request.names_element() {
		return Err(failure("bad_request", "name what to press: a label, a role or a ref"));
	}
	let item = reader.find(request, &target, &USABLE_ROLES)?;
	if request.context_menu || request.choose.is_some() || !matches!(item.role, "MenuItem" | "MenuButton" | "Row") {
		need_none(&target)?;
	}
	if item.is("disabled") {
		let element = json!({ "element": reader.fields(&item, target.app.pid) });
		return Err(failure("disabled", format!("{} is disabled", item.words())).with(fields(element)));
	}
	press_item(reader, request, &target, item)
}

fn press_item(reader: &mut Reader, request: &Request, target: &Target, item: Element) -> Result<Answer, Failure> {
	if request.context_menu {
		need_may_disturb(request, target, &item.words())?;
		return guarded(reader, target, request, |reader| {
			open_context_menu(reader, target, item)
		});
	}
	// A classic box takes a choice without opening.
	let boxed = request.choose.is_some() && menus::is_classic_box(&item);
	let opens = opens_menu(&item, target) && !boxed;
	if opens {
		need_may_disturb(request, target, &item.words())?;
	}
	guarded(reader, target, request, |reader| {
		let described = json!(reader.fields(&item, target.app.pid));
		if let Some(choice) = request.choose.as_ref().filter(|_| boxed) {
			let mut chosen = menus::choose_in_box(target, &item, choice)?;
			chosen.insert("element".into(), described);
			return Ok(chosen.into());
		}
		let did = match perform(&item, Wanted::Take, target)? {
			Pressed::Done(did) => fields(json!({ "did": did, "element": described })),
			// An app that answers late took it: it is showing a menu or a dialog.
			Pressed::Slow => fields(json!({ "did": "pressed", "element": described, "slow": true })),
			Pressed::Refused => {
				let message = format!("{} can't be pressed here: it offers no action", item.words());
				return Err(failure("no_action", message).with(fields(json!({ "element": described }))));
			}
			Pressed::Failed(why) => {
				return Err(failure("failed", format!("{} took no press: {why}", item.words())));
			}
		};
		Ok(Done {
			fields: did,
			opener: Some(item),
			opens,
		})
	})
}

/// Whether pressing `item` is known to open a menu in a window of its own. A page's own menus are drawn in the page.
fn opens_menu(item: &Element, target: &Target) -> bool {
	match item.role {
		"PopUpButton" | "ComboBox" => true,
		"MenuButton" | "MenuItem" => item.is("collapsed") && !is_chromium(target.window.handle),
		_ => false,
	}
}

/// An item of the menu bar: a classic one's without opening it, any other's by opening its menus.
fn press_menu(reader: &mut Reader, request: &Request, target: &Target, menu: &str) -> Result<Answer, Failure> {
	if let Some(bar) = menus::bar(target.window.handle) {
		return guarded(reader, target, request, |_| {
			Ok(menus::take_classic(target, bar, menu)?.into())
		});
	}
	let (first, rest) = menu
		.split_once('>')
		.map_or((menu, None), |(first, rest)| (first.trim(), Some(rest.trim())));
	let named = Request {
		label: Some(first.to_owned()),
		role: Some("MenuItem".to_owned()),
		..Default::default()
	};
	let item = reader.find(&named, target, &["MenuItem"]).map_err(|_| {
		failure(
			"no_match",
			format!("{} has no menu {first} in a menu bar", target.app.name),
		)
	})?;
	let chosen = Request {
		choose: rest.map(str::to_owned).or(request.choose.clone()),
		..request.clone()
	};
	press_item(reader, &chosen, target, item)
}

/// How a press went.
pub enum Pressed {
	/// What it did.
	Done(&'static str),
	/// No answer yet: the app is showing something.
	Slow,
	/// The element offers nothing to press.
	Refused,
	Failed(String),
}

/// How long an action may take before it counts as under way: an app often answers only once its dialog has closed.
const PATIENCE: Duration = Duration::from_secs(3);

/// How long an app may take to say what an element offers, before anything is done.
const OFFERS: Duration = Duration::from_secs(10);

/// Carries what Windows lets any thread of this process use to another one.
struct Shared<T>(T);
unsafe impl<T> Send for Shared<T> {}

/// How far a press on a thread of its own has come. Whoever waits for it can still call it off until it acts.
#[derive(Clone, Default)]
struct Stage(Arc<AtomicU8>);

impl Stage {
	const ACTS: u8 = 1;
	const OFF: u8 = 2;

	fn step(&self, to: u8) -> bool {
		let step = self.0.compare_exchange(0, to, Ordering::SeqCst, Ordering::SeqCst);
		step.is_ok()
	}

	/// The press is done now; answers whether it may be.
	fn act(&self) -> bool {
		self.step(Stage::ACTS)
	}

	/// Calls the press off; answers whether that came in time.
	fn call_off(&self) -> bool {
		self.step(Stage::OFF)
	}

	fn acts(&self) -> bool {
		self.0.load(Ordering::SeqCst) == Stage::ACTS
	}
}

/// Asked right before something is done: an error leaves it undone.
type Before<'a> = &'a dyn Fn() -> Result<(), Failure>;

/// Presses `item` through its own patterns, and waits for the end of it, but no longer than until a menu is open.
pub fn perform(item: &Element, wanted: Wanted, target: &Target) -> Result<Pressed, Failure> {
	go_on(target)?;
	if messages::push_button(item.handle) {
		return Ok(Pressed::Done("pressed"));
	}
	let menu_before = menus::is_open(target);
	let (done, wait) = mpsc::channel();
	let stage = Stage::default();
	let (carried, own, work) = (
		Shared((item.element.clone(), target.clone())),
		stage.clone(),
		turn::work(),
	);
	std::thread::spawn(move || {
		let Shared((element, target)) = { carried };
		turn::join(work);
		let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
		// Asking what the element offers can take long: the request may be over by then, or the screen locked.
		let before = || {
			go_on(&target)?;
			if own.act() { Ok(()) } else { Err(turn::stopped()) }
		};
		let _ = done.send(unsafe { act(&element, wanted, &before) });
	});
	let (asked, mut acted) = (Instant::now(), None);
	loop {
		if let Ok(result) = wait.recv_timeout(Duration::from_millis(10)) {
			return result;
		}
		if stage.acts() {
			let since = *acted.get_or_insert_with(Instant::now);
			if !menu_before && menus::is_open(target) {
				return Ok(Pressed::Done("pressed"));
			}
			if since.elapsed() > PATIENCE {
				return Ok(Pressed::Slow);
			}
		} else if asked.elapsed() > OFFERS && stage.call_off() {
			let message = format!(
				"{} does not say what {} offers: nothing was done",
				target.app.name,
				item.words()
			);
			return Err(failure("failed", message));
		}
	}
}

/// Takes the first of an element's patterns that is a press.
unsafe fn act(element: &IUIAutomationElement, wanted: Wanted, before: Before) -> Result<Pressed, Failure> {
	let does = |did: &'static str, press: &dyn Fn() -> windows::core::Result<()>| {
		before()?;
		Ok(match press() {
			Ok(()) => Pressed::Done(did),
			// The app was busy with what the press started.
			Err(error) if error.code().0 as u32 == UIA_E_TIMEOUT => Pressed::Slow,
			Err(error) => Pressed::Failed(error.message()),
		})
	};
	unsafe {
		let folding = element.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId);
		if wanted == Wanted::Open
			&& let Ok(folding) = &folding
		{
			return does("opened", &|| folding.Expand());
		}
		if let Ok(invoke) = element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
			return does("pressed", &|| invoke.Invoke());
		}
		if let Ok(toggle) = element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
			return does("pressed", &|| toggle.Toggle());
		}
		if let Ok(folding) = folding {
			let state = folding.CurrentExpandCollapseState().unwrap_or_default();
			if state == ExpandCollapseState_Collapsed {
				return does("opened", &|| folding.Expand());
			}
			if state == ExpandCollapseState_Expanded {
				return does("closed", &|| folding.Collapse());
			}
		}
		if let Ok(choice) = element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
		{
			return does("selected", &|| choice.Select());
		}
		// An older app's way to say what pressing does.
		if let Ok(old) =
			element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId)
			&& old.CurrentDefaultAction().is_ok_and(|action| !action.is_empty())
		{
			return does("pressed", &|| old.DoDefaultAction());
		}
	}
	Ok(Pressed::Refused)
}

/// Opens an element's context menu: as the element offers it, else as a message to its window.
fn open_context_menu(reader: &mut Reader, target: &Target, item: Element) -> Result<Done, Failure> {
	go_on(target)?;
	let did = fields(json!({ "did": "opened its context menu", "element": reader.fields(&item, target.app.pid) }));
	// A list shows the menu of what is selected in it.
	if item.role == "Row"
		&& let Ok(row) = unsafe {
			item.element
				.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
		} {
		go_on(target)?;
		let _ = unsafe { row.Select() };
	}
	let element = item.element.cast::<IUIAutomationElement3>();
	go_on(target)?;
	if element
		.and_then(|element| unsafe { element.ShowContextMenu() })
		.is_err()
	{
		let point = screen_point(target, middle(&item, target));
		let window = messages::window_at(target.window.handle, point).ok_or_else(|| no_messages(target))?;
		go_on(target)?;
		let at = ((point.y as u16 as u32) << 16 | point.x as u16 as u32) as isize;
		messages::post(window, WM_CONTEXTMENU, window.0 as usize, at);
	}
	Ok(Done {
		fields: did,
		opener: Some(item),
		opens: true,
	})
}

/// Why nothing is sent to an app of Windows' newer kinds.
fn no_messages(target: &Target) -> Failure {
	let message = format!(
		"{} takes no clicks or keys as messages, in front or behind: its kind of app hears only the computer's own mouse and \
		keyboard. Use press, or type with a field named.",
		target.app.name
	);
	failure("unsupported", message)
}

/// The middle of what shows of `item` in its window.
fn middle(item: &Element, target: &Target) -> (f64, f64) {
	item.frame.inside(&target.window.whole()).middle()
}

/// A point of the window on the screen, in pixels.
fn screen_point(target: &Target, (x, y): (f64, f64)) -> POINT {
	let window = &target.window;
	POINT {
		x: window.pixels.left + (x * window.scale).round() as i32,
		y: window.pixels.top + (y * window.scale).round() as i32,
	}
}

/// Where a request points: at its element, or at a point of the window.
fn place(reader: &mut Reader, request: &Request, target: &Target) -> Result<((f64, f64), Option<Element>), Failure> {
	if !target.window.on_screen {
		let message = "This window is minimized, or on another desktop than the one shown: a click at a place can't reach it. \
			press and type by element still work where the app names them; else someone has to bring the window back.";
		return Err(failure("not_on_screen", message));
	}
	if request.names_element() {
		let item = reader.find(request, target, &USABLE_ROLES)?;
		if item.offscreen || item.frame.inside(&target.window.whole()).is_empty() {
			let message = format!("{} is scrolled out of the window: scroll to it first", item.words());
			return Err(failure("scrolled_out", message));
		}
		return Ok((middle(&item, target), Some(item)));
	}
	let (Some(x), Some(y)) = (request.x, request.y) else {
		let message = "say where: an element (label, role or ref), or x and y in the window";
		return Err(failure("bad_request", message));
	};
	if (Frame {
		x,
		y,
		width: 1.0,
		height: 1.0,
	})
	.inside(&target.window.whole())
	.is_empty()
	{
		return Err(failure("bad_request", format!("{x}, {y} is outside the window"))
			.with(fields(json!({ "window": target.window.fields() }))));
	}
	Ok(((x, y), reader.at(target, (x, y), Element::says)))
}

/// What a place is where an app draws what it shows itself: nothing in it has a name.
const BLANK_ROLES: [&str; 4] = ["Window", "Group", "WebArea", "Image"];

/// The `click` request: left or right, once or more. What a click does to its window is the app's choice, so the caller
/// has to accept that of an app behind.
pub fn click(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let target = target(request)?;
	if !may_disturb(request, &target) {
		let message =
			"A click can bring the window above others. Use press, or say mayDisturb: true if that is all right.";
		return Err(failure("may_disturb", message));
	}
	need_none(&target)?;
	let (at, item) = place(reader, request, &target)?;
	let point = screen_point(&target, at);
	let right = request.button.as_deref() == Some("right");
	let window = messages::window_at(target.window.handle, point).ok_or_else(|| no_messages(&target))?;
	// Where the app names nothing at that place only the picture tells whether the click did anything.
	let is_blank = item.as_ref().is_none_or(|item| BLANK_ROLES.contains(&item.role));
	let shown = is_blank.then(|| screenshot::glance(&target)).flatten();
	guarded(reader, &target, request, |reader| {
		let count = request.count.unwrap_or(1).clamp(1, 3);
		messages::click(window, point, right, count, &|| go_on(&target))?;
		let mut did = fields(json!({ "did": if right { "right-clicked" } else { "clicked" } }));
		if let Some(item) = &item {
			did.insert("element".into(), json!(reader.fields(item, target.app.pid)));
		}
		if let Some(shown) = &shown {
			did.insert("pictureChanged".into(), json!(screenshot::changes(&target, shown)));
		}
		Ok(did.into())
	})
}

/// The `scroll` request: in points, down and right positive; without a place, in the window's middle.
pub fn scroll(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let target = target(request)?;
	need_none(&target)?;
	let mut request = request.clone();
	if !request.names_element() && request.x.is_none() && request.y.is_none() {
		let (x, y) = target.window.whole().middle();
		(request.x, request.y) = (Some(x), Some(y));
	}
	let (at, item) = place(reader, &request, &target)?;
	let (dx, dy) = (request.dx.unwrap_or(0.0), request.dy.unwrap_or(0.0));
	let area = reader.at(&target, at, |item| item.scrolls);
	guarded(reader, &target, &request, |reader| {
		let mut did = fields(json!({ "did": "scrolled" }));
		if let Some(item) = &item {
			did.insert("element".into(), json!(reader.fields(item, target.app.pid)));
		}
		if let Some(area) = &area
			&& scroll_area(area, dx, dy, &|| go_on(&target))?
		{
			return Ok(did.into());
		}
		let point = screen_point(&target, at);
		let window = messages::window_at(target.window.handle, point).ok_or_else(|| {
			failure(
				"no_action",
				"nothing there scrolls, as far as the app says: name what should",
			)
		})?;
		messages::scroll(window, point, dx, dy, &|| go_on(&target))?;
		Ok(did.into())
	})
}

/// Scrolls an element by points through its own pattern; answers whether that took it.
fn scroll_area(area: &Element, dx: f64, dy: f64, before: Before) -> Result<bool, Failure> {
	let Ok((scroll, across, down)) = scrolled(area, dx, dy) else {
		return Ok(false);
	};
	before()?;
	Ok(unsafe { scroll.SetScrollPercent(across, down) }.is_ok())
}

/// An element's own way to scroll, and where to: across and down, in hundredths.
fn scrolled(area: &Element, dx: f64, dy: f64) -> windows::core::Result<(IUIAutomationScrollPattern, f64, f64)> {
	unsafe {
		let scroll: IUIAutomationScrollPattern = area.element.GetCurrentPatternAs(UIA_ScrollPatternId)?;
		// It counts in hundredths of what can be scrolled away: all there is, less what shows.
		let to = |by: f64, now: f64, view: f64, size: f64| {
			if by == 0.0 || view <= 0.0 || view >= 100.0 {
				return UIA_ScrollPatternNoScroll;
			}
			let hidden = size * 100.0 / view - size;
			(now + by / hidden * 100.0).clamp(0.0, 100.0)
		};
		let across = to(
			dx,
			scroll.CurrentHorizontalScrollPercent()?,
			scroll.CurrentHorizontalViewSize()?,
			area.frame.width,
		);
		let down = to(
			dy,
			scroll.CurrentVerticalScrollPercent()?,
			scroll.CurrentVerticalViewSize()?,
			area.frame.height,
		);
		Ok((scroll, across, down))
	}
}

/// The field a request names, or the one that has the focus.
fn field(reader: &mut Reader, request: &Request, target: &Target) -> Result<Element, Failure> {
	if request.names_element() {
		return reader.find(request, target, &TEXT_ROLES);
	}
	reader
		.focused(target)
		.filter(|item| TEXT_ROLES.contains(&item.role))
		.ok_or_else(|| {
			failure(
				"no_focus",
				format!(
					"No field of {} has the focus: name the field to type in.",
					target.app.name
				),
			)
		})
}

/// The `type` request: text into a field, or into what has the focus; `replace` puts it in place of what is there.
pub fn type_text(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let text = request
		.text
		.as_deref()
		.ok_or_else(|| failure("bad_request", "give the text to type"))?;
	let target = target(request)?;
	need_none(&target)?;
	let item = field(reader, request, &target)?;
	guarded(reader, &target, request, |reader| {
		let did = if request.replace {
			let set = set_value(reader, &target, &item, text)?.then_some("yes");
			set.or_else(|| changed(reader, &target, &item))
				.map(|arrived| ("replaced", arrived))
		} else {
			insert(reader, &target, &item, text)?
		};
		let now = reader.single(&item.element, &target.window).unwrap_or(item);
		let element = json!(reader.fields(&now, target.app.pid));
		let Some((did, arrived)) = did else {
			let message = format!(
				"the text did not arrive: this field of {} takes none in the background{}",
				target.app.name,
				if request.replace { "" } else { ". Try replace: true" }
			);
			return Err(failure("not_typed", message).with(fields(json!({ "element": element }))));
		};
		Ok(fields(json!({ "did": did, "element": element, "arrived": arrived })).into())
	})
}

/// Puts `text` in place of what a field holds; answers whether it took it.
fn set_value(reader: &Reader, target: &Target, item: &Element, text: &str) -> Result<bool, Failure> {
	let value = unsafe {
		item.element
			.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
	};
	let Ok(value) = value else { return Ok(false) };
	go_on(target)?;
	let set = unsafe { value.SetValue(&BSTR::from(text)) }.is_ok();
	Ok(set && (item.is("password") || wait_value(reader, target, item, |now| same_text(now, text))))
}

/// `changed` where a field holds something else than before though not the text it got: it writes it in its own way.
fn changed(reader: &Reader, target: &Target, item: &Element) -> Option<&'static str> {
	let now = reader.single(&item.element, &target.window)?;
	(now.value != item.value).then_some("changed")
}

/// Whether two texts are the same but for how a field ends its lines.
fn same_text(a: &str, b: &str) -> bool {
	let plain = |text: &str| {
		text.replace("\r\n", "\n")
			.replace('\r', "\n")
			.trim_end_matches('\n')
			.to_owned()
	};
	plain(a) == plain(b)
}

/// Waits a moment until the value of `item` `fits`.
fn wait_value(reader: &Reader, target: &Target, item: &Element, fits: impl Fn(&str) -> bool) -> bool {
	let deadline = Instant::now() + Duration::from_millis(1200);
	loop {
		if reader
			.single(&item.element, &target.window)
			.is_some_and(|now| fits(&now.value))
		{
			return true;
		}
		if Instant::now() > deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(25));
	}
}

/// The window of a classic text field, where `item` is one: it takes text as one message, at its caret.
fn text_window(item: &Element) -> Option<HWND> {
	let class = class(item.handle).to_lowercase();
	(!item.handle.is_invalid() && class.contains("edit") && !is_chromium(item.handle)).then_some(item.handle)
}

/// What was done with a text, and whether it is there: `yes`, `changed` or `unknown`.
type Typed = (&'static str, &'static str);

/// Puts `text` where a field's caret is; answers what was done and whether the text is there.
fn insert(reader: &mut Reader, target: &Target, item: &Element, text: &str) -> Result<Option<Typed>, Failure> {
	let unseen = item.is("password");
	let arrived = |reader: &Reader| {
		let there = |now: &str| now != item.value && plain_lines(now).contains(&plain_lines(text));
		if unseen {
			Some("unknown")
		} else {
			let there = wait_value(reader, target, item, there).then_some("yes");
			there.or_else(|| changed(reader, target, item))
		}
	};
	if let Some(window) = text_window(item) {
		go_on(target)?;
		if messages::ask_text(window, EM_REPLACESEL, 1, text).is_none() {
			return Ok(None);
		}
		return Ok(arrived(reader).map(|arrived| ("typed", arrived)));
	}
	let units: Vec<u16> = item.value.encode_utf16().collect();
	let at = caret(item).min(units.len());
	let whole = [
		&String::from_utf16_lossy(&units[..at]),
		text,
		&String::from_utf16_lossy(&units[at..]),
	]
	.concat();
	// What a password field holds can't be read, so it takes this way only while it is empty.
	if (!unseen || units.is_empty()) && set_value(reader, target, item, &whole)? {
		let did = if at == units.len() && at > 0 {
			"added at the end"
		} else {
			"typed"
		};
		return Ok(Some((did, if unseen { "unknown" } else { "yes" })));
	}
	// Never a second time.
	if let Some(arrived) = changed(reader, target, item) {
		return Ok(Some(("typed", arrived)));
	}
	// What is left takes characters, if anything, as messages, where it has the focus.
	if !is_chromium(target.window.handle) {
		return Ok(None);
	}
	focus_in_page(reader, target, item)?;
	let still = || {
		go_on(target)?;
		if !has_focus(reader, target, item) {
			Err(failure("no_focus", "the field lost the focus: typing stopped there"))
		} else {
			Ok(())
		}
	};
	messages::text(target.window.handle, text, &still)?;
	Ok(arrived(reader).map(|arrived| ("typed", arrived)))
}

/// Gives an element of a page the page's focus; fails where it does not get it: what is typed would go elsewhere. Never
/// `SetFocus`: that brings the window to the front, and Windows fakes a key for it. The older way asks the page alone.
fn focus_in_page(reader: &Reader, target: &Target, item: &Element) -> Result<(), Failure> {
	let old = unsafe {
		item.element
			.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId)
	};
	go_on(target)?;
	if let Ok(old) = old {
		let _ = unsafe { old.Select(SELFLAG_TAKEFOCUS as i32) };
	}
	let deadline = Instant::now() + Duration::from_millis(500);
	loop {
		std::thread::sleep(Duration::from_millis(60));
		if has_focus(reader, target, item) {
			return Ok(());
		}
		if Instant::now() > deadline {
			let message = format!("{} does not take the focus: nothing was sent to it", item.words());
			return Err(failure("no_focus", message));
		}
	}
}

/// Whether `item` has the focus of its page.
fn has_focus(reader: &Reader, target: &Target, item: &Element) -> bool {
	reader
		.single(&item.element, &target.window)
		.is_some_and(|now| now.is("focused"))
}

fn plain_lines(text: &str) -> String {
	text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Where the caret of a field is, in UTF-16 units; its end where the field does not say, or has not got the focus: a field
/// nobody was in yet has its caret before its text.
fn caret(item: &Element) -> usize {
	if !item.is("focused") {
		return usize::MAX;
	}
	unsafe {
		let read = || -> windows::core::Result<usize> {
			let text: IUIAutomationTextPattern = item.element.GetCurrentPatternAs(UIA_TextPatternId)?;
			let selected = text.GetSelection()?.GetElement(0)?;
			let before = text.DocumentRange()?;
			before.MoveEndpointByRange(TextPatternRangeEndpoint_End, &selected, TextPatternRangeEndpoint_Start)?;
			Ok(before.GetText(-1)?.len())
		};
		read().unwrap_or(usize::MAX)
	}
}

/// The `key` request: a key with its modifiers, into a field where one is named.
pub fn key(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let name = request
		.key
		.as_deref()
		.ok_or_else(|| failure("bad_request", "name a key"))?;
	let chord = keys::chord(name)?;
	if chord.with.win {
		let message = "a shortcut with the Windows key acts on the whole desktop, not on one app";
		return Err(failure("unsupported", message));
	}
	let target = target(request)?;
	let count = request.count.unwrap_or(1).clamp(1, 100);
	let named = request
		.names_element()
		.then(|| reader.find(request, &target, &USABLE_ROLES))
		.transpose()?;
	guarded(reader, &target, request, |reader| {
		if chord.with.ctrl
			&& named.is_none()
			&& let Some(taken) = menus::take_shortcut(&target, chord)
		{
			let mut taken = taken?;
			taken.insert("shortcut".into(), json!(name));
			return Ok(taken.into());
		}
		let window = key_window(reader, &target, named.as_ref())?;
		let character = keys::character(name);
		let hears_characters = messages::hears_characters_alone(window);
		if hears_characters && character.is_none() {
			let message = format!(
				"{} hears no {name} from another program, only single characters: nothing was sent. Use press on what does the same there.",
				target.app.name
			);
			return Err(failure("unsupported", message));
		}
		// A page may move its focus with a key: the first goes to what was named, the rest where that leads.
		for _ in 0..count {
			go_on(&target)?;
			if !messages::is_in(target.window.handle, window) {
				return Err(failure("gone", "what took the keys has closed: the rest was not sent"));
			}
			match character.filter(|_| hears_characters) {
				Some(character) => messages::character(window, character),
				None => messages::key(window, chord),
			}
			std::thread::sleep(Duration::from_millis(12));
		}
		std::thread::sleep(Duration::from_millis(60));
		let mut did = fields(json!({ "did": format!("sent {name}") }));
		// What has the focus now says what the key did.
		let now = match named {
			Some(item) => reader.single(&item.element, &target.window),
			None => reader.focused(&target),
		};
		if let Some(now) = now {
			did.insert("focus".into(), json!(reader.fields(&now, target.app.pid)));
			if let Some(window) = text_window(&now) {
				did.insert("selection".into(), json!(selection(window)));
			}
		}
		Ok(did.into())
	})
}

/// The window that takes a key: the named element's own, the one that has the focus, or a page's.
fn key_window(reader: &Reader, target: &Target, named: Option<&Element>) -> Result<HWND, Failure> {
	let top = target.window.handle;
	if is_chromium(top) {
		if let Some(item) = named {
			focus_in_page(reader, target, item)?;
		}
		return Ok(top);
	}
	if let Some(item) = named {
		if messages::is_in(top, item.handle) {
			return Ok(item.handle);
		}
		// Its list takes the key, for whatever is chosen there.
		let now = reader.single(&item.element, &target.window);
		if !now.is_some_and(|now| now.is("focused") || now.role == "Row" && now.is("selected")) {
			let message = format!(
				"{} is not chosen: a key would act on something else. Choose it first: press it, or send up and down without naming it.",
				item.words()
			);
			return Err(failure("no_focus", message));
		}
		let point = screen_point(target, middle(item, target));
		return messages::window_at(top, point)
			.filter(|&window| window != top)
			.ok_or_else(|| no_messages(target));
	}
	if let Some(window) = messages::focus_of(top) {
		return Ok(window);
	}
	if !messages::takes_any(top) {
		return Err(no_messages(target));
	}
	let message = format!(
		"Nothing in {} takes keys now. Name a field or a control to send the key to, or use press.",
		target.app.name
	);
	Err(failure("no_focus", message))
}

/// Where the caret is in a classic field, or what is selected: the first character and how many.
fn selection(window: HWND) -> Option<[usize; 2]> {
	let both = messages::ask(window, EM_GETSEL, 0, 0)?;
	let (start, end) = (both & 0xffff, both >> 16 & 0xffff);
	Some([start, end.saturating_sub(start)])
}

/// The `close_menu` request: closes what menu is open in a window of its own.
pub fn close_menu(reader: &mut Reader, request: &Request) -> Result<Answer, Failure> {
	let target = target(request)?;
	if !menus::is_open(&target) {
		return Ok(fields(json!({ "did": "nothing: no menu is open in a window of its own" })).into());
	}
	guarded(reader, &target, request, |_| Ok(menus::close_all(&target)?.into()))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_press_called_off_in_time_is_never_done() {
		let stage = Stage::default();
		let own = stage.clone();
		assert!(!stage.acts());
		assert!(stage.call_off());
		assert!(!own.act());
		let stage = Stage::default();
		assert!(stage.act());
		assert!(stage.acts() && !stage.call_off());
	}
}
