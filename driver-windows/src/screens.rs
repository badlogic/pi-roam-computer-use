//! One capture per display, shared by everyone who watches it: Windows gives a process each display only once. The
//! capture has a thread of its own, runs while someone watches, and has ended before the last one's end returns.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Graphics::Dxgi::DXGI_ERROR_NOT_CURRENTLY_AVAILABLE;
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};

use crate::capture::{Capture, Missing, displays};
use crate::changes::{Rect, differing, joined};
use crate::pixels::Pixels;
use crate::system::desktop_shown;
use crate::wire::{Failure, failure};

/// The captures running, by display.
static RUNNING: Mutex<BTreeMap<u32, Running>> = Mutex::new(BTreeMap::new());

/// A capture and how many watch it.
struct Running {
	shared: Arc<Shared>,
	watchers: usize,
	thread: JoinHandle<()>,
}

/// What the capture's thread and the watchers share.
#[derive(Default)]
struct Shared {
	state: Mutex<State>,
	changed: Condvar,
}

#[derive(Default)]
struct State {
	picture: Pixels,
	/// The newest pictures' numbers and where each was new.
	news: VecDeque<(u64, Vec<Rect>)>,
	number: u64,
	/// Rises when the picture starts over: another size, or the screen back from Windows' own desktop.
	round: u64,
	/// The screen shows a desktop of Windows' own.
	locked: bool,
	/// Why the capture ended, once it did.
	over: Option<String>,
	stop: bool,
}

/// The most pictures remembered: a watcher further behind looks at the whole picture.
const REMEMBERED: usize = 32;

/// How long the capture waits for a picture before it looks whether it is still wanted, in milliseconds.
const PATIENCE: u32 = 50;

/// How often it looks whether the screen was locked: Windows tells by itself in most cases.
const LOOK: Duration = Duration::from_millis(500);

/// What a watcher finds.
pub enum News {
	Nothing,
	/// The picture is new in these places; its own copy has them already.
	New(Vec<Rect>),
	/// The picture starts over, whole, in its own copy: at another size, or after a lock.
	Anew,
	Locked,
	/// The display is gone, or Windows gives no more pictures of it.
	Over(String),
}

/// A watcher's share in a display's capture, and its own copy of the picture.
pub struct Screen {
	pub display: u32,
	shared: Arc<Shared>,
	pub picture: Pixels,
	number: u64,
	round: u64,
}

impl Screen {
	/// Watches display `id`; starts its capture where none runs.
	pub fn watch(id: u32) -> Result<Self, Failure> {
		let mut running = RUNNING.lock().unwrap();
		// One that ended by itself is started again.
		if running.get(&id).is_some_and(|one| one.thread.is_finished())
			&& let Some(ended) = running.remove(&id)
		{
			let _ = ended.thread.join();
		}
		if let Some(one) = running.get_mut(&id) {
			one.watchers += 1;
			return Ok(Screen::of(id, one.shared.clone()));
		}
		let shared = Arc::new(Shared::default());
		let (started, start) = mpsc::channel();
		let own = shared.clone();
		let thread = std::thread::spawn(move || run(id, &own, &started));
		start
			.recv()
			.unwrap_or_else(|_| Err(failure("failed", "the capture ended as it started")))?;
		let screen = Screen::of(id, shared.clone());
		let watchers = 1;
		running.insert(
			id,
			Running {
				shared,
				watchers,
				thread,
			},
		);
		Ok(screen)
	}

	fn of(display: u32, shared: Arc<Shared>) -> Self {
		let (picture, round) = {
			let state = shared.state.lock().unwrap();
			(Pixels::new(state.picture.width, state.picture.height), state.round)
		};
		Screen {
			display,
			shared,
			picture,
			number: 0,
			round,
		}
	}

	/// Waits up to `patience` for something new, and takes it over.
	pub fn look(&mut self, patience: Duration) -> News {
		let shared = self.shared.clone();
		let state = shared.state.lock().unwrap();
		// Before its first picture there is nothing to show yet.
		let same = |state: &mut State| {
			let known = state.number == self.number && state.round == self.round;
			(state.number == 0 || known) && !state.locked && state.over.is_none()
		};
		let (state, _) = shared.changed.wait_timeout_while(state, patience, same).unwrap();
		if let Some(why) = &state.over {
			return News::Over(why.clone());
		}
		if state.locked {
			return News::Locked;
		}
		if state.number == 0 || state.number == self.number && state.round == self.round {
			return News::Nothing;
		}
		if state.round != self.round {
			self.picture = state.picture.clone();
			(self.round, self.number) = (state.round, state.number);
			return News::Anew;
		}
		let known = self.number > 0 && state.news.front().is_some_and(|(first, _)| *first <= self.number + 1);
		let named = if known {
			let missed = state.news.iter().filter(|(number, _)| *number > self.number);
			joined(missed.flat_map(|(_, places)| places).copied().collect())
		} else {
			vec![state.picture.whole()]
		};
		self.number = state.number;
		let stride = self.picture.width * 4;
		let new = differing(&state.picture.bytes, &self.picture.bytes, stride, &named);
		for place in &new {
			self.picture.take(&state.picture, place);
		}
		News::New(new)
	}
}

