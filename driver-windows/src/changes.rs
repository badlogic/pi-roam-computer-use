//! Which parts of the screen are new. Windows names rectangles that were drawn, often much larger than what differs, so
//! the pixels in them are compared; and each place is remembered until it was sent sharp.

use std::time::{Duration, Instant};

/// A rectangle of pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
	pub left: i32,
	pub top: i32,
	pub right: i32,
	pub bottom: i32,
}

impl Rect {
	pub fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
		Rect {
			left,
			top,
			right,
			bottom,
		}
	}

	pub fn width(&self) -> i32 {
		self.right - self.left
	}

	pub fn height(&self) -> i32 {
		self.bottom - self.top
	}

	pub fn is_empty(&self) -> bool {
		self.width() <= 0 || self.height() <= 0
	}

	pub fn within(&self, other: &Rect) -> Rect {
		Rect::new(
			self.left.max(other.left),
			self.top.max(other.top),
			self.right.min(other.right),
			self.bottom.min(other.bottom),
		)
	}

	fn with(&self, other: &Rect) -> Rect {
		Rect::new(
			self.left.min(other.left),
			self.top.min(other.top),
			self.right.max(other.right),
			self.bottom.max(other.bottom),
		)
	}

	fn area(&self) -> i64 {
		if self.is_empty() {
			0
		} else {
			i64::from(self.width()) * i64::from(self.height())
		}
	}

	/// What is left of it without `other`: at most four rectangles.
	fn without(&self, other: &Rect) -> Vec<Rect> {
		let cut = self.within(other);
		if cut.is_empty() {
			return vec![*self];
		}
		let parts = [
			Rect {
				bottom: cut.top,
				..*self
			},
			Rect {
				top: cut.bottom,
				..*self
			},
			Rect {
				right: cut.left,
				..cut_rows(self, &cut)
			},
			Rect {
				left: cut.right,
				..cut_rows(self, &cut)
			},
		];
		parts.into_iter().filter(|part| !part.is_empty()).collect()
	}
}

/// The part of `whole` beside `cut`.
fn cut_rows(whole: &Rect, cut: &Rect) -> Rect {
	Rect {
		top: cut.top,
		bottom: cut.bottom,
		..*whole
	}
}

/// The most rectangles a picture names.
const MOST: usize = 8;

/// The squares pixels are compared in.
const SQUARE: i32 = 32;

/// The parts of `rectangles` where `new` differs from `old`: pictures of 4 bytes per pixel and `stride` bytes per row.
pub fn differing(new: &[u8], old: &[u8], stride: usize, rectangles: &[Rect]) -> Vec<Rect> {
	let mut found = Vec::new();
	for area in rectangles {
		for top in (area.top..area.bottom).step_by(SQUARE as usize) {
			let bottom = (top + SQUARE).min(area.bottom);
			let mut run: Option<Rect> = None;
			for left in (area.left..area.right).step_by(SQUARE as usize) {
				let square = Rect::new(left, top, (left + SQUARE).min(area.right), bottom);
				if differs(new, old, stride, &square) {
					run = Some(run.map_or(square, |run| run.with(&square)));
				} else if let Some(done) = run.take() {
					found.push(done);
				}
			}
			found.extend(run);
		}
	}
	joined(stacked(found))
}

fn differs(new: &[u8], old: &[u8], stride: usize, square: &Rect) -> bool {
	(square.top..square.bottom).any(|row| {
		let from = row as usize * stride + square.left as usize * 4;
		let to = from + square.width() as usize * 4;
		new[from..to] != old[from..to]
	})
}

/// Runs of squares of the same width right below each other as one rectangle.
fn stacked(runs: Vec<Rect>) -> Vec<Rect> {
	let mut stacks: Vec<Rect> = Vec::new();
	for run in runs {
		let above = |stack: &&mut Rect| stack.left == run.left && stack.right == run.right && stack.bottom == run.top;
		match stacks.iter_mut().rev().find(above) {
			Some(stack) => stack.bottom = run.bottom,
			None => stacks.push(run),
		}
	}
	stacks
}

/// `rectangles` as a few that hold them all: two become one where that adds little, and until there are few enough.
pub fn joined(mut left: Vec<Rect>) -> Vec<Rect> {
	// Many at once: neighbours first, or weighing each against each would take longer than the picture.
	while left.len() > 48 {
		left = left
			.chunks(2)
			.map(|pair| pair.iter().skip(1).fold(pair[0], |all, one| all.with(one)))
			.collect();
	}
	while left.len() > 1 {
		let mut best = (i64::MAX, 0, 0);
		for a in 0..left.len() - 1 {
			for b in a + 1..left.len() {
				let both = left[a].with(&left[b]).area() + left[a].within(&left[b]).area();
				let extra = both - left[a].area() - left[b].area();
				if extra < best.0 {
					best = (extra, a, b);
				}
			}
		}
		if best.0 > 4096 && left.len() <= MOST {
			break;
		}
		let other = left.remove(best.2);
		left[best.1] = left[best.1].with(&other);
	}
	left
}

/// The places last sent as video, each with when it last changed.
#[derive(Default)]
pub struct SoftPlaces(Vec<(Rect, Instant)>);

