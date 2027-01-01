//! The elements of a window, from the app's accessibility (UI Automation): read in one bounded walk, named by short
//! references that stay the same while the element lives, found by label and role. Roles are named as on macOS, so that
//! an agent's words fit both systems.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, SAFEARRAY};
use windows::Win32::System::Ole::{
	SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData,
};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Controls::{LVM_GETCOUNTPERPAGE, LVM_GETITEMCOUNT, LVM_GETTOPINDEX};
use windows::core::{BSTR, Interface};

use crate::apps::{Frame, Target, Window, child_windows, class, is_menu, owner, target, top_windows};
use crate::messages::{ask, focus_of};
use crate::turn;
use crate::wire::{Failure, Fields, Request, failure, fields};

/// How long an app may take to answer one question.
const ANSWER_MS: u32 = 8_000;

/// The bounds of one walk.
const MOST_ELEMENTS: usize = 20_000;
const MOST_DEPTH: usize = 100;
const MOST_TIME: Duration = Duration::from_secs(12);

/// More references than any window needs. Past it the names start over, and an old one reads as gone.
const MOST_REFERENCES: usize = 50_000;

/// What a walk reads of each element, in one question to the app.
const PROPERTIES: [UIA_PROPERTY_ID; 23] = [
	UIA_ControlTypePropertyId,
	UIA_NamePropertyId,
	UIA_HelpTextPropertyId,
	UIA_BoundingRectanglePropertyId,
	UIA_IsEnabledPropertyId,
	UIA_HasKeyboardFocusPropertyId,
	UIA_IsPasswordPropertyId,
	UIA_IsOffscreenPropertyId,
	UIA_ClassNamePropertyId,
	UIA_NativeWindowHandlePropertyId,
	UIA_ValueValuePropertyId,
	UIA_ValueIsReadOnlyPropertyId,
	UIA_IsValuePatternAvailablePropertyId,
	UIA_IsTextPatternAvailablePropertyId,
	UIA_RangeValueValuePropertyId,
	UIA_IsRangeValuePatternAvailablePropertyId,
	UIA_ToggleToggleStatePropertyId,
	UIA_IsTogglePatternAvailablePropertyId,
	UIA_SelectionItemIsSelectedPropertyId,
	UIA_ExpandCollapseExpandCollapseStatePropertyId,
	UIA_HeadingLevelPropertyId,
	UIA_AutomationIdPropertyId,
	UIA_ScrollVerticallyScrollablePropertyId,
];

/// Roles whose elements a person presses, picks or types in.
pub const USABLE_ROLES: [&str; 18] = [
	"Button",
	"MenuItem",
	"MenuButton",
	"MenuBarItem",
	"PopUpButton",
	"RadioButton",
	"CheckBox",
	"Link",
	"Tab",
	"TextField",
	"TextArea",
	"ComboBox",
	"Slider",
	"Incrementor",
	"Row",
	"Cell",
	"SearchField",
	"Image",
];

/// Roles a person types in.
pub const TEXT_ROLES: [&str; 4] = ["TextField", "TextArea", "ComboBox", "SearchField"];

/// The most characters of a label and a value an answer gives: their beginnings. What shows of a longer one is said besides
/// (`texts.rs`).
pub const MOST_OF_LABEL: usize = 300;
pub const MOST_OF_VALUE: usize = 500;

/// An element as one read found it. `frame` is in its window's points.
#[derive(Clone)]
pub struct Element {
	pub element: IUIAutomationElement,
	pub role: &'static str,
	pub label: String,
	pub value: String,
	pub frame: Frame,
	pub states: Vec<&'static str>,
	/// The window it is itself, where it is one.
	pub handle: HWND,
	/// Whether it is scrolled out of what contains it.
	pub offscreen: bool,
	/// Whether what is in it scrolls up and down.
	pub scrolls: bool,
	/// Whether it tells of its text by parts: which is in view, which is selected.
	pub has_text: bool,
	/// Whether it is the inside of a terminal.
	pub is_terminal: bool,
	/// Part of the frame Windows draws around every window, or of a scroll bar: nothing a reader needs.
	trim: bool,
}

impl Element {
	pub fn is(&self, state: &str) -> bool {
		self.states.contains(&state)
	}

	/// How a message names it.
	pub fn words(&self) -> String {
		format!("{} \"{}\"", self.role, self.label)
	}

