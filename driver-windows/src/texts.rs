//! What a reader of a window is told of its texts beyond the beginning of each: of a long one the part in view, and what is
//! selected. Asked only of the elements that are answered, a few questions each.

use std::time::{Duration, Instant};

use serde_json::json;
use windows::Win32::UI::Accessibility::*;

use crate::apps::{Frame, Target};
use crate::elements::{
	Element, MOST_OF_LABEL, MOST_OF_TEXT, MOST_OF_VALUE, Reader, TEXT_ROLES, beginning, is_chromium,
};
use crate::turn;
use crate::wire::{Fields, fields};

/// The most characters of a part in view, and of a selection. A terminal of 120 by 30 has room.
const MOST_SHOWN: usize = 2_000;

/// How much of a text is asked for: no window shows as much, and a terminal's whole may be far longer.
const MOST_IN_VIEW: i32 = 20_000;
const MOST_COUNTED: i32 = 200_000;
const MOST_RANGES: i32 = 400;

/// How long all of it may take in one answer: what is left then is said to be unknown.
const MOST_TIME: Duration = Duration::from_millis(500);

/// The longest text of Chromium's asked for its part in view: it takes the square of the length for it, a third of a second
/// for 9,000 characters, and its window stands still meanwhile.
const MOST_IN_CHROMIUM: usize = 4_000;

/// How long a value is that was cut without a word: Windows cuts a classic field's, Chromium a text area's, and the driver
/// one it reads itself.
const CUT: [usize; 3] = [4_096, 10_000, MOST_OF_TEXT as usize];

impl Reader {
	/// The fields of `items`, with what their long texts show and what is selected in them.
	pub fn text_fields(&mut self, items: &[&Element], target: &Target) -> Vec<Fields> {
		let deadline = Instant::now() + MOST_TIME;
		let selected = selections(items, target, deadline);
		let mut rows = Vec::new();
		for (item, selected) in items.iter().zip(selected) {
			let mut fields = self.fields(item, target.app.pid);
			if !item.is("password") {
				fields.append(&mut shown(item, target, deadline));
			}
			if let Some(selected) = selected {
				fields.insert("selected".into(), json!(beginning(&selected, MOST_SHOWN)));
				let length = selected.chars().count();
				if length > MOST_SHOWN {
					fields.insert("selectedLength".into(), json!(length));
				}
			}
			rows.push(fields);
		}
		rows
	}
}

/// What is selected in each of `items`. A page says again what is selected in a field of it.
fn selections(items: &[&Element], target: &Target, deadline: Instant) -> Vec<Option<String>> {
	// Chromium says what is selected in a page of every field in it.
	let by_role = !is_chromium(target.window.handle);
	let takes_part = |item: &Element| {
		item.has_text
			&& !item.is("password")
			&& (by_role && TEXT_ROLES.contains(&item.role) || item.is("focused") || is_document(item))
	};
	let mut found: Vec<Option<String>> = items
		.iter()
		.map(|item| {
			let asks = takes_part(item) && Instant::now() < deadline && !turn::is_over();
			asks.then(|| selection(&item.element)).flatten()
		})
		.collect();
	for at in 0..items.len() {
		let again = |(other, text): (usize, &Option<String>)| {
			other != at && text.is_some() && *text == found[at] && !is_document(items[other])
		};
		if is_document(items[at]) && found.iter().enumerate().any(again) {
			found[at] = None;
		}
	}
	found
}

/// Whether an element is a whole page, a document or the inside of a terminal.
fn is_document(item: &Element) -> bool {
	item.has_text && (item.role == "WebArea" || item.is_terminal)
}

fn selection(element: &IUIAutomationElement) -> Option<String> {
	let ranges = unsafe { pattern(element)?.GetSelection() }.ok()?;
	let text = tidy(&words(&ranges, MOST_COUNTED)?);
	(!text.trim().is_empty()).then_some(text)
}

/// Where the whole of a text longer than answers give of it is found.
#[derive(PartialEq)]
enum Long {
	Value,
	/// A line of text is a label here.
	Label,
	/// A terminal, or a document of an app that gives no value: nothing else is said of its text.
	Nowhere,
}

/// Which text of `item` is a long one.
fn long(item: &Element, target: &Target) -> Option<Long> {
	if item.value.chars().count() > MOST_OF_VALUE {
		Some(Long::Value)
	} else if item.role == "StaticText" && item.label.chars().count() > MOST_OF_LABEL {
		Some(Long::Label)
	} else {
		// A page's texts are elements of their own.
		let is_silent = item.value.is_empty() && is_document(item) && !is_chromium(target.window.handle);
		is_silent.then_some(Long::Nowhere)
	}
}