impl SoftPlaces {
	/// Notes that `rectangles` changed now.
	pub fn add(&mut self, rectangles: &[Rect], now: Instant) {
		for new in rectangles {
			self.0 = self
				.0
				.iter()
				.flat_map(|(old, at)| old.without(new).into_iter().map(|part| (part, *at)))
				.collect();
			self.0.push((*new, now));
		}
		// Too scattered to keep apart: they wait for the last of them.
		if self.0.len() > 64 {
			let latest = self.0.iter().map(|(_, at)| *at).max().unwrap_or(now);
			self.0 = joined(self.0.iter().map(|(place, _)| *place).collect())
				.into_iter()
				.map(|place| (place, latest))
				.collect();
		}
	}

	/// Takes a place that has been quiet for `time`, no more than `most` pixels of it; the rest stays, as quiet as it was.
	pub fn quiet(&mut self, time: Duration, most: i32, now: Instant) -> Option<Rect> {
		let at = self
			.0
			.iter()
			.position(|(_, at)| now.saturating_duration_since(*at) >= time)?;
		let (whole, since) = self.0.remove(at);
		// Rows as wide as it is, or a piece of one where it is wide.
		let rows = (most / whole.width() / SQUARE * SQUARE).max(SQUARE).min(whole.height());
		let columns = (most / rows / SQUARE * SQUARE).max(SQUARE);
		let (right, bottom) = (whole.left + columns, whole.top + rows);
		let piece = Rect::new(whole.left, whole.top, whole.right.min(right), whole.bottom.min(bottom));
		let rest = whole.without(&piece).into_iter().map(|part| (part, since));
		self.0.splice(at..at, rest);
		Some(piece)
	}

	/// How long until a place has been quiet for `time`; none where nothing waits.
	pub fn next_quiet(&self, time: Duration, now: Instant) -> Option<Duration> {
		let since = self.0.iter().map(|(_, at)| *at).min()?;
		Some(time.saturating_sub(now.saturating_duration_since(since)))
	}

	pub fn clear(&mut self) {
		self.0.clear();
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A picture of `width` by `height` with the pixels in `marked` set.
	fn picture(width: i32, height: i32, marked: &[(i32, i32)]) -> Vec<u8> {
		let mut pixels = vec![0; (width * height * 4) as usize];
		for (x, y) in marked {
			pixels[((y * width + x) * 4) as usize] = 1;
		}
		pixels
	}

	#[test]
	fn only_the_squares_that_differ_are_new() {
		let (old, new) = (
			picture(256, 256, &[]),
			picture(256, 256, &[(40, 40), (41, 70), (250, 250)]),
		);
		let found = differing(&new, &old, 256 * 4, &[Rect::new(0, 0, 256, 256)]);
		assert_eq!(found, [Rect::new(32, 32, 64, 96), Rect::new(224, 224, 256, 256)]);
		assert_eq!(differing(&old, &old, 256 * 4, &[Rect::new(0, 0, 256, 256)]), []);
	}

	#[test]
	fn a_picture_names_few_rectangles_that_hold_all() {
		let scattered: Vec<Rect> = (0..100)
			.map(|at| Rect::new(at * 200, at * 100, at * 200 + 10, at * 100 + 10))
			.collect();
		let few = joined(scattered.clone());
		assert!(few.len() <= MOST);
		assert!(
			scattered
				.iter()
				.all(|one| few.iter().any(|all| one.within(all) == *one))
		);
	}

	#[test]
	fn a_place_is_sharpened_once_it_was_quiet_and_only_where_it_was() {
		let mut soft = SoftPlaces::default();
		let start = Instant::now();
		let later = start + Duration::from_millis(200);
		soft.add(&[Rect::new(0, 0, 100, 100)], start);
		soft.add(&[Rect::new(0, 0, 100, 50)], later);
		let quiet = Duration::from_millis(250);
		let most = 1_000_000;
		let first = start + Duration::from_millis(260);
		assert_eq!(soft.quiet(quiet, most, first), Some(Rect::new(0, 50, 100, 100)));
		assert_eq!(soft.quiet(quiet, most, first), None);
		assert_eq!(soft.next_quiet(quiet, first), Some(Duration::from_millis(190)));
		let second = start + Duration::from_millis(460);
		assert_eq!(soft.quiet(quiet, most, second), Some(Rect::new(0, 0, 100, 50)));
		assert_eq!(soft.next_quiet(quiet, second), None);
	}

	#[test]
	fn a_large_place_is_sharpened_in_small_pieces_that_hold_all_of_it() {
		let (mut soft, now) = (SoftPlaces::default(), Instant::now());
		soft.add(&[Rect::new(0, 0, 1280, 800), Rect::new(2000, 0, 7000, 30)], now);
		let mut pieces = Vec::new();
		while let Some(piece) = soft.quiet(Duration::ZERO, 96_000, now) {
			assert!(piece.area() <= 96_000, "{piece:?}");
			assert!(pieces.iter().all(|other: &Rect| other.within(&piece).is_empty()));
			pieces.push(piece);
		}
		assert_eq!(pieces.iter().map(Rect::area).sum::<i64>(), 1280 * 800 + 5000 * 30);
	}
}