	/// Whether it tells a reader anything by itself.
	pub fn says(&self) -> bool {
		!matches!(self.role, "Group" | "StaticText") || !self.label.is_empty() || !self.value.is_empty()
	}
}

/// The first `most` characters of `text`.
pub fn beginning(text: &str, most: usize) -> &str {
	text.char_indices().nth(most).map_or(text, |(at, _)| &text[..at])
}

/// The names given to elements, `e1`, `e2`, …: an element keeps its name while the driver runs.
#[derive(Default)]
struct References {
	names: HashMap<Vec<i32>, String>,
	elements: HashMap<String, (IUIAutomationElement, u32)>,
}

/// The last name given: none is given twice, whoever reads.
static LAST: AtomicUsize = AtomicUsize::new(0);

impl References {
	fn of(&mut self, element: &IUIAutomationElement, pid: u32) -> String {
		let key = runtime_id(element);
		if let Some(name) = self.names.get(&key) {
			return name.clone();
		}
		if self.names.len() >= MOST_REFERENCES {
			self.names.clear();
			self.elements.clear();
		}
		let name = format!("e{}", LAST.fetch_add(1, Ordering::Relaxed) + 1);
		self.names.insert(key, name.clone());
		self.elements.insert(name.clone(), (element.clone(), pid));
		name
	}

	fn find(&self, name: &str, pid: u32) -> Option<IUIAutomationElement> {
		self.elements
			.get(name)
			.filter(|(_, own)| *own == pid)
			.map(|(element, _)| element.clone())
	}
}

/// What tells an element from every other while it lives.
fn runtime_id(element: &IUIAutomationElement) -> Vec<i32> {
	unsafe { element.GetRuntimeId() }.map(numbers).unwrap_or_default()
}

/// The numbers of a one-dimensional array Windows made, which this frees.
fn numbers(array: *mut SAFEARRAY) -> Vec<i32> {
	unsafe { taken(array) }
}

/// The same of an array of places.
pub fn doubles(array: *mut SAFEARRAY) -> Vec<f64> {
	unsafe { taken(array) }
}

/// What is in `array`, whose items are `T`.
unsafe fn taken<T: Copy>(array: *mut SAFEARRAY) -> Vec<T> {
	unsafe {
		let read = || -> windows::core::Result<Vec<T>> {
			let (first, last) = (SafeArrayGetLBound(array, 1)?, SafeArrayGetUBound(array, 1)?);
			let mut data = std::ptr::null_mut();
			SafeArrayAccessData(array, &mut data)?;
			let count = if data.is_null() { 0 } else { last - first + 1 };
			let items = (0..count.max(0) as usize).map(|at| *data.cast::<T>().add(at)).collect();
			SafeArrayUnaccessData(array)?;
			Ok(items)
		};
		let items = read().unwrap_or_default();
		let _ = SafeArrayDestroy(array);
		items
	}
}

/// What one read of a window found.
#[derive(Default)]
pub struct Walk {
	pub found: Vec<Element>,
	/// Elements outside the window or scrolled out, left out with what is in them.
	outside: usize,
	/// Whether a bound ended it.
	cut: bool,
	/// Whether the app did not answer at all.
	silent: bool,
	seen: usize,
}

/// How a walk gets an element's children.
#[derive(Clone, Copy, PartialEq)]
enum Steps {
	/// Read with everything else in one question.
	Whole,
	/// Asked for one element at a time: for an app too slow to answer for all at once.
	Each,
}

struct Walker<'a> {
	reader: &'a Reader,
	window: &'a Window,
	/// The part of the window to stay in; nothing to read what is scrolled out too.
	visible: Option<Frame>,
	steps: Steps,
	deadline: Instant,
	walk: Walk,
}

