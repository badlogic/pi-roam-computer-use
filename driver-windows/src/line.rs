//! The line to a viewer, as its answers show it: how long the way there and back takes, how much goes through, and so how
//! much may be under way. More than the line carries only waits somewhere on it, and everything after it with it. The same
//! numbers as the Mac's (`driver/line.swift`). And the most that all viewers together get. It knows nothing of Windows: `rustc --test src/line.rs`.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// A picture or still under way.
struct Item {
	left: Instant,
	bytes: usize,
}

/// What the line carries, in bits a second: where it starts, and between what it moves.
const START: f64 = 15_000_000.0;
const SPEEDS: std::ops::RangeInclusive<f64> = 750_000.0..=50_000_000.0;

/// The encoder's bit rate, between what.
const RATES: std::ops::RangeInclusive<f64> = 600_000.0..=20_000_000.0;

/// How long the shortest way counts: a line may get longer.
const MEMORY: Duration = Duration::from_secs(5);

/// How long something may wait at the line's slowest place, in seconds: for more the encoder makes less.
const WAITS: f64 = 0.04;

pub struct Line {
	carries: f64,
	videos: BTreeMap<u32, Item>,
	stills: BTreeMap<u32, Item>,
	/// When something was drawn last.
	drew: Option<Instant>,
	/// The shortest way there and back of late, in seconds: of this while and of the one before, and since when.
	fastest: (f64, f64, Instant),
}

impl Line {
	pub fn new(now: Instant) -> Self {
		Line {
			carries: START,
			videos: BTreeMap::new(),
			stills: BTreeMap::new(),
			drew: None,
			fastest: (1.0, 1.0, now),
		}
	}

	fn shortest(&self) -> f64 {
		self.fastest.0.min(self.fastest.1)
	}

	/// The bytes the line holds, and a little that waits.
	fn holds(&self) -> usize {
		(self.carries / 8.0 * (self.shortest().min(0.4) + WAITS)) as usize
	}

	/// The encoder's bit rate: a little less than the line carries, so that what waits gets through.
	pub fn rate(&self) -> u32 {
		(self.carries * 0.8).clamp(*RATES.start(), *RATES.end()) as u32
	}

	/// Whether another picture may go: as many as the line is long at 60 a second, as long as they are no more than it
	/// holds.
	pub fn takes_picture(&self) -> bool {
		let most = ((self.shortest().min(0.2) * 60.0) as usize + 2).clamp(3, 12);
		self.videos.len() < 2 || self.videos.len() < most && bytes(&self.videos) < self.holds()
	}

	/// Whether a still may go: they are for quiet moments, and what comes next must not wait behind them.
	pub fn takes_still(&self) -> bool {
		self.videos.is_empty() && bytes(&self.stills) < self.holds()
	}

	pub fn sends_video(&mut self, number: u32, bytes: usize, now: Instant) {
		self.videos.insert(number, Item { left: now, bytes });
	}

	pub fn sends_still(&mut self, number: u32, bytes: usize, now: Instant) {
		self.stills.insert(number, Item { left: now, bytes });
	}

	/// Everything up to `video` and `still` was drawn, heard at `now`. Answers whether the bit rate is another now.
	pub fn drew(&mut self, video: u32, still: u32, now: Instant) -> bool {
		let before = self.rate();
		let mut there = take_up_to(&mut self.videos, video);
		there.append(&mut take_up_to(&mut self.stills, still));
		let (Some(first), Some(last)) = (
			there.iter().map(|item| item.left).min(),
			there.iter().map(|item| item.left).max(),
		) else {
			return false;
		};
		let time = seconds(last, now);
		if now.saturating_duration_since(self.fastest.2) > MEMORY {
			self.fastest = (time, self.fastest.0, now);
		}
		self.fastest.0 = self.fastest.0.min(time);
		// It was on the line alone from when it got there, or from when what was before it was through.
		let there_at = first + Duration::from_secs_f64(self.shortest());
		let began = self.drew.map_or(there_at, |drew| drew.max(there_at));
		self.drew = Some(now);
		self.learn(there.iter().map(|item| item.bytes).sum(), seconds(began, now));
		self.rate() != before
	}

	/// What is under way will never be answered.
	pub fn forget(&mut self) {
		self.videos.clear();
		self.stills.clear();
	}

	/// `bytes` took `time` to go through: that is what the line carries, unless they were so few that the time is the
	/// viewer's own.
	fn learn(&mut self, bytes: usize, time: f64) {
		let speed = bytes as f64 * 8.0 / time;
		if bytes > 8_000 && (speed > self.carries || time > 0.025) {
			self.carries = ((self.carries + speed) / 2.0).clamp(*SPEEDS.start(), *SPEEDS.end());
		}
	}
}

/// What all views of this driver together may send, whatever their lines carry: a connection may end one that sends too much
/// for long, and with it everything else that goes over it. A picture that may not go now is not kept: the newest goes once
/// one may.
pub struct Budget {
	/// The bytes that may go now. The last picture may be larger: that is made up for before the next.
	left: f64,
	/// When it was looked at last.
	at: Option<Instant>,
}

/// The bytes a second, and the most that is saved up while nothing goes.
const PER_SECOND: f64 = (3 << 20) as f64;
const SAVED: f64 = (1 << 20) as f64;

impl Budget {
	pub const fn new() -> Self {
		Budget { left: SAVED, at: None }
	}

