//! Apps and their windows: found by name, never raised.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;

use serde_json::json;
use windows::ApplicationModel::AppInfo;
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HWND, LPARAM, RECT, TRUE, WIN32_ERROR};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Threading::{
	OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
	EnumChildWindows, EnumWindows, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetForegroundWindow,
	GetShellWindow, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
	IsHungAppWindow, IsIconic, IsWindowVisible, WINDOW_STYLE, WS_CAPTION, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_POPUP,
	WS_THICKFRAME,
};
use windows::core::{BOOL, HSTRING, PWSTR};

use crate::wire::{Failure, Fields, Request, failure, fields};

/// A place in a window, in its points: x, y, width, height.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frame {
	pub x: f64,
	pub y: f64,
	pub width: f64,
	pub height: f64,
}

impl Frame {
	pub fn numbers(&self) -> [i64; 4] {
		[self.x, self.y, self.width, self.height].map(|number| number.round() as i64)
	}

	pub fn is_empty(&self) -> bool {
		self.width <= 0.0 || self.height <= 0.0
	}

	/// The part of this frame inside `other`; empty where they don't meet.
	pub fn inside(&self, other: &Frame) -> Frame {
		let x = self.x.max(other.x);
		let y = self.y.max(other.y);
		let width = (self.x + self.width).min(other.x + other.width) - x;
		let height = (self.y + self.height).min(other.y + other.height) - y;
		Frame {
			x,
			y,
			width: width.max(0.0),
			height: height.max(0.0),
		}
	}

	pub fn middle(&self) -> (f64, f64) {
		(self.x + self.width / 2.0, self.y + self.height / 2.0)
	}
}

/// A window of an app.
#[derive(Clone)]
pub struct Window {
	pub handle: HWND,
	/// Its app's process: of an app in a frame of Windows' own, the app inside.
	pub pid: u32,
	pub title: String,
	/// What a person sees of it, on the screen, in pixels.
	pub pixels: RECT,
	/// Pixels per point.
	pub scale: f64,
	/// Shown on this desktop: not minimized, not on another virtual desktop.
	pub on_screen: bool,
}

impl Window {
	pub fn number(&self) -> i64 {
		number(self.handle)
	}

	pub fn fields(&self) -> Fields {
		let at = [
			self.pixels.left,
			self.pixels.top,
			self.pixels.right - self.pixels.left,
			self.pixels.bottom - self.pixels.top,
		]
		.map(|pixels| (f64::from(pixels) / self.scale).round() as i64);
		fields(json!({ "window": self.number(), "title": self.title, "at": at, "onScreen": self.on_screen }))
	}

	/// The whole window in its own points.
	pub fn whole(&self) -> Frame {
		self.points(&self.pixels)
	}

	/// A place on the screen as this window's points.
	pub fn points(&self, pixels: &RECT) -> Frame {
		Frame {
			x: f64::from(pixels.left - self.pixels.left) / self.scale,
			y: f64::from(pixels.top - self.pixels.top) / self.scale,
			width: f64::from(pixels.right - pixels.left) / self.scale,
			height: f64::from(pixels.bottom - pixels.top) / self.scale,
		}
	}
}

/// A window's number in answers.
pub fn number(window: HWND) -> i64 {
	window.0 as i64
}

/// An app: a process with windows.
#[derive(Clone)]
pub struct App {
	pub pid: u32,
	pub name: String,
	/// What names it wherever it runs: a packaged app's model id, else its program's file name.
	pub id: String,
}

/// Every top-level window, front to back.
pub fn top_windows() -> Vec<HWND> {
	let mut found: Vec<HWND> = Vec::new();
	let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
	found
}

/// The windows in `window`.
pub fn child_windows(window: HWND) -> Vec<HWND> {
	let mut found: Vec<HWND> = Vec::new();
	let _ = unsafe { EnumChildWindows(Some(window), Some(collect), LPARAM(&raw mut found as isize)) };
	found
}

unsafe extern "system" fn collect(window: HWND, found: LPARAM) -> BOOL {
	unsafe { (*(found.0 as *mut Vec<HWND>)).push(window) };
	TRUE
}

/// The class of a window: what kind of thing it is to its app.
pub fn class(window: HWND) -> String {
	let mut units = [0; 256];
	let length = unsafe { GetClassNameW(window, &mut units) };
	String::from_utf16_lossy(&units[..length.max(0) as usize])
}