impl Walker<'_> {
	/// Visits `element` and what is in it; answers the texts directly in it, for an element without a label of its own.
	fn visit(&mut self, element: &IUIAutomationElement, depth: usize, container: &str) -> Vec<String> {
		self.walk.seen += 1;
		if self.walk.seen > MOST_ELEMENTS || depth > MOST_DEPTH || Instant::now() > self.deadline || turn::is_over() {
			self.walk.cut = true;
			return Vec::new();
		}
		let item = self.reader.cached(element, self.window);
		if let Some(visible) = &self.visible {
			let away = !item.frame.is_empty() && item.frame.inside(visible).is_empty();
			if depth > 0 && (away || item.offscreen) {
				self.walk.outside += 1;
				return Vec::new();
			}
		}
		// A button's text is its label already, and so is the field a row is renamed in.
		let repeats = !container.is_empty() && item.label == container && item.value.is_empty();
		if item.trim || repeats && matches!(item.role, "StaticText" | "TextField") {
			return Vec::new();
		}
		let (role, label, says, handle) = (item.role, item.label.clone(), item.says(), item.handle);
		let place = self.walk.found.len();
		let usable = USABLE_ROLES.contains(&role);
		if says || usable {
			self.walk.found.push(item);
		}
		let mut texts = Vec::new();
		// The arrows and the thumb of a scroll bar say nothing its value does not.
		let children = if role == "ScrollBar" {
			Vec::new()
		} else {
			self.children(element, handle)
		};
		for child in children {
			texts.append(&mut self.visit(&child, depth + 1, &label));
		}
		if label.is_empty() && usable && !texts.is_empty() {
			self.walk.found[place].label = texts[..texts.len().min(6)].join(" ");
		}
		match role {
			"StaticText" => vec![label],
			"Image" => texts,
			_ if says => Vec::new(),
			_ => texts,
		}
	}

	fn children(&mut self, element: &IUIAutomationElement, handle: HWND) -> Vec<IUIAutomationElement> {
		if self.steps == Steps::Each && is_long_list(handle) {
			return self.rows(element, handle);
		}
		let found = unsafe {
			match self.steps {
				Steps::Whole => element.GetCachedChildren(),
				Steps::Each => element.FindAllBuildCache(TreeScope_Children, &self.reader.controls, &self.reader.one),
			}
		};
		found.map(|array| listed(&array)).unwrap_or_default()
	}

	/// The rows a long classic list shows; all of them, as far as the time goes, where what is scrolled out is asked for.
	/// Reached one from the other: asked for all at once, its app would describe every one first.
	fn rows(&mut self, element: &IUIAutomationElement, list: HWND) -> Vec<IUIAutomationElement> {
		let number = |message| ask(list, message, 0, 0).unwrap_or(0);
		let count = number(LVM_GETITEMCOUNT);
		let shown = if self.visible.is_some() {
			let top = number(LVM_GETTOPINDEX);
			top..(top + number(LVM_GETCOUNTPERPAGE) + 1).min(count)
		} else {
			0..count
		};
		self.walk.outside += count - shown.len();
		let mut rows = Vec::new();
		unsafe {
			let Ok(walker) = self.reader.automation.ControlViewWalker() else {
				return rows;
			};
			// From the end that is nearer.
			let back = shown.start > count - shown.end;
			let mut next = if back {
				walker.GetLastChildElement(element)
			} else {
				walker.GetFirstChildElement(element)
			};
			let mut passed = 0;
			while let Ok(row) = next {
				let at = if back { count.wrapping_sub(passed + 1) } else { passed };
				if passed >= count || if back { at < shown.start } else { at >= shown.end } {
					break;
				}
				if Instant::now() > self.deadline || turn::is_over() {
					self.walk.cut = true;
					break;
				}
				// Its scroll bars and its heading are children too.
				let is_row = row
					.CurrentControlType()
					.is_ok_and(|kind| kind == UIA_ListItemControlTypeId);
				if !is_row || shown.contains(&at) {
					rows.extend(row.BuildUpdatedCache(&self.reader.one));
				}
				passed += usize::from(is_row);
				next = if back {
					walker.GetPreviousSiblingElement(&row)
				} else {
					walker.GetNextSiblingElement(&row)
				};
			}
			if back {
				rows.reverse();
			}
		}
		rows
	}
}

fn listed(array: &IUIAutomationElementArray) -> Vec<IUIAutomationElement> {
	unsafe {
		(0..array.Length().unwrap_or(0))
			.filter_map(|at| array.GetElement(at).ok())
			.collect()
	}
}

/// Reads windows' elements and keeps their names.
pub struct Reader {
	automation: IUIAutomation,
	controls: IUIAutomationCondition,
	/// What to read of one element, and of one with everything in it.
	one: IUIAutomationCacheRequest,
	whole: IUIAutomationCacheRequest,
	references: References,
	/// Chromium windows whose pages have shown up once.
	opened: HashSet<isize>,
}

impl Reader {
	/// Panics where Windows has no UI Automation: every Windows has it.
	pub fn new() -> Self {
		Self::start().expect("UI Automation")
	}

