//! Menus. A classic app's menu bar is read and its items are taken without opening anything. Every other menu opens in a
//! window of its own above everybody's: only for a caller who accepts that, and never left open: its item is taken at
//! once, or its items are read and it is closed.

use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::UIA_ExpandCollapsePatternId;
use windows::Win32::UI::Accessibility::{ExpandCollapseState_Expanded, IUIAutomationExpandCollapsePattern};
use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::actions::{Pressed, perform};
use crate::apps::{Target, class};
use crate::elements::{Element, Reader, menu_windows};
use crate::guard::{go_on, is_in_front, may_disturb};
use crate::keys::{Chord, Modifiers};
use crate::messages::{ask, key, post};
use crate::turn;
use crate::wire::{Failure, Fields, Request, failure, fields};

/// How a caller accepts it.
const ACCEPT: &str = "Say mayDisturb: true if that is all right, best with choose: the item to take.";

/// Whether an app has a menu open in a window of its own.
pub fn is_open(target: &Target) -> bool {
	!menu_windows(target.app.pid).is_empty()
}

/// Refuses while a menu is open: the app then waits for the menu and takes nothing else.
pub fn need_none(target: &Target) -> Result<(), Failure> {
	if !wait_closed(target, Duration::from_millis(500)) {
		let name = &target.app.name;
		let message = format!("{name} has a menu open: press one of its items, or close it with close_menu");
		return Err(failure("menu_open", message));
	}
	Ok(())
}

/// Refuses to open what is known to be a menu of an app behind without the caller's yes.
pub fn need_may_disturb(request: &Request, target: &Target, what: &str) -> Result<(), Failure> {
	if may_disturb(request, target) {
		return Ok(());
	}
	let message = format!("{what} opens a menu above the windows of the person at this computer. {ACCEPT}");
	Err(failure("may_disturb", message))
}

/// Whether the app opens a menu within `time`.
pub fn wait_open(target: &Target, time: Duration) -> bool {
	let deadline = Instant::now() + time;
	loop {
		if is_open(target) {
			return true;
		}
		if Instant::now() > deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(5));
	}
}

/// Whether the app has no menu open any more within `time`.
pub fn wait_closed(target: &Target, time: Duration) -> bool {
	let deadline = Instant::now() + time;
	while is_open(target) {
		if Instant::now() > deadline {
			return false;
		}
		std::thread::sleep(Duration::from_millis(5));
	}
	true
}

/// The names in a menu's path: `Font > Bold`.
fn path(text: &str) -> impl Iterator<Item = &str> {
	text.split('>').map(str::trim).filter(|name| !name.is_empty())
}

/// A menu item's name as compared: three dots are as good as the one character menus use, and what follows a tab is its
/// shortcut.
fn plain(name: &str) -> String {
	name.split('\t')
		.next()
		.unwrap_or("")
		.replace("...", "…")
		.trim()
		.to_lowercase()
}

/// Deals with the menu an action opened by `opener`: takes the item asked for, or reads the items; it is closed in
/// every case.
pub fn popup(
	reader: &mut Reader,
	target: &Target,
	request: &Request,
	opener: Option<&Element>,
	did: &Fields,
) -> Result<Fields, Failure> {
	let result = if may_disturb(request, target) {
		taken(reader, target, request, opener)
	} else {
		let message = format!("This opened a menu above other windows. It was closed again. {ACCEPT}");
		Err(failure("may_disturb", message).with(did.clone()))
	};
	close(target, opener);
	result
}

fn taken(reader: &mut Reader, target: &Target, request: &Request, opener: Option<&Element>) -> Result<Fields, Failure> {
	let Some(choice) = &request.choose else {
		let items: Vec<_> = settled(reader, target, opener)
			.iter()
			.filter(|item| is_item(item) && !item.label.is_empty())
			.map(|item| json!({ "item": item.label, "disabled": item.is("disabled") }))
			.collect();
		return Ok(fields(json!({ "menu": items, "menuClosed": true })));
	};
	Ok(fields(json!({ "chose": choose(reader, target, choice, opener)? })))
}