	fn look(&mut self, now: Instant) -> f64 {
		let since = self
			.at
			.map_or(0.0, |at| now.saturating_duration_since(at).as_secs_f64());
		self.at = Some(self.at.map_or(now, |at| at.max(now)));
		self.left = (self.left + since * PER_SECOND).min(SAVED);
		self.left
	}

	pub fn takes_picture(&mut self, now: Instant) -> bool {
		self.look(now) > 0.0
	}

	/// Stills leave half of it for what moves.
	pub fn takes_still(&mut self, now: Instant) -> bool {
		self.look(now) > SAVED / 2.0
	}

	pub fn sends(&mut self, bytes: usize, now: Instant) {
		self.look(now);
		self.left -= bytes as f64;
	}
}

/// The seconds from `from` to `to`, a millisecond at least.
fn seconds(from: Instant, to: Instant) -> f64 {
	to.saturating_duration_since(from).as_secs_f64().max(0.001)
}

fn bytes(items: &BTreeMap<u32, Item>) -> usize {
	items.values().map(|item| item.bytes).sum()
}

/// Takes the items up to `number`.
fn take_up_to(items: &mut BTreeMap<u32, Item>, number: u32) -> Vec<Item> {
	let later = items.split_off(&number.saturating_add(1));
	std::mem::replace(items, later).into_values().collect()
}

#[cfg(test)]
mod tests {
	use super::*;

	const MS: Duration = Duration::from_millis(1);

	/// A viewer whose answers take `way`, over a line that carries `speed` bits a second: what is sent until it is full.
	fn run(way: Duration, speed: f64, size: usize) -> (Line, usize) {
		let mut now = Instant::now();
		let mut line = Line::new(now);
		let (mut number, mut free, mut most) = (0, now, 0);
		let mut under_way: Vec<(u32, Instant)> = Vec::new();
		for _ in 0..4000 {
			now += MS * 4;
			while under_way.first().is_some_and(|(_, at)| *at <= now) {
				let (drawn, _) = under_way.remove(0);
				line.drew(drawn, 0, now);
			}
			if line.takes_picture() {
				number += 1;
				line.sends_video(number, size, now);
				free = free.max(now) + Duration::from_secs_f64(size as f64 * 8.0 / speed);
				under_way.push((number, free + way));
				most = most.max(under_way.len());
			}
		}
		(line, most)
	}

	#[test]
	fn a_long_fast_line_holds_more_pictures_than_a_short_one() {
		let (short, long) = (run(MS * 5, 40e6, 10_000).1, run(MS * 150, 40e6, 10_000).1);
		assert!(short <= 3, "{short}");
		assert!(long > 6 && long <= 12, "{long}");
	}

	#[test]
	fn the_bit_rate_follows_what_goes_through() {
		let (slow, _) = run(MS * 30, 3e6, 20_000);
		assert!(slow.rate() < 4_000_000, "{}", slow.rate());
		let (fast, _) = run(MS * 30, 45e6, 60_000);
		assert!(fast.rate() > 15_000_000, "{}", fast.rate());
		assert!(fast.rate() <= 20_000_000, "{}", fast.rate());
	}

	#[test]
	fn all_views_together_send_no_more_than_the_budget_however_they_are_looked_at() {
		let start = Instant::now();
		let mut budget = Budget::new();
		let (mut sent, picture) = (0, 400_000);
		// Two views that always have a large picture, over lines that would take all of them.
		for ms in 0..60_000 {
			let now = start + MS * ms;
			for _ in 0..2 {
				if budget.takes_picture(now) {
					budget.sends(picture, now);
					sent += picture;
				}
			}
			let most = SAVED + PER_SECOND * f64::from(ms) / 1000.0 + picture as f64;
			assert!(sent as f64 <= most, "{sent} after {ms} ms");
		}
		// And it is used.
		assert!(sent as f64 > PER_SECOND * 59.0, "{sent}");
	}

	#[test]
	fn a_rest_saves_up_little() {
		let start = Instant::now();
		let mut budget = Budget::new();
		assert!(budget.takes_picture(start));
		let later = start + Duration::from_secs(3600);
		budget.sends(SAVED as usize, later);
		assert!(!budget.takes_picture(later));
		assert!(budget.takes_picture(later + MS));
	}

	#[test]
	fn stills_leave_room_for_what_moves() {
		let now = Instant::now();
		let mut budget = Budget::new();
		while budget.takes_still(now) {
			budget.sends(100_000, now);
		}
		assert!(budget.takes_picture(now));
		assert!(!budget.takes_still(now + MS));
	}

	#[test]
	fn a_still_waits_for_the_video_and_for_room() {
		let now = Instant::now();
		let mut line = Line::new(now);
		line.sends_video(1, 1000, now);
		assert!(!line.takes_still());
		line.drew(1, 0, now + MS * 20);
		assert!(line.takes_still());
		let mut sent = 0;
		while line.takes_still() {
			sent += 1;
			line.sends_still(sent, 30_000, now + MS * 21);
		}
		assert!((2..12).contains(&sent), "{sent}");
		line.drew(1, sent, now + MS * 60);
		assert!(line.takes_still());
	}

	#[test]
	fn what_is_forgotten_waits_for_nobody() {
		let now = Instant::now();
		let mut line = Line::new(now);
		(1..=2).for_each(|number| line.sends_video(number, 1_000_000, now));
		assert!(!line.takes_picture());
		line.forget();
		assert!(line.takes_picture());
		assert!(!line.drew(2, 0, now + MS));
	}
}