	fn start() -> windows::core::Result<Self> {
		unsafe {
			let automation: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL)?;
			if let Ok(second) = automation.cast::<IUIAutomation2>() {
				let _ = second.SetTransactionTimeout(ANSWER_MS);
				// Actions would take the focus along otherwise.
				let _ = second.SetAutoSetFocus(false);
			}
			let controls = automation.ControlViewCondition()?;
			let request = |scope| -> windows::core::Result<IUIAutomationCacheRequest> {
				let request = automation.CreateCacheRequest()?;
				for property in PROPERTIES {
					request.AddProperty(property)?;
				}
				request.SetTreeFilter(&controls)?;
				request.SetTreeScope(scope)?;
				Ok(request)
			};
			let (one, whole) = (request(TreeScope_Element)?, request(TreeScope_Subtree)?);
			Ok(Reader {
				controls,
				one,
				whole,
				automation,
				references: References::default(),
				opened: HashSet::new(),
			})
		}
	}

	/// What answers say of `item`, those that say nothing left out.
	pub fn fields(&mut self, item: &Element, pid: u32) -> Fields {
		let name = self.references.of(&item.element, pid);
		let mut fields = fields(json!({ "ref": name, "role": item.role, "at": item.frame.numbers() }));
		if !item.label.is_empty() {
			fields.insert("label".into(), json!(beginning(&item.label, MOST_OF_LABEL)));
		}
		if !item.value.is_empty() && item.value != item.label {
			fields.insert("value".into(), json!(beginning(&item.value, MOST_OF_VALUE)));
			let length = item.value.chars().count();
			if length > MOST_OF_VALUE {
				fields.insert("valueLength".into(), json!(length));
			}
		}
		if !item.states.is_empty() {
			fields.insert("states".into(), json!(item.states));
		}
		fields
	}

	/// What has the keyboard's focus in a window, or would have it were the window in front.
	pub fn focused(&mut self, target: &Target) -> Option<Element> {
		// A classic app's control with the focus is a window of its own: no need to read all the others.
		if !is_chromium(target.window.handle)
			&& let Some(handle) = focus_of(target.window.handle).filter(|&handle| handle != target.window.handle)
			&& let Ok(element) = unsafe { self.automation.ElementFromHandle(handle) }
		{
			return self.single(&element, &target.window);
		}
		self.read(target, true)
			.ok()?
			.found
			.into_iter()
			.find(|item| item.is("focused") && item.role != "Window")
	}

	/// What `target`'s window shows now, by the names answers use.
	pub fn snapshot(&mut self, target: &Target) -> Vec<(String, Element)> {
		let found = self.read(target, false).map(|walk| walk.found).unwrap_or_default();
		found
			.into_iter()
			.filter(Element::says)
			.map(|item| (self.references.of(&item.element, target.app.pid), item))
			.collect()
	}

	/// An element whose properties were read with it.
	fn cached(&self, element: &IUIAutomationElement, window: &Window) -> Element {
		unsafe {
			let text = |property| {
				let value = element.GetCachedPropertyValue(property);
				value
					.ok()
					.and_then(|value| BSTR::try_from(&value).ok())
					.map(|text| String::from_utf16_lossy(&text))
					.unwrap_or_default()
			};
			let flag = |property| {
				let value = element.GetCachedPropertyValue(property);
				value
					.ok()
					.and_then(|value| bool::try_from(&value).ok())
					.unwrap_or(false)
			};
			let number = |property| {
				element
					.GetCachedPropertyValue(property)
					.ok()
					.and_then(|value| i32::try_from(&value).ok())
			};
			let kind = element.CachedControlType().unwrap_or(UIA_CustomControlTypeId);
			let folding = number(UIA_ExpandCollapseExpandCollapseStatePropertyId).map(ExpandCollapseState);
			let has_value = flag(UIA_IsValuePatternAvailablePropertyId);
			let has_text = flag(UIA_IsTextPatternAvailablePropertyId);
			let writable = has_value && !flag(UIA_ValueIsReadOnlyPropertyId);
			let heading = number(UIA_HeadingLevelPropertyId).is_some_and(|level| level > HeadingLevel_None.0);
			let opens = folding.is_some_and(|state| state != ExpandCollapseState_LeafNode);
			let class = text(UIA_ClassNamePropertyId);
			let role = role(
				kind,
				&class,
				Traits {
					opens,
					writable,
					has_text,
					heading,
				},
			);
			let label = Some(text(UIA_NamePropertyId)).filter(|name| !name.is_empty());
			let mut states = Vec::new();
			let mut state = |on: bool, name| {
				if on {
					states.push(name)
				}
			};
			state(!element.CachedIsEnabled().is_ok_and(|on| on.as_bool()), "disabled");
			state(element.CachedHasKeyboardFocus().is_ok_and(|on| on.as_bool()), "focused");
			state(flag(UIA_SelectionItemIsSelectedPropertyId), "selected");
			state(
				folding.is_some_and(|state| state == ExpandCollapseState_Expanded),
				"expanded",
			);
			state(
				folding.is_some_and(|state| state == ExpandCollapseState_Collapsed),
				"collapsed",
			);
			state(element.CachedIsPassword().is_ok_and(|on| on.as_bool()), "password");
			let value = if flag(UIA_IsTogglePatternAvailablePropertyId) {
				["0", "1", "mixed"][number(UIA_ToggleToggleStatePropertyId).unwrap_or(0).clamp(0, 2) as usize]
					.to_owned()
			} else if has_value {
				text(UIA_ValueValuePropertyId)
			} else if flag(UIA_IsRangeValuePatternAvailablePropertyId) {
				let value = element.GetCachedPropertyValue(UIA_RangeValueValuePropertyId);
				value
					.ok()
					.and_then(|value| f64::try_from(&value).ok())
					.map(|value| value.to_string())
					.unwrap_or_default()
			} else {
				String::new()
			};
			// A field of text without a value says it another way.
			let value = if !has_value && has_text && TEXT_ROLES.contains(&role) {
				whole_text(element)
			} else {
				value
			};
			let label = label.unwrap_or_else(|| text(UIA_HelpTextPropertyId));
			// Windows' own two terminals, and what others call one, as VS Code does.
			let is_terminal = has_text
				&& (class == "TermControl"
					|| crate::apps::class(window.handle) == "ConsoleWindowClass"
					|| TEXT_ROLES.contains(&role) && label.to_lowercase().contains("terminal"));
			Element {
				element: element.clone(),
				role,
				label,
				value,
				frame: window.points(&element.CachedBoundingRectangle().unwrap_or_default()),
				states,
				handle: element.CachedNativeWindowHandle().unwrap_or_default(),
				offscreen: element.CachedIsOffscreen().is_ok_and(|on| on.as_bool()),
				scrolls: flag(UIA_ScrollVerticallyScrollablePropertyId),
				has_text,
				is_terminal,
				trim: text(UIA_AutomationIdPropertyId) == "SystemMenuBar",
			}
		}
	}

	/// Whether `element` is in the target's window, or in a menu of its app: those are windows of their own.
	fn is_in(&self, element: &IUIAutomationElement, target: &Target) -> bool {
		use windows::Win32::UI::WindowsAndMessaging::{GA_ROOT, GetAncestor};
		let top = || -> windows::core::Result<HWND> {
			unsafe {
				let walker = self.automation.RawViewWalker()?;
				let mut at = element.clone();
				loop {
					let window = at.CurrentNativeWindowHandle()?;
					if !window.is_invalid() {
						return Ok(GetAncestor(window, GA_ROOT));
					}
					at = walker.GetParentElement(&at)?;
				}
			}
		};
		let own = target.window.handle;
		top()
			.is_ok_and(|top| top == own || owner(top).0 == target.app.pid && (is_menu(top) || is_hidden_core(top, own)))
	}

	/// `element` read again on its own; nothing when it is gone.
	pub fn single(&self, element: &IUIAutomationElement, window: &Window) -> Option<Element> {
		let read = unsafe { element.BuildUpdatedCache(&self.one) }.ok()?;
		Some(self.cached(&read, window))
	}

	/// The smallest element at a point of the window that `fits`.
	pub fn at(&mut self, target: &Target, (x, y): (f64, f64), fits: impl Fn(&Element) -> bool) -> Option<Element> {
		let walk = self.read(target, false).ok()?;
		let holds = |item: &&Element| {
			let frame = item.frame;
			x >= frame.x && x < frame.x + frame.width && y >= frame.y && y < frame.y + frame.height
		};
		let size = |item: &Element| item.frame.width * item.frame.height;
		walk.found
			.iter()
			.filter(holds)
			.filter(|item| fits(item))
			.min_by(|a, b| size(a).total_cmp(&size(b)))
			.cloned()
	}

	/// Reads what is in top-level window `handle`, places counted in `window`.
	fn walk(&self, handle: HWND, window: &Window, offscreen: bool) -> Walk {
		let visible = (!offscreen && window.on_screen).then(|| window.whole());
		let deadline = Instant::now() + MOST_TIME;
		let mut walker = Walker {
			reader: self,
			window,
			visible,
			steps: if child_windows(handle).into_iter().any(is_long_list) {
				Steps::Each
			} else {
				Steps::Whole
			},
			deadline,
			walk: Walk::default(),
		};
		// A menu may reach out of the window it belongs to.
		if handle != window.handle {
			walker.visible = None;
		}
		unsafe {
			let first = if walker.steps == Steps::Whole {
				&self.whole
			} else {
				&self.one
			};
			let mut root = self.automation.ElementFromHandleBuildCache(handle, first);
			if root.is_err() {
				walker.steps = Steps::Each;
				root = self.automation.ElementFromHandleBuildCache(handle, &self.one);
			}
			match root {
				Ok(root) => {
					walker.visit(&root, 0, "");
				}
				Err(_) => walker.walk.silent = true,
			}
		}
		walker.walk
	}

	/// Reads the menus app `pid` has open: they are windows of their own.
	pub fn menus(&self, target: &Target) -> Vec<Element> {
		let mut seen = HashSet::new();
		// A menu and what opened from it may each tell of both.
		menu_windows(target.app.pid)
			.into_iter()
			.flat_map(|menu| self.walk(menu, &target.window, true).found)
			.filter(|item| seen.insert(runtime_id(&item.element)))
			.collect()
	}

	/// What is in `item`.
	pub fn inside(&self, item: &Element, target: &Target) -> Vec<Element> {
		let found = unsafe {
			item.element
				.FindAllBuildCache(TreeScope_Descendants, &self.controls, &self.one)
		};
		let found = found.map(|array| listed(&array)).unwrap_or_default();
		found.iter().map(|one| self.cached(one, &target.window)).collect()
	}

	/// What a request's window shows now: its open menus first, then its elements.
	pub fn read(&mut self, target: &Target, offscreen: bool) -> Result<Walk, Failure> {
		self.open_page(target);
		let mut menus = self.menus(target);
		let mut walk = self.walk(target.window.handle, &target.window, offscreen);
		menus.append(&mut walk.found);
		walk.found = menus;
		if walk.silent {
			let message = format!(
				"{} does not say what is in this window now: it may be busy. Try again later.",
				target.app.name
			);
			return Err(failure("failed", message));
		}
		Ok(walk)
	}

	/// Chromium builds a page's accessibility only once something asks for it: asks, and waits until the page is there.
	fn open_page(&mut self, target: &Target) {
		let handle = target.window.handle;
		if !is_chromium(handle) || !self.opened.insert(handle.0 as isize) {
			return;
		}
		let deadline = Instant::now() + Duration::from_secs(4);
		while Instant::now() < deadline && !self.has_page(handle) {
			std::thread::sleep(Duration::from_millis(50));
		}
	}

	fn has_page(&self, handle: HWND) -> bool {
		unsafe {
			let page = || -> windows::core::Result<bool> {
				let root = self.automation.ElementFromHandle(handle)?;
				let kind = UIA_DocumentControlTypeId.0.into();
				let document = self
					.automation
					.CreatePropertyCondition(UIA_ControlTypePropertyId, &kind)?;
				let found = root.FindFirst(TreeScope_Descendants, &document)?;
				Ok(found.FindFirst(TreeScope_Children, &self.controls).is_ok())
			};
			page().unwrap_or(false)
		}
	}

	/// The `tree` request: the elements of a window, those whose label or value holds `label` and whose role is `role`.
	pub fn tree(&mut self, request: &Request) -> Result<Fields, Failure> {
		let target = target(request)?;
		let walk = self.read(&target, request.offscreen)?;
		let wanted = request.label.as_deref().map(str::to_lowercase);
		let holds = |text: &str| {
			wanted
				.as_ref()
				.is_none_or(|wanted| text.to_lowercase().contains(wanted))
		};
		let found: Vec<_> = walk
			.found
			.iter()
			.filter(|item| {
				request
					.role
					.as_deref()
					.is_none_or(|role| item.role.eq_ignore_ascii_case(role))
			})
			.filter(|item| holds(&item.label) || holds(&item.value))
			.collect();
		let limit = request.limit.unwrap_or(300);
		let rows = self.text_fields(&found[..found.len().min(limit)], &target);
		let mut answer = fields(json!({ "app": target.app.name, "window": target.window.fields(), "elements": rows }));
		if found.len() > limit {
			answer.insert("more".into(), json!(found.len() - limit));
		}
		if walk.outside > 0 {
			answer.insert("scrolledOut".into(), json!(walk.outside));
		}
		if walk.cut {
			answer.insert("cut".into(), json!(true));
		}
		Ok(answer)
	}

	/// The one element a request names, by reference or by label and role: what is shown first, then what is scrolled out.
	pub fn find(&mut self, request: &Request, target: &Target, roles: &[&str]) -> Result<Element, Failure> {
		let name = &target.app.name;
		if let Some(reference) = &request.r#ref {
			let found = self.references.find(reference, target.app.pid);
			let item = found.and_then(|element| self.single(&element, &target.window));
			let Some(item) = item else {
				let message = format!("{reference} is no longer in {name}. Read the window again.");
				return Err(failure("gone", message));
			};
			if !self.is_in(&item.element, target) {
				let message =
					format!("{reference} is not in this window of {name}. Name its window, or read this one again.");
				return Err(failure("no_match", message));
			}
			return Ok(item);
		}
		let wanted = words(request);
		for offscreen in [false, true] {
			let walk = self.read(target, offscreen)?;
			let matches = best(&walk.found, request, roles);
			if let [only] = matches[..] {
				return Ok(only.clone());
			}
			if !matches.is_empty() {
				let candidates: Vec<_> = matches
					.iter()
					.take(12)
					.map(|item| self.fields(item, target.app.pid))
					.collect();
				let message = format!(
					"{} elements match {wanted}. Give the ref of the one you mean.",
					matches.len()
				);
				return Err(failure("ambiguous", message).with(fields(json!({ "candidates": candidates }))));
			}
		}
		Err(failure(
			"no_match",
			format!("nothing in this window of {name} matches {wanted}"),
		))
	}
}

