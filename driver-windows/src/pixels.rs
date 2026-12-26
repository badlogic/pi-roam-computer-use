//! Pictures of the screen in memory: scaled to what a viewer shows, and in the layout video encoders take.

use crate::changes::Rect;

/// A picture: 4 bytes per pixel, blue first, no padding, the top row first.
#[derive(Clone, Default)]
pub struct Pixels {
	pub width: usize,
	pub height: usize,
	pub bytes: Vec<u8>,
}

impl Pixels {
	pub fn new(width: usize, height: usize) -> Self {
		Pixels {
			width,
			height,
			bytes: vec![0; width * height * 4],
		}
	}

	pub fn whole(&self) -> Rect {
		Rect::new(0, 0, self.width as i32, self.height as i32)
	}

	/// The part `area` as a picture of its own.
	pub fn part(&self, area: &Rect) -> Pixels {
		let mut bytes = Vec::with_capacity((area.width() * area.height() * 4) as usize);
		for row in area.top..area.bottom {
			let from = (row as usize * self.width + area.left as usize) * 4;
			bytes.extend_from_slice(&self.bytes[from..from + area.width() as usize * 4]);
		}
		Pixels {
			width: area.width() as usize,
			height: area.height() as usize,
			bytes,
		}
	}

	/// Puts `other`'s `area` here, at the same place: pictures of one size.
	pub fn take(&mut self, other: &Pixels, area: &Rect) {
		for row in area.top..area.bottom {
			let from = (row as usize * self.width + area.left as usize) * 4;
			let to = from + area.width() as usize * 4;
			self.bytes[from..to].copy_from_slice(&other.bytes[from..to]);
		}
	}
}

/// Scales pictures of one size down to another, each new pixel the mean of what it covers.
pub struct Scaler {
	across: Vec<Span>,
	down: Vec<Span>,
}

/// The source pixels one new pixel covers: the first, and the weight of each of 65536.
struct Span {
	first: usize,
	weights: Vec<u32>,
}

impl Scaler {
	pub fn new(from: (usize, usize), to: (usize, usize)) -> Self {
		Scaler {
			across: spans(from.0, to.0),
			down: spans(from.1, to.1),
		}
	}

	/// The places of the scaled picture that `area` of the source reaches.
	pub fn reach(&self, area: &Rect) -> Rect {
		let find = |spans: &[Span], from: i32, to: i32| {
			let first = spans.partition_point(|span| span.first + span.weights.len() <= from as usize);
			let last = spans.partition_point(|span| span.first < to as usize);
			(first as i32, last as i32)
		};
		let (left, right) = find(&self.across, area.left, area.right);
		let (top, bottom) = find(&self.down, area.top, area.bottom);
		Rect::new(left, top, right, bottom)
	}

	/// Draws `area` of `to` new from `from`.
	pub fn scale(&self, from: &Pixels, to: &mut Pixels, area: &Rect) {
		if (from.width, from.height) == (to.width, to.height) {
			return to.take(from, area);
		}
		for y in area.top as usize..area.bottom as usize {
			let rows = &self.down[y];
			let line = &self.across[area.left as usize..area.right as usize];
			for (x, columns) in (area.left as usize..).zip(line) {
				let mut sums = [0u64; 3];
				for (row, &high) in rows.weights.iter().enumerate() {
					let start = ((rows.first + row) * from.width + columns.first) * 4;
					let source = &from.bytes[start..start + columns.weights.len() * 4];
					let mut line = [0u32; 3];
					for (pixel, &wide) in source.as_chunks::<4>().0.iter().zip(&columns.weights) {
						for channel in 0..3 {
							line[channel] += u32::from(pixel[channel]) * wide;
						}
					}
					for channel in 0..3 {
						sums[channel] += u64::from(line[channel]) * u64::from(high);
					}
				}
				let at = (y * to.width + x) * 4;
				for channel in 0..3 {
					to.bytes[at + channel] = ((sums[channel] + (1 << 31)) >> 32) as u8;
				}
			}
		}
	}
}

fn spans(from: usize, to: usize) -> Vec<Span> {
	let step = from as f64 / to as f64;
	(0..to)
		.map(|at| {
			let (start, end) = (at as f64 * step, (at + 1) as f64 * step);
			let first = start as usize;
			let last = (end.ceil() as usize).min(from);
			let covered = |pixel: usize| (end.min(pixel as f64 + 1.0) - start.max(pixel as f64)).max(0.0) / step;
			let mut weights: Vec<u32> = (first..last).map(|pixel| (covered(pixel) * 65536.0) as u32).collect();
			// What rounding left out: the weights make a whole.
			let missing = 65536 - weights.iter().sum::<u32>();
			let middle = weights.len() / 2;
			weights[middle] += missing;
			Span { first, weights }
		})
		.collect()
}

