//! Where the text cursor is on the screen: a viewer with a keyboard over half of its page keeps that place in sight. Only
//! the place is told, only to who controls the screen, and only where the app says it. On a thread of its own: an app may
//! take its time to answer.

use std::sync::Arc;
use std::time::Duration;

use windows::Win32::Foundation::POINT;
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{GUITHREADINFO, GetForegroundWindow, GetGUIThreadInfo};
use windows::core::{Interface, Result};

use crate::elements::doubles;
use crate::person::is_administrator_in_front;
use crate::pointer::place_in;
use crate::queue::{Area, Grip};
use crate::system::desktop_shown;

/// How often it is looked for, and how long an app may take to answer one question, in milliseconds.
const LOOK: Duration = Duration::from_millis(300);
const ANSWER_MS: u32 = 1000;

/// The largest field whose middle stands for the cursor in it, in points: in a larger one that says nothing.
const SMALL_FIELD: i32 = 60;

/// Looks for the cursor while the viewer of `grip` controls `area`, until the stream is over; calls `say` with each new
/// place.
pub fn watch(grip: Arc<Grip>, area: Area, say: impl Fn([u16; 2]) + Send + 'static) {
	std::thread::spawn(move || {
		let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
		let Ok(automation) = start() else { return };
		let mut last = None;
		while !grip.is_over() {
			std::thread::sleep(LOOK);
			if !grip.has_hands() {
				last = None;
				continue;
			}
			if !desktop_shown() || is_administrator_in_front() {
				continue;
			}
			let Some(found) = find(&automation) else { continue };
			let near = |(x, y): (i32, i32)| (x - found.0).abs() + (y - found.1).abs() < 3;
			let Some(place) = place_in(&area, found.0, found.1) else {
				continue;
			};
			// The control may have gone while the app answered.
			if !last.is_some_and(near) && grip.has_hands() {
				last = Some(found);
				say(place);
			}
		}
	});
}

fn start() -> Result<IUIAutomation> {
	unsafe {
		let automation: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL)?;
		if let Ok(second) = automation.cast::<IUIAutomation2>() {
			let _ = second.SetTransactionTimeout(ANSWER_MS);
			let _ = second.SetConnectionTimeout(ANSWER_MS);
		}
		Ok(automation)
	}
}

/// The cursor's place in what gets the keys, in pixels of the desktop.
fn find(automation: &IUIAutomation) -> Option<(i32, i32)> {
	classic().or_else(|| unsafe {
		let field = automation.GetFocusedElement().ok()?;
		said(&field).or_else(|| in_small_field(&field))
	})
}

/// A classic app's cursor: Windows draws it itself.
fn classic() -> Option<(i32, i32)> {
	let mut about = GUITHREADINFO {
		cbSize: size_of::<GUITHREADINFO>() as u32,
		..Default::default()
	};
	unsafe {
		GetGUIThreadInfo(0, &mut about).ok()?;
		let caret = about.rcCaret;
		if about.hwndCaret.is_invalid() || caret.bottom <= caret.top {
			return None;
		}
		let mut at = POINT {
			x: caret.left,
			y: (caret.top + caret.bottom) / 2,
		};
		ClientToScreen(about.hwndCaret, &mut at)
			.as_bool()
			.then_some((at.x, at.y))
	}
}

/// The place an app says of the cursor, or of the start of what is selected.
unsafe fn said(field: &IUIAutomationElement) -> Option<(i32, i32)> {
	unsafe {
		let caret = || -> Result<IUIAutomationTextRange> {
			let text: IUIAutomationTextPattern2 = field.GetCurrentPatternAs(UIA_TextPattern2Id)?;
			text.GetCaretRange(&mut Default::default())
		};
		let selection = || -> Result<IUIAutomationTextRange> {
			let text: IUIAutomationTextPattern = field.GetCurrentPatternAs(UIA_TextPatternId)?;
			text.GetSelection()?.GetElement(0)
		};
		let range = caret().or_else(|_| selection()).ok()?;
		let place = |range: &IUIAutomationTextRange| {
			let sides = doubles(range.GetBoundingRectangles().ok()?);
			let [left, top, _, height] = *sides.first_chunk::<4>()?;
			(height > 0.0).then_some((left as i32, (top + height / 2.0) as i32))
		};
		// A cursor alone has no width, so no place: the character at it has one.
		place(&range).or_else(|| {
			range.ExpandToEnclosingUnit(TextUnit_Character).ok()?;
			place(&range)
		})
	}
}

/// The middle of a small field.
unsafe fn in_small_field(field: &IUIAutomationElement) -> Option<(i32, i32)> {
	unsafe {
		let kind = field.CurrentControlType().ok()?;
		let frame = field.CurrentBoundingRectangle().ok()?;
		let height = frame.bottom - frame.top;
		let scale = GetDpiForWindow(GetForegroundWindow()).max(96) as i32;
		let small = height > 0 && height * 96 < SMALL_FIELD * scale;
		let takes_text = [
			UIA_EditControlTypeId,
			UIA_ComboBoxControlTypeId,
			UIA_DocumentControlTypeId,
		]
		.contains(&kind);
		(small && takes_text).then_some(((frame.left + frame.right) / 2, (frame.top + frame.bottom) / 2))
	}
}