/// How a message names what a request looks for.
fn words(request: &Request) -> String {
	let label = request.label.as_ref().map(|label| format!("\"{label}\""));
	[request.role.clone(), label]
		.into_iter()
		.flatten()
		.collect::<Vec<_>>()
		.join(" ")
}

/// The elements that fit a request best: the same label before one that starts with it, before one that holds it.
fn best<'a>(items: &'a [Element], request: &Request, roles: &[&str]) -> Vec<&'a Element> {
	let fitting: Vec<&Element> = items
		.iter()
		.filter(|item| match &request.role {
			Some(role) => item.role.eq_ignore_ascii_case(role),
			None => roles.contains(&item.role),
		})
		.collect();
	let Some(wanted) = request.label.as_deref().map(str::to_lowercase) else {
		return fitting;
	};
	let fits: [fn(&str, &str) -> bool; 3] = [|a, b| a == b, |a, b| a.starts_with(b), |a, b| a.contains(b)];
	for fit in fits {
		let matches: Vec<_> = fitting
			.iter()
			.copied()
			.filter(|item| fit(&item.label.to_lowercase(), &wanted))
			.collect();
		// A button and the picture in it are one thing to a person.
		let pressed: Vec<_> = matches
			.iter()
			.copied()
			.filter(|item| item.role != "Image" && item.role != "Cell")
			.collect();
		if !matches.is_empty() {
			return if pressed.is_empty() { matches } else { pressed };
		}
	}
	Vec::new()
}