/// The process and the thread of a window.
pub fn owner(window: HWND) -> (u32, u32) {
	let mut pid = 0;
	let thread = unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
	(pid, thread)
}

/// The class of the frame Windows puts around an app of its older kind (UWP), and of the app's window in it.
const FRAME_CLASS: &str = "ApplicationFrameWindow";
const CORE_CLASS: &str = "Windows.UI.Core.CoreWindow";

/// The process whose app a person sees in top-level window `window`.
pub fn app_process(window: HWND) -> u32 {
	let (pid, _) = owner(window);
	if class(window) != FRAME_CLASS {
		return pid;
	}
	child_windows(window)
		.into_iter()
		.map(|child| owner(child).0)
		.find(|&own| own != pid)
		.unwrap_or(pid)
}

/// Classes of the windows of Windows' own surface: the desktop, the taskbar and what they open.
const SHELL_CLASSES: [&str; 6] = [
	"Progman",
	"WorkerW",
	"Shell_TrayWnd",
	"Shell_SecondaryTrayWnd",
	"XamlExplorerHostIslandWindow",
	"ForegroundStaging",
];

/// Whether `window` is one a person uses as a window: no tooltip, no menu, not part of Windows' own surface.
fn ordinary(window: HWND) -> bool {
	unsafe {
		if !IsWindowVisible(window).as_bool() || window == GetShellWindow() {
			return false;
		}
		let style = GetWindowLongPtrW(window, GWL_EXSTYLE) as u32;
		if style & WS_EX_TOOLWINDOW.0 != 0 && style & WS_EX_APPWINDOW.0 == 0 {
			return false;
		}
	}
	let class = class(window);
	// Of an app in a frame, the frame is the window.
	!SHELL_CLASSES.contains(&class.as_str()) && class != CORE_CLASS && !is_menu(window)
}

/// Whether Windows hides `window` although it is "visible": suspended, or on another virtual desktop.
fn cloaked(window: HWND) -> u32 {
	let mut cloaked = 0u32;
	let read = unsafe { DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4) };
	if read.is_ok() { cloaked } else { 0 }
}

/// Hidden by Windows' shell: on another virtual desktop. An app hides itself with other values.
const CLOAKED_SHELL: u32 = 2;

fn title(window: HWND) -> String {
	let mut units = [0; 512];
	let length = unsafe { GetWindowTextW(window, &mut units) };
	String::from_utf16_lossy(&units[..length.max(0) as usize])
}

/// What a person sees of a window: without the invisible border it is resized by.
fn visible_frame(window: HWND) -> RECT {
	let mut frame = RECT::default();
	unsafe {
		let size = size_of::<RECT>() as u32;
		if DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, (&raw mut frame).cast(), size).is_err() {
			let _ = GetWindowRect(window, &mut frame);
		}
	}
	frame
}

/// `window` as answers and actions use it.
pub fn describe(window: HWND) -> Window {
	let minimized = unsafe { IsIconic(window) }.as_bool();
	Window {
		handle: window,
		pid: app_process(window),
		title: title(window),
		pixels: visible_frame(window),
		scale: f64::from(unsafe { GetDpiForWindow(window) }.max(96)) / 96.0,
		on_screen: !minimized && cloaked(window) == 0,
	}
}

/// The ordinary windows of every app, front to back; those another virtual desktop shows too.
pub fn windows() -> Vec<Window> {
	top_windows()
		.into_iter()
		.filter(|&window| ordinary(window) && matches!(cloaked(window), 0 | CLOAKED_SHELL))
		.map(describe)
		.filter(|window| {
			let whole = window.whole();
			// What is hidden and has no name is an app's own business.
			if window.on_screen {
				whole.width > 40.0 && whole.height > 40.0
			} else {
				!window.title.is_empty()
			}
		})
		.collect()
}

/// The ordinary windows on screen, front to back, each with its app's process.
pub fn window_order() -> Vec<(HWND, u32)> {
	top_windows()
		.into_iter()
		.filter(|&window| ordinary(window) && cloaked(window) == 0 && !unsafe { IsIconic(window) }.as_bool())
		.map(|window| (window, app_process(window)))
		.collect()
}

