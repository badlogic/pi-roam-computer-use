//! Where the pointer is and what it looks like: a viewer's page draws it where a finger or another person points.

use std::sync::LazyLock;

use windows::Win32::UI::WindowsAndMessaging::{
	CURSORINFO, GetCursorInfo, IDC_HAND, IDC_IBEAM, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE, IDC_SIZEWE, LoadCursorW,
};

use crate::queue::Area;

/// Windows' own pointers that mean something, by handle: every app that shows one shows the same.
static SHAPES: LazyLock<Vec<(isize, &'static str)>> = LazyLock::new(|| {
	let known = [
		(IDC_IBEAM, "text"),
		(IDC_HAND, "hand"),
		(IDC_SIZEWE, "ew"),
		(IDC_SIZENS, "ns"),
		(IDC_SIZENWSE, "nwse"),
		(IDC_SIZENESW, "nesw"),
	];
	let handle = |id| unsafe { LoadCursorW(None, id) }.ok().map(|cursor| cursor.0 as isize);
	known
		.into_iter()
		.filter_map(|(id, name)| Some((handle(id)?, name)))
		.collect()
});

/// The pointer's place in `area`, as places in input are told, and its shape; none while it is elsewhere.
pub fn look(area: &Area) -> Option<([u16; 2], &'static str)> {
	let mut about = CURSORINFO {
		cbSize: size_of::<CURSORINFO>() as u32,
		..Default::default()
	};
	unsafe { GetCursorInfo(&mut about) }.ok()?;
	// Hidden while someone types: it looks as before once it is back.
	if about.hCursor.is_invalid() {
		return None;
	}
	let at = place_in(area, about.ptScreenPos.x, about.ptScreenPos.y)?;
	let shape = SHAPES.iter().find(|(handle, _)| *handle == about.hCursor.0 as isize);
	Some((at, shape.map_or("arrow", |(_, name)| name)))
}

/// A pixel of the desktop as a place in `area`, 0 to 65535 each way; none outside.
pub fn place_in([left, top, right, bottom]: &Area, x: i32, y: i32) -> Option<[u16; 2]> {
	let along = |at: i32, from: i32, to: i32| {
		(from..to)
			.contains(&at)
			.then(|| (f64::from(at - from) / f64::from((to - from - 1).max(1)) * 65535.0).round() as u16)
	};
	Some([along(x, *left, *right)?, along(y, *top, *bottom)?])
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_place_is_told_as_input_names_it() {
		let area = [100, 0, 1380, 800];
		assert_eq!(place_in(&area, 100, 0), Some([0, 0]));
		assert_eq!(place_in(&area, 1379, 799), Some([65535, 65535]));
		assert_eq!(place_in(&area, 1380, 0), None);
	}
}