/// The most rows a classic list may have to be read with everything else: its app describes every one of them, shown or not,
/// and is busy with that long after nobody waits for it any more.
const MOST_ROWS: usize = 200;

/// Whether `top` is the inner window of an app in frame `frame`: Windows takes it out of the frame while it is minimized.
fn is_hidden_core(top: HWND, frame: HWND) -> bool {
	class(top) == "Windows.UI.Core.CoreWindow" && class(frame) == "ApplicationFrameWindow"
}

fn is_long_list(window: HWND) -> bool {
	!window.is_invalid()
		&& class(window).contains("SysListView32")
		&& ask(window, LVM_GETITEMCOUNT, 0, 0).is_some_and(|count| count > MOST_ROWS)
}

thread_local! {
	/// For questions of any thread about a pop-up.
	static AUTOMATION: Option<IUIAutomation> = unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL) }.ok();
}

/// Whether a pop-up of Windows' newer apps holds a menu or a list: hints and bubbles open in the same kind of window.
fn holds_menu(popup: HWND) -> bool {
	let asked = |automation: &IUIAutomation| unsafe {
		let kinds = [
			UIA_MenuItemControlTypeId,
			UIA_ListItemControlTypeId,
			UIA_MenuControlTypeId,
			UIA_ListControlTypeId,
		];
		let mut any = automation.CreateFalseCondition()?;
		for kind in kinds {
			let one = automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &kind.0.into())?;
			any = automation.CreateOrCondition(&any, &one)?;
		}
		automation
			.ElementFromHandle(popup)?
			.FindFirst(TreeScope_Descendants, &any)
	};
	AUTOMATION.with(|automation| automation.as_ref().is_some_and(|automation| asked(automation).is_ok()))
}