/// Whether `window` is one that a menu, a list of choices or the like opened in: Windows' own menus, those of its newer
/// apps, the pop-ups of combo boxes and of Chromium.
pub fn is_menu(window: HWND) -> bool {
	let class = class(window);
	if class.starts_with("Chrome_WidgetWin") {
		let style = WINDOW_STYLE(unsafe { GetWindowLongPtrW(window, GWL_STYLE) } as u32);
		let owned = unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid());
		return owned && style.contains(WS_POPUP) && !style.contains(WS_CAPTION) && !style.contains(WS_THICKFRAME);
	}
	matches!(
		class.as_str(),
		"#32768" | "ComboLBox" | "Microsoft.UI.Content.PopupWindowSiteBridge"
	) || class.starts_with("Xaml_WindowedPopupClass")
}

/// The process of the window in front; 0 where there is none.
pub fn front_process() -> u32 {
	let window = unsafe { GetForegroundWindow() };
	if window.is_invalid() { 0 } else { app_process(window) }
}

thread_local! {
	/// Apps already described, by process: reading a program's name takes a while.
	static KNOWN: RefCell<HashMap<u32, (String, App)>> = RefCell::default();
}

/// App `pid` with its name.
pub fn app(pid: u32) -> App {
	let path = program(pid);
	let known = KNOWN.with_borrow(|known| {
		known
			.get(&pid)
			.filter(|(own, _)| *own == path)
			.map(|(_, app)| app.clone())
	});
	if let Some(app) = known {
		return app;
	}
	let file = Path::new(&path)
		.file_name()
		.map(|name| name.to_string_lossy().into_owned())
		.unwrap_or_default();
	let stem = file
		.strip_suffix(".exe")
		.or_else(|| file.strip_suffix(".EXE"))
		.unwrap_or(&file)
		.to_owned();
	let packaged = model_id(pid).map(|id| (package_name(&id), id));
	let (name, id) = match packaged {
		Some((name, id)) => (name, id),
		None => (None, file),
	};
	let name = name
		.or_else(|| description(&path))
		.filter(|name| !name.trim().is_empty())
		.unwrap_or(stem);
	let app = App {
		pid,
		name: name.trim().to_owned(),
		id,
	};
	KNOWN.with_borrow_mut(|known| known.insert(pid, (path, app.clone())));
	app
}

/// The full path of a process's program; empty where Windows does not tell.
fn program(pid: u32) -> String {
	let mut units = [0; 1024];
	let mut length = units.len() as u32;
	unsafe {
		let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
			return String::new();
		};
		let read = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(units.as_mut_ptr()), &mut length);
		let _ = CloseHandle(process);
		if read.is_err() {
			String::new()
		} else {
			String::from_utf16_lossy(&units[..length as usize])
		}
	}
}

/// The model id of a packaged app: `Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`.
fn model_id(pid: u32) -> Option<String> {
	let mut units = [0; 256];
	let mut length = units.len() as u32;
	unsafe {
		let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
		let read: WIN32_ERROR = GetApplicationUserModelId(process, &mut length, Some(PWSTR(units.as_mut_ptr())));
		let _ = CloseHandle(process);
		(read == ERROR_SUCCESS).then(|| String::from_utf16_lossy(&units[..length.max(1) as usize - 1]))
	}
}

fn package_name(id: &str) -> Option<String> {
	let info = AppInfo::GetFromAppUserModelId(&HSTRING::from(id)).ok()?;
	Some(info.DisplayInfo().ok()?.DisplayName().ok()?.to_string_lossy())
}

/// The name a program's file gives itself: `Microsoft Edge`.
fn description(path: &str) -> Option<String> {
	let path = HSTRING::from(path);
	unsafe {
		let size = GetFileVersionInfoSizeW(&path, None);
		if size == 0 {
			return None;
		}
		let mut block = vec![0u8; size as usize];
		GetFileVersionInfoW(&path, None, size, block.as_mut_ptr().cast()).ok()?;
		let (mut value, mut length) = (std::ptr::null_mut(), 0);
		let languages = HSTRING::from("\\VarFileInfo\\Translation");
		if !VerQueryValueW(block.as_ptr().cast(), &languages, &mut value, &mut length).as_bool() || length < 4 {
			return None;
		}
		let [language, page] = *value.cast::<[u16; 2]>();
		let key = HSTRING::from(format!("\\StringFileInfo\\{language:04x}{page:04x}\\FileDescription"));
		if !VerQueryValueW(block.as_ptr().cast(), &key, &mut value, &mut length).as_bool() || length == 0 {
			return None;
		}
		let units = std::slice::from_raw_parts(value.cast::<u16>(), length as usize);
		Some(String::from_utf16_lossy(units).trim_end_matches('\0').to_owned())
	}
}