/// Takes the item `choice` names of the menu that is open, submenus opened on the way.
fn choose(reader: &mut Reader, target: &Target, choice: &str, opener: Option<&Element>) -> Result<String, Failure> {
	let names: Vec<&str> = path(choice).collect();
	let mut label = String::new();
	for (at, name) in names.iter().enumerate() {
		let item = wait_item(reader, target, name, opener)?;
		if item.is("disabled") {
			return Err(disabled(&item.label));
		}
		let last = at == names.len() - 1;
		if let Pressed::Refused = perform(&item, if last { Wanted::Take } else { Wanted::Open }, target)? {
			return Err(failure("failed", format!("the menu item {name} took no press")));
		}
		label = item.label;
	}
	Ok(label)
}

/// Takes an item of a menu drawn in the window itself, which opens no window of its own.
pub fn choose_inside(
	reader: &mut Reader,
	target: &Target,
	choice: &str,
	opener: Option<&Element>,
) -> Result<String, Failure> {
	let deadline = Instant::now() + Duration::from_millis(1500);
	loop {
		turn::go_on()?;
		let found = reader.read(target, true)?.found;
		let fits = |item: &&Element| matches!(item.role, "MenuItem" | "Row") && plain(&item.label) == plain(choice);
		if let Some(item) = found.iter().find(fits) {
			let pressed = perform(item, Wanted::Take, target)?;
			// A list whose item was selected may stay open.
			if let Some(opener) = opener {
				fold(opener);
			}
			return match pressed {
				Pressed::Done(_) | Pressed::Slow => Ok(item.label.clone()),
				_ => Err(failure("failed", format!("{} took no press", item.words()))),
			};
		}
		if Instant::now() > deadline {
			return Err(failure("no_match", format!("nothing opened that has an item {choice}")));
		}
		std::thread::sleep(Duration::from_millis(40));
	}
}

/// What is wanted of an item: to take it, or to open what is below it.
#[derive(Clone, Copy, PartialEq)]
pub enum Wanted {
	Take,
	Open,
}

/// The item `name` of an open menu, once it is there: menus slide open.
fn wait_item(reader: &mut Reader, target: &Target, name: &str, opener: Option<&Element>) -> Result<Element, Failure> {
	let deadline = Instant::now() + Duration::from_millis(1500);
	loop {
		turn::go_on()?;
		let items = shown(reader, target, opener);
		if let Some(item) = items
			.iter()
			.find(|item| is_item(item) && plain(&item.label) == plain(name))
		{
			return Ok(item.clone());
		}
		if Instant::now() > deadline {
			let there: Vec<&str> = items
				.iter()
				.filter(|item| is_item(item))
				.map(|item| item.label.as_str())
				.collect();
			let message = format!("the menu has no item {name}. There are: {}.", there.join(", "));
			return Err(failure("no_match", message));
		}
		std::thread::sleep(Duration::from_millis(40));
	}
}

fn is_item(item: &Element) -> bool {
	matches!(item.role, "MenuItem" | "Row" | "RadioButton" | "CheckBox" | "Button")
}

/// The items of the open menus, once they say them. The list of a page's box says nothing itself: they are in the box.
fn shown(reader: &Reader, target: &Target, opener: Option<&Element>) -> Vec<Element> {
	let deadline = Instant::now() + Duration::from_millis(1000);
	loop {
		let mut items = reader.menus(target);
		if !items.iter().any(is_item)
			&& let Some(opener) = opener.filter(|opener| opener.role == "ComboBox" || opener.role == "PopUpButton")
		{
			items = reader.inside(opener, target);
		}
		if items.iter().any(is_item) || Instant::now() > deadline {
			return items;
		}
		std::thread::sleep(Duration::from_millis(20));
	}
}

/// The items of the open menus once no more come: an app may fill its menu while it opens.
fn settled(reader: &Reader, target: &Target, opener: Option<&Element>) -> Vec<Element> {
	let mut items = shown(reader, target, opener);
	for _ in 0..8 {
		std::thread::sleep(Duration::from_millis(60));
		let now = shown(reader, target, opener);
		if now.len() == items.len() {
			break;
		}
		items = now;
	}
	items
}