/// The windows app `pid` has menus open in.
pub fn menu_windows(pid: u32) -> Vec<HWND> {
	use windows::Win32::UI::WindowsAndMessaging::IsWindowVisible;
	top_windows()
		.into_iter()
		.filter(|&window| owner(window).0 == pid && unsafe { IsWindowVisible(window) }.as_bool())
		.filter(|&window| is_menu(window))
		.filter(|&window| !class(window).starts_with("Microsoft.UI.Content") || holds_menu(window))
		.collect()
}

/// Whether a window is Chromium's: Edge, Chrome, Electron apps.
pub fn is_chromium(window: HWND) -> bool {
	class(window).starts_with("Chrome_WidgetWin")
}

/// How much of a text is read where a field gives no value.
pub const MOST_OF_TEXT: i32 = 20_000;

/// All text of a field, its beginning where it is long.
fn whole_text(element: &IUIAutomationElement) -> String {
	unsafe {
		let read = || -> windows::core::Result<BSTR> {
			let text: IUIAutomationTextPattern = element.GetCurrentPatternAs(UIA_TextPatternId)?;
			text.DocumentRange()?.GetText(MOST_OF_TEXT)
		};
		read().map(|text| String::from_utf16_lossy(&text)).unwrap_or_default()
	}
}

/// What decides a role besides the type an app gives.
struct Traits {
	/// It opens and closes: a list, a menu, a branch.
	opens: bool,
	writable: bool,
	has_text: bool,
	heading: bool,
}