impl Drop for Screen {
	/// Ends the capture with its last watcher, and returns once it has.
	fn drop(&mut self) {
		let mut running = RUNNING.lock().unwrap();
		let Some(one) = running.get_mut(&self.display) else {
			return;
		};
		// It may be another's by now, where this one's had ended by itself.
		if !Arc::ptr_eq(&one.shared, &self.shared) {
			return;
		}
		one.watchers -= 1;
		if one.watchers == 0
			&& let Some(last) = running.remove(&self.display)
		{
			last.shared.state.lock().unwrap().stop = true;
			let _ = last.thread.join();
		}
	}
}

/// Captures display `id` until nobody watches; says on `started` how its start went.
fn run(id: u32, shared: &Shared, started: &mpsc::Sender<Result<(), Failure>>) {
	let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
	let mut capture = match begin(id) {
		Ok(capture) => {
			shared.state.lock().unwrap().picture = Pixels::new(capture.shown.width, capture.shown.height);
			let _ = started.send(Ok(()));
			Some(capture)
		}
		Err(failure) => {
			let _ = started.send(Err(failure));
			return;
		}
	};
	let mut looked = Instant::now();
	let mut patience = Patience::default();
	while !shared.state.lock().unwrap().stop {
		if looked.elapsed() > LOOK || capture.is_none() {
			looked = Instant::now();
			let shown = desktop_shown();
			if !shown {
				capture = None;
			}
			shared.state.lock().unwrap().locked = !shown;
			shared.changed.notify_all();
		}
		match &mut capture {
			Some(running) => match running.next(PATIENCE) {
				Ok(places) => shared.take(running, places),
				Err(Missing::Quiet) => {}
				Err(Missing::Lost) => capture = None,
			},
			// Windows' own desktop is there, or it still changes over.
			None if !desktop_shown() => {
				patience = Patience::default();
				std::thread::sleep(AGAIN);
			}
			None => match begin(id) {
				Ok(begun) => {
					patience = Patience::default();
					shared.renew(&begun);
					capture = Some(begun);
				}
				Err(why) if why.code == "no_display" || patience.is_over(Instant::now()) => {
					shared.state.lock().unwrap().over = Some(why.message);
					shared.changed.notify_all();
					return;
				}
				Err(_) => std::thread::sleep(AGAIN),
			},
		}
	}
}

/// How often a capture that was lost is tried again, and for how long: a picture that stands still without a word is worse
/// than none.
const AGAIN: Duration = Duration::from_millis(250);
const TRIES: Duration = Duration::from_secs(5);

/// How long it goes on without a capture while the desktop is shown.
#[derive(Default)]
struct Patience(Option<Instant>);

impl Patience {
	fn is_over(&mut self, now: Instant) -> bool {
		now - *self.0.get_or_insert(now) >= TRIES
	}
}

impl Shared {
	/// The picture starts over with a new capture.
	fn renew(&self, capture: &Capture) {
		let mut state = self.state.lock().unwrap();
		state.picture = Pixels::new(capture.shown.width, capture.shown.height);
		state.news.clear();
		state.number = 0;
		state.round += 1;
	}

	/// Takes over what is new in a picture.
	fn take(&self, capture: &Capture, places: Vec<Rect>) {
		if places.is_empty() {
			return;
		}
		let mut state = self.state.lock().unwrap();
		for place in &places {
			state.picture.take(&capture.shown, place);
		}
		state.number += 1;
		let number = state.number;
		state.news.push_back((number, places));
		if state.news.len() > REMEMBERED {
			state.news.pop_front();
		}
		drop(state);
		self.changed.notify_all();
	}
}

/// Starts capturing display `id`.
fn begin(id: u32) -> Result<Capture, Failure> {
	let all = displays();
	let display = all.iter().find(|display| display.id == id);
	let display = display.ok_or_else(|| failure("no_display", "the display is gone"))?;
	Capture::start(display).map_err(|error| {
		failure(
			"failed",
			if error.code() == DXGI_ERROR_NOT_CURRENTLY_AVAILABLE {
				"Four programs already take pictures of this screen, and Windows allows no more. End one of them, such as \
				 a recording or a view from another Pi."
					.to_owned()
			} else {
				format!("Windows gives no picture: {}", error.message())
			},
		)
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_lost_capture_is_given_up_after_a_while() {
		let (now, mut patience) = (Instant::now(), Patience::default());
		assert!(!patience.is_over(now));
		assert!(!patience.is_over(now + TRIES / 2));
		assert!(patience.is_over(now + TRIES));
	}
}