/// Closes the menus of an app and waits until they are gone; answers whether they are. `opener`: what opened them.
pub fn close(target: &Target, opener: Option<&Element>) -> bool {
	let closed = |time| wait_closed(target, Duration::from_millis(time));
	// One whose item was taken closes by itself.
	if closed(250) {
		return true;
	}
	for _ in 0..3 {
		if let Some(opener) = opener {
			fold(opener);
		}
		if closed(300) {
			return true;
		}
		for menu in menu_windows(target.app.pid) {
			let owner = unsafe { GetWindow(menu, GW_OWNER) }.unwrap_or(target.window.handle);
			let escape = Chord {
				key: VK_ESCAPE,
				with: Modifiers::default(),
			};
			post(owner, WM_CANCELMODE, 0, 0);
			// A newer app closes its menus when its window is left. One behind is left already; one in front hears so only
			// where nothing else helped, and at once that it is back.
			if is_in_front(target) {
				key(menu, escape);
				if closed(300) {
					return true;
				}
				post(owner, WM_ACTIVATE, WA_INACTIVE as usize, 0);
				post(owner, WM_ACTIVATE, WA_ACTIVE as usize, 0);
				continue;
			}
			post(owner, WM_ACTIVATE, WA_INACTIVE as usize, 0);
			if closed(300) {
				return true;
			}
			key(menu, escape);
		}
		if closed(300) {
			return true;
		}
	}
	false
}

/// Folds what `opener` opened.
fn fold(opener: &Element) {
	unsafe {
		let folding = opener
			.element
			.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId);
		if let Ok(folding) = folding
			&& folding.CurrentExpandCollapseState() == Ok(ExpandCollapseState_Expanded)
		{
			let _ = folding.Collapse();
		}
	}
}

/// Why a menu item is off.
pub fn disabled(item: &str) -> Failure {
	let message =
		format!("{item} is disabled. Apps disable what acts on the front window or its selection in the background.");
	failure("disabled", message)
}

/// The classic menu bar of a window, if it has one.
pub fn bar(window: HWND) -> Option<HMENU> {
	let menu = unsafe { GetMenu(window) };
	(!menu.is_invalid()).then_some(menu)
}

/// An item of a classic menu.
struct Item {
	name: String,
	id: u32,
	below: Option<HMENU>,
	enabled: bool,
}

/// The items of a classic menu, brought up to date by the app as if it were about to open.
fn items(window: HWND, menu: HMENU, place: i32) -> Vec<Item> {
	ask(window, WM_INITMENUPOPUP, menu.0 as usize, place as isize);
	unsafe {
		(0..GetMenuItemCount(Some(menu)).max(0))
			.map(|at| {
				let mut units = [0; 260];
				let length = GetMenuStringW(menu, at as u32, Some(&mut units), MF_BYPOSITION);
				let below = GetSubMenu(menu, at);
				let state = MENU_ITEM_FLAGS(GetMenuState(menu, at as u32, MF_BYPOSITION) & 0xff);
				Item {
					name: String::from_utf16_lossy(&units[..length.max(0) as usize]).replace('&', ""),
					id: GetMenuItemID(menu, at),
					below: (!below.is_invalid()).then_some(below),
					enabled: !state.contains(MF_GRAYED) && !state.contains(MF_DISABLED),
				}
			})
			.collect()
	}
}

/// Takes the item `path_text` names of the classic menu bar `menu`: as the app's own menu does, but nothing opens.
pub fn take_classic(target: &Target, menu: HMENU, path_text: &str) -> Result<Fields, Failure> {
	let window = target.window.handle;
	ask(window, WM_INITMENU, menu.0 as usize, 0);
	let (mut at, mut place) = (menu, 0);
	let names: Vec<&str> = path(path_text).collect();
	for (depth, name) in names.iter().enumerate() {
		let there = items(window, at, place);
		let Some(found) = there.iter().position(|item| plain(&item.name) == plain(name)) else {
			let names: Vec<String> = there
				.iter()
				.filter(|item| !item.name.is_empty())
				.map(|item| plain_name(&item.name))
				.collect();
			let message = format!(
				"{} has no menu item {name}. There are: {}.",
				target.app.name,
				names.join(", ")
			);
			return Err(failure("no_match", message));
		};
		let item = &there[found];
		if !item.enabled {
			return Err(disabled(path_text));
		}
		match (item.below, depth == names.len() - 1) {
			(Some(below), false) => (at, place) = (below, found as i32),
			(None, true) => return command(target, item),
			(Some(below), true) => {
				let inside: Vec<String> = items(window, below, found as i32)
					.iter()
					.map(|item| plain_name(&item.name))
					.collect();
				let message = format!("{name} is a menu. In it are: {}.", inside.join(", "));
				return Err(failure("no_action", message));
			}
			(None, false) => return Err(failure("no_match", format!("{name} is an item, not a menu"))),
		}
	}
	Err(failure("bad_request", "name a menu item: File > Save"))
}