/// The apps with windows, or the one named, each with its windows.
pub fn apps(request: &Request) -> Result<Fields, Failure> {
	let all = windows();
	let front = front_process();
	let named = request.app.as_deref().map(|name| named(name, &all)).transpose()?;
	let mut pids: Vec<u32> = Vec::new();
	for window in &all {
		if !pids.contains(&window.pid) && named.as_ref().is_none_or(|apps| has(apps, window)) {
			pids.push(window.pid);
		}
	}
	let rows: Vec<_> = pids
		.into_iter()
		.map(|pid| {
			let app = app(pid);
			let own: Vec<_> = all
				.iter()
				.filter(|window| window.pid == pid)
				.map(Window::fields)
				.collect();
			let kept = crate::session::elevated_above(pid);
			let mut row = fields(json!({
				"app": app.name, "bundle": app.id, "pid": pid, "inFront": pid == front, "windows": own,
			}));
			if kept {
				row.insert("administrator".into(), json!(true));
			}
			row
		})
		.collect();
	Ok(fields(json!({ "apps": rows })))
}

/// Whether `window` belongs to one of `apps`.
fn has(apps: &[App], window: &Window) -> bool {
	apps.iter().any(|app| app.pid == window.pid)
}

/// The app with windows that `name` names: its id, its program's file, its name or its process id, in any case. An app
/// may be several processes, each with windows of its own.
fn named(name: &str, windows: &[Window]) -> Result<Vec<App>, Failure> {
	let wanted = name.to_lowercase();
	let mut open: Vec<App> = Vec::new();
	for window in windows {
		if !open.iter().any(|app| app.pid == window.pid) {
			open.push(app(window.pid));
		}
	}
	let fits: [&dyn Fn(&App) -> bool; 3] = [
		&|app| app.pid.to_string() == wanted || app.name.to_lowercase() == wanted || app.id.to_lowercase() == wanted,
		&|app| app.id.to_lowercase().strip_suffix(".exe") == Some(&wanted) || package(&app.id.to_lowercase()) == wanted,
		// "Edge" for "Microsoft Edge".
		&|app| app.name.to_lowercase().split_whitespace().any(|word| word == wanted),
	];
	for fits in fits {
		let found: Vec<App> = open.iter().filter(|app| fits(app)).cloned().collect();
		if !found.is_empty() {
			return Ok(found);
		}
	}
	let mut names: Vec<String> = open.into_iter().map(|app| app.name).collect();
	names.sort();
	names.dedup();
	Err(failure(
		"no_app",
		format!("{name} has no window open. Open are: {}.", names.join(", ")),
	))
}

/// The package of a model id, without its publisher: `microsoft.windowscalculator`.
fn package(id: &str) -> &str {
	id.split('_').next().unwrap_or(id)
}

/// What an action works on: an app and one of its windows.
#[derive(Clone)]
pub struct Target {
	pub app: App,
	pub window: Window,
}

/// The app and window a request names: without `window`, the front one of the app's windows.
pub fn target(request: &Request) -> Result<Target, Failure> {
	let name = request
		.app
		.as_deref()
		.ok_or_else(|| failure("bad_request", "name an app: its id or its name"))?;
	let all = windows();
	let apps = named(name, &all)?;
	let own: Vec<&Window> = all.iter().filter(|window| has(&apps, window)).collect();
	let found = match &request.window {
		Some(wanted) => {
			let title = wanted.to_lowercase();
			own.iter()
				.find(|window| window.number().to_string() == *wanted)
				.or_else(|| own.iter().find(|window| window.title.to_lowercase().contains(&title)))
				.ok_or_else(|| {
					let there: Vec<_> = own.iter().map(|window| window.fields()).collect();
					failure("no_window", format!("{name} has no window {wanted}"))
						.with(fields(json!({ "windows": there })))
				})?
		}
		None => own.iter().find(|window| window.on_screen).or(own.first()).unwrap(),
	};
	let app = app(found.pid);
	if let Some(why) = crate::system::kept_away(app.pid, &app.name) {
		return Err(failure("not_permitted", why));
	}
	// Windows calls it so once it took no message for five seconds.
	if unsafe { IsHungAppWindow(found.handle) }.as_bool() {
		let message = format!(
			"{} is not responding: Windows says that it hangs. Try again later.",
			app.name
		);
		return Err(failure("failed", message));
	}
	Ok(Target {
		window: (*found).clone(),
		app,
	})
}