/// Draws `area` of `picture` into `frame`, a picture of the same size in NV12: brightness for each pixel, colour for
/// each four, in BT.709 with video's range.
pub fn to_nv12(picture: &Pixels, area: &Rect, frame: &mut [u8]) {
	let (width, height) = (picture.width, picture.height);
	let (bright, colour) = frame.split_at_mut(width * height);
	let (left, right) = (area.left as usize & !1, (area.right as usize + 1) & !1);
	let (top, bottom) = (area.top as usize & !1, (area.bottom as usize + 1) & !1);
	for y in top..bottom.min(height) {
		let source = &picture.bytes[(y * width + left) * 4..(y * width + right.min(width)) * 4];
		let target = &mut bright[y * width + left..y * width + right.min(width)];
		for (pixel, out) in source.as_chunks::<4>().0.iter().zip(target) {
			let [b, g, r] = [i32::from(pixel[0]), i32::from(pixel[1]), i32::from(pixel[2])];
			*out = ((11966 * r + 40254 * g + 4064 * b + (16 << 16) + (1 << 15)) >> 16) as u8;
		}
	}
	for y in (top..bottom.min(height & !1)).step_by(2) {
		let upper = &picture.bytes[y * width * 4..(y + 1) * width * 4];
		let lower = &picture.bytes[(y + 1) * width * 4..(y + 2) * width * 4];
		let target = &mut colour[y / 2 * width..(y / 2 + 1) * width];
		for x in (left..right.min(width & !1)).step_by(2) {
			let sum = |channel: usize| {
				[
					upper[x * 4 + channel],
					upper[x * 4 + 4 + channel],
					lower[x * 4 + channel],
					lower[x * 4 + 4 + channel],
				]
				.into_iter()
				.map(i32::from)
				.sum::<i32>()
			};
			let (b, g, r) = (sum(0), sum(1), sum(2));
			target[x] = ((-6596 * r - 22189 * g + 28784 * b + (128 << 18) + (1 << 17)) >> 18) as u8;
			target[x + 1] = ((28784 * r - 26145 * g - 2639 * b + (128 << 18) + (1 << 17)) >> 18) as u8;
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn plain(width: usize, height: usize, colour: [u8; 4]) -> Pixels {
		Pixels {
			width,
			height,
			bytes: colour.repeat(width * height),
		}
	}

	#[test]
	fn scaling_keeps_a_plain_colour_and_reaches_all_of_it() {
		let from = plain(1280, 800, [10, 200, 255, 0]);
		for eighths in [2, 3, 5, 7, 8] {
			let mut to = Pixels::new(1280 * eighths / 8, 800 * eighths / 8);
			let scaler = Scaler::new((1280, 800), (to.width, to.height));
			assert_eq!(scaler.reach(&from.whole()), to.whole());
			let whole = to.whole();
			scaler.scale(&from, &mut to, &whole);
			assert!(
				to.bytes
					.as_chunks::<4>()
					.0
					.iter()
					.all(|pixel| pixel[..3] == [10, 200, 255]),
				"{eighths} eighths"
			);
		}
	}

	#[test]
	fn a_changed_pixel_reaches_what_shows_it() {
		let scaler = Scaler::new((1280, 800), (480, 300));
		let place = scaler.reach(&Rect::new(640, 400, 641, 401));
		assert!(
			place.left <= 240 && place.right > 240 && place.width() <= 2,
			"{place:?}"
		);
	}

	#[test]
	fn colours_become_what_video_calls_them() {
		let sample = |colour| {
			let mut frame = vec![0; 2 * 2 * 3 / 2];
			let picture = plain(2, 2, colour);
			to_nv12(&picture, &picture.whole(), &mut frame);
			[frame[0], frame[4], frame[5]]
		};
		assert_eq!(sample([0, 0, 0, 0]), [16, 128, 128]);
		assert_eq!(sample([255, 255, 255, 0]), [235, 128, 128]);
		// Red, green and blue in BT.709.
		assert_eq!(sample([0, 0, 255, 0]), [63, 102, 240]);
		assert_eq!(sample([0, 255, 0, 0]), [173, 42, 26]);
		assert_eq!(sample([255, 0, 0, 0]), [32, 240, 118]);
	}
}