fn plain_name(name: &str) -> String {
	name.split('\t').next().unwrap_or("").to_owned()
}

/// Tells the app that `item` was taken.
fn command(target: &Target, item: &Item) -> Result<Fields, Failure> {
	go_on(target)?;
	post(target.window.handle, WM_COMMAND, item.id as usize, 0);
	Ok(fields(json!({ "did": "pressed", "chose": plain_name(&item.name) })))
}

/// The item of a classic menu bar whose shortcut is `chord`, taken: an app in the background may not take the keys.
pub fn take_shortcut(target: &Target, chord: Chord) -> Option<Result<Fields, Failure>> {
	let menu = bar(target.window.handle)?;
	ask(target.window.handle, WM_INITMENU, menu.0 as usize, 0);
	let item = shortcut_item(target.window.handle, menu, chord, 0)?;
	if !item.enabled {
		return Some(Err(disabled(&plain_name(&item.name))));
	}
	Some(command(target, &item))
}

fn shortcut_item(window: HWND, menu: HMENU, chord: Chord, depth: usize) -> Option<Item> {
	for item in items(window, menu, 0) {
		if let Some(below) = item.below
			&& depth < 3
		{
			if let Some(found) = shortcut_item(window, below, chord, depth + 1) {
				return Some(found);
			}
			continue;
		}
		if let Some((_, keys)) = item.name.split_once('\t')
			&& crate::keys::chord(&english(keys)).is_ok_and(|own| own == chord)
		{
			return Some(item);
		}
	}
	None
}

/// A shortcut as a menu writes it, with the names this driver uses.
fn english(keys: &str) -> String {
	let names = [
		("strg", "ctrl"),
		("umschalt", "shift"),
		("entf", "delete"),
		("eingabe", "return"),
		("del", "delete"),
		("esc", "escape"),
	];
	keys.split('+')
		.map(|key| {
			let key = key.trim().to_lowercase();
			names
				.iter()
				.find(|(own, _)| *own == key)
				.map_or(key, |(_, name)| (*name).to_owned())
		})
		.collect::<Vec<_>>()
		.join("+")
}

/// Whether `item` is a combo box of the classic kind.
pub fn is_classic_box(item: &Element) -> bool {
	let class = class(item.handle).to_lowercase();
	!item.handle.is_invalid() && class.contains("combobox") && !class.contains("ex32")
}

/// Takes `choice` in a classic combo box without opening it.
pub fn choose_in_box(target: &Target, item: &Element, choice: &str) -> Result<Fields, Failure> {
	let window = item.handle;
	let text = |at: usize| {
		ask(window, CB_GETLBTEXTLEN, at, 0).filter(|&length| length < 4096)?;
		// More than it said: the list may be another by the time it is read.
		let mut units = vec![0u16; 1 << 16];
		let length = ask(window, CB_GETLBTEXT, at, units.as_mut_ptr() as isize)?;
		Some(String::from_utf16_lossy(&units[..length.min(units.len())]))
	};
	let count = ask(window, CB_GETCOUNT, 0, 0).unwrap_or(0);
	let names: Vec<String> = (0..count.min(5000)).map_while(text).collect();
	let Some(at) = names.iter().position(|name| plain(name) == plain(choice)) else {
		let there = names.iter().take(40).cloned().collect::<Vec<_>>().join(", ");
		return Err(failure(
			"no_match",
			format!("the list has no {choice}. There are: {there}."),
		));
	};
	go_on(target)?;
	ask(window, CB_SETCURSEL, at, 0).ok_or_else(|| failure("failed", format!("{} took no choice", item.words())))?;
	// The app hears of it as if a person had taken it.
	unsafe {
		let id = GetDlgCtrlID(window) as usize & 0xffff;
		if let Ok(parent) = GetParent(window) {
			for news in [CBN_SELENDOK, CBN_SELCHANGE] {
				ask(parent, WM_COMMAND, id | (news as usize) << 16, window.0 as isize);
			}
		}
	}
	Ok(fields(json!({ "did": "chose", "chose": names[at] })))
}

/// The `close_menu` request.
pub fn close_all(target: &Target) -> Result<Fields, Failure> {
	if !close(target, None) {
		return Err(failure("menu_open", "the menu stays open"));
	}
	Ok(fields(json!({ "did": "closed the menu" })))
}
