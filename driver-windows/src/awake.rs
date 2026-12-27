//! A display that sleeps: Windows gives no picture of one. Who opens the live view wakes it, as moving the mouse would, and
//! it stays awake while somebody watches. No setting of the computer is changed, and nothing an agent asks for comes here.

use std::marker::PhantomData;
use std::sync::Once;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Power::{
	DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, POWERBROADCAST_SETTING,
	PowerSettingRegisterNotification, SetThreadExecutionState,
};
use windows::Win32::System::SystemServices::GUID_CONSOLE_DISPLAY_STATE;
use windows::Win32::UI::WindowsAndMessaging::{DEVICE_NOTIFY_CALLBACK, PBT_POWERSETTINGCHANGE};

use crate::input;
use crate::system::desktop_shown;

/// What a viewer hears where nothing woke the display.
pub const ASLEEP: &str = "The display is asleep and could not be woken. Someone at this computer has to wake it.";

/// Whether the display sleeps, as Windows said last.
static STATE: AtomicU8 = AtomicU8::new(UNKNOWN);
const UNKNOWN: u8 = 0;
const SLEEPS: u8 = 1;
const WAKES: u8 = 2;

/// Whether the display sleeps, as far as Windows says. A dimmed one does not.
pub fn is_asleep() -> bool {
	static ONCE: Once = Once::new();
	ONCE.call_once(|| {
		let said = Box::leak(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
			Callback: Some(changed),
			Context: std::ptr::null_mut(),
		}));
		let mut registered = std::ptr::null_mut();
		let result = unsafe {
			PowerSettingRegisterNotification(
				&GUID_CONSOLE_DISPLAY_STATE,
				DEVICE_NOTIFY_CALLBACK,
				HANDLE((said as *mut DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS).cast()),
				&mut registered,
			)
		};
		if result.is_err() {
			eprintln!("computer-use: Windows does not say whether the display sleeps: {result:?}");
			return;
		}
		// It says how it is now by itself, a moment later.
		let deadline = Instant::now() + Duration::from_millis(500);
		while STATE.load(Ordering::Relaxed) == UNKNOWN && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(5));
		}
	});
	STATE.load(Ordering::Relaxed) == SLEEPS
}

/// Windows says that the display went to sleep, dims or wakes.
unsafe extern "system" fn changed(_: *const std::ffi::c_void, kind: u32, setting: *const std::ffi::c_void) -> u32 {
	if kind == PBT_POWERSETTINGCHANGE && !setting.is_null() {
		let setting = unsafe { &*setting.cast::<POWERBROADCAST_SETTING>() };
		if setting.PowerSetting == GUID_CONSOLE_DISPLAY_STATE {
			STATE.store(if setting.Data[0] == 0 { SLEEPS } else { WAKES }, Ordering::Relaxed);
		}
	}
	0
}

/// How long a display may take to wake each time it is asked to.
const WAIT: Duration = Duration::from_millis(1500);

/// How a display was found.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Found {
	Awake,
	Woken,
	/// It sleeps on, or a locked screen came first: nobody wakes one through here.
	Asleep,
}

/// Wakes the display if it sleeps, for somebody who wants to see it now and does as long as `wanted`: asks it `tries` times.
pub fn wake(tries: usize, wanted: impl Fn() -> bool) -> Found {
	let nudge = || {
		input::nudge();
	};
	wake_as(is_asleep, || desktop_shown() && wanted(), nudge, tries, WAIT)
}

fn wake_as(
	is_asleep: impl Fn() -> bool,
	may: impl Fn() -> bool,
	mut nudge: impl FnMut(),
	tries: usize,
	wait: Duration,
) -> Found {
	if !is_asleep() {
		return Found::Awake;
	}
	for _ in 0..tries {
		if !may() {
			return Found::Asleep;
		}
		nudge();
		let deadline = Instant::now() + wait;
		while Instant::now() < deadline && may() {
			if !is_asleep() {
				return Found::Woken;
			}
			std::thread::sleep(Duration::from_millis(10));
		}
	}
	Found::Asleep
}

/// Keeps the display awake until it is dropped, or its thread or this process ends: Windows counts it by thread.
pub struct Held(PhantomData<*const ()>);

impl Held {
	pub fn new() -> Self {
		unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED) };
		Held(PhantomData)
	}
}

impl Drop for Held {
	fn drop(&mut self) {
		unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
	}
}

#[cfg(test)]
mod tests {
	use std::cell::Cell;

	use super::*;

	/// A display that wakes at the nudge numbered `wakes`: how it was found, and how often it was nudged.
	fn found(sleeps: bool, wakes: usize, may: bool) -> (Found, usize) {
		let nudges = Cell::new(0);
		let found = wake_as(
			|| sleeps && nudges.get() < wakes,
			|| may,
			|| nudges.set(nudges.get() + 1),
			3,
			Duration::from_millis(1),
		);
		(found, nudges.get())
	}

	#[test]
	fn a_display_that_is_awake_is_left_alone() {
		assert_eq!(found(false, 1, true), (Found::Awake, 0));
	}

	#[test]
	fn a_sleeping_display_is_asked_until_it_wakes_but_not_for_ever() {
		assert_eq!(found(true, 1, true), (Found::Woken, 1));
		assert_eq!(found(true, 3, true), (Found::Woken, 3));
		assert_eq!(found(true, usize::MAX, true), (Found::Asleep, 3));
	}

	#[test]
	fn nobody_wakes_a_locked_screen() {
		assert_eq!(found(true, 1, false), (Found::Asleep, 0));
	}
}