/// The fields that say what shows of `item`'s text, where that is longer than what answers give of it.
fn shown(item: &Element, target: &Target, deadline: Instant) -> Fields {
	let mut fields = Fields::new();
	let shows = item.frame.inside(&target.window.whole());
	let Some(long) = long(item, target).filter(|_| !shows.is_empty()) else {
		return fields;
	};
	let asks = item.has_text && Instant::now() < deadline && !turn::is_over();
	if long == Long::Label {
		fields.insert("labelLength".into(), json!(item.label.chars().count()));
		if is_whole(&shows, &item.frame) {
			fields.append(&mut part(&item.label, None, false));
			return fields;
		}
	}
	let is_cut = long == Long::Value && CUT.contains(&item.value.encode_utf16().count());
	if asks
		&& (is_cut || long == Long::Nowhere)
		&& let Some(length) = length(&item.element)
	{
		fields.insert("valueLength".into(), json!(length));
	}
	let is_quick = !is_chromium(target.window.handle) || item.value.len().max(item.label.len()) <= MOST_IN_CHROMIUM;
	if let Some((text, first)) = (asks && is_quick).then(|| in_view(&item.element)).flatten() {
		let from = (long == Long::Value).then(|| start(&item.element, &first)).flatten();
		fields.append(&mut part(&text, from, item.is_terminal));
	} else if item.is_terminal && long == Long::Value {
		fields.insert("end".into(), json!(end(&tidy(&item.value))));
	} else {
		fields.insert("inViewUnknown".into(), json!(true));
	}
	fields
}

/// The fields of the part in view: no more of it than an answer gives, its beginning or, of a terminal, its end.
fn part(text: &str, from: Option<usize>, is_terminal: bool) -> Fields {
	let text = tidy(text);
	let length = text.chars().count();
	let is_cut = length > MOST_SHOWN;
	let to_end = is_cut && is_terminal;
	let shown = if to_end {
		end(&text)
	} else {
		beginning(&text, MOST_SHOWN)
	};
	let mut fields = fields(json!({ "inView": shown }));
	if is_cut {
		fields.insert("inViewLength".into(), json!(length));
	}
	if let Some(from) = from.filter(|_| !to_end) {
		fields.insert("inViewFrom".into(), json!(from));
	}
	fields
}

fn is_whole(part: &Frame, whole: &Frame) -> bool {
	part.width >= whole.width - 1.0 && part.height >= whole.height - 1.0
}

/// The last characters of `text`, as many as an answer gives.
fn end(text: &str) -> &str {
	let more = text.chars().count().saturating_sub(MOST_SHOWN);
	text.char_indices().nth(more).map_or("", |(at, _)| &text[at..])
}

/// `text` with its lines ended one way, and without the blanks a terminal fills them up with.
fn tidy(text: &str) -> String {
	let text = text.replace("\r\n", "\n").replace('\r', "\n");
	let lines: Vec<&str> = text.split('\n').map(|line| line.trim_end()).collect();
	lines.join("\n").trim_end().to_owned()
}

fn pattern(element: &IUIAutomationElement) -> Option<IUIAutomationTextPattern> {
	unsafe { element.GetCurrentPatternAs(UIA_TextPatternId) }.ok()
}

/// The text in view and the range it begins with, as the app says it; none where it does not. Never ask Chromium for the lines and
/// places of a long text area instead: the whole browser stands still for seconds.
fn in_view(element: &IUIAutomationElement) -> Option<(String, IUIAutomationTextRange)> {
	unsafe {
		let ranges = pattern(element)?.GetVisibleRanges().ok()?;
		let text = words(&ranges, MOST_IN_VIEW).filter(|text| !text.is_empty())?;
		Some((text, ranges.GetElement(0).ok()?))
	}
}

/// What `ranges` hold together: some apps give one for each line, without its end.
fn words(ranges: &IUIAutomationTextRangeArray, most: i32) -> Option<String> {
	let mut all = String::new();
	unsafe {
		for at in 0..ranges.Length().ok()?.min(MOST_RANGES) {
			let text = ranges.GetElement(at).ok()?.GetText(most).ok()?;
			if at > 0 && !all.ends_with(['\n', '\r']) {
				all.push('\n');
			}
			all += &String::from_utf16_lossy(&text);
			if all.len() > most as usize {
				break;
			}
		}
	}
	Some(all)
}

/// How many characters come before `first`; none where they are too many to count.
fn start(element: &IUIAutomationElement, first: &IUIAutomationTextRange) -> Option<usize> {
	unsafe {
		let before = pattern(element)?.DocumentRange().ok()?;
		before
			.MoveEndpointByRange(TextPatternRangeEndpoint_End, first, TextPatternRangeEndpoint_Start)
			.ok()?;
		counted(&before)
	}
}

/// How long the whole text is; none where that is too long to count.
fn length(element: &IUIAutomationElement) -> Option<usize> {
	counted(&unsafe { pattern(element)?.DocumentRange() }.ok()?)
}

fn counted(range: &IUIAutomationTextRange) -> Option<usize> {
	let text = unsafe { range.GetText(MOST_COUNTED) }.ok()?;
	(text.len() < MOST_COUNTED as usize).then(|| String::from_utf16_lossy(&text).chars().count())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_terminals_lines_lose_their_blanks_and_its_empty_rest() {
		assert_eq!(tidy("one   \r\n  two \rthree\n   \n\n"), "one\n  two\nthree");
	}

	#[test]
	fn an_end_is_as_long_as_an_answer_takes() {
		assert_eq!(end("short"), "short");
		let long = format!("first{}", "ü".repeat(MOST_SHOWN));
		assert_eq!(end(&long), "ü".repeat(MOST_SHOWN));
	}
}