/// An element's role, named as on macOS.
fn role(kind: UIA_CONTROLTYPE_ID, class: &str, is: Traits) -> &'static str {
	#[allow(non_upper_case_globals)]
	match kind {
		UIA_ButtonControlTypeId if is.opens => "MenuButton",
		UIA_ButtonControlTypeId | UIA_HeaderItemControlTypeId => "Button",
		UIA_SplitButtonControlTypeId => "MenuButton",
		UIA_MenuItemControlTypeId => "MenuItem",
		UIA_MenuControlTypeId => "Menu",
		UIA_MenuBarControlTypeId => "MenuBar",
		UIA_CheckBoxControlTypeId => "CheckBox",
		UIA_RadioButtonControlTypeId => "RadioButton",
		UIA_ComboBoxControlTypeId if is.writable => "ComboBox",
		UIA_ComboBoxControlTypeId => "PopUpButton",
		// One that takes several lines says so in its class, or not at all.
		UIA_EditControlTypeId if class.contains("RichEdit") || class.contains("Scintilla") => "TextArea",
		UIA_EditControlTypeId => "TextField",
		UIA_DocumentControlTypeId if class.contains("RichEdit") || is.writable && is.has_text => "TextArea",
		UIA_DocumentControlTypeId => "WebArea",
		UIA_HyperlinkControlTypeId => "Link",
		UIA_ListItemControlTypeId | UIA_TreeItemControlTypeId | UIA_DataItemControlTypeId => "Row",
		UIA_TabItemControlTypeId => "Tab",
		UIA_TabControlTypeId => "TabGroup",
		UIA_TextControlTypeId if is.heading => "Heading",
		UIA_TextControlTypeId => "StaticText",
		UIA_ImageControlTypeId => "Image",
		UIA_SliderControlTypeId => "Slider",
		UIA_SpinnerControlTypeId => "Incrementor",
		UIA_ProgressBarControlTypeId => "ProgressIndicator",
		UIA_ScrollBarControlTypeId => "ScrollBar",
		UIA_TableControlTypeId | UIA_DataGridControlTypeId => "Table",
		UIA_ListControlTypeId => "List",
		UIA_TreeControlTypeId => "Outline",
		UIA_ToolBarControlTypeId => "Toolbar",
		UIA_WindowControlTypeId => "Window",
		_ if is.heading => "Heading",
		_ => "Group",
	}
}
