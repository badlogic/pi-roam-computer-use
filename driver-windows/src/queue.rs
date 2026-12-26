//! Everyone's hands at the computer: what viewers send, and the one queue it goes through, as a computer has one pointer
//! and one keyboard. A message is done whole before the next, whosever it is. The computer itself is `World`, so that what
//! holds here is tested without one (`rustc --test src/queue.rs`). The rules:
//!
//! - Whoever hands over input never waits for the queue: what is taken back is void at once, and cleaned up later.
//! - Before each event it is asked whether it still counts: not taken back, nobody at the computer uses it, its screen is
//!   not locked, and what it goes to takes it.
//! - An event the computer did not take is a lost input: with it goes all that follows, until its viewer lets go.
//! - Only what went down comes up, and it does come up, later if not now.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

/// An area of the desktop in pixels: left, top, right, bottom.
pub type Area = [i32; 4];

/// The key that writes a character, and whether with Shift; none where no key does.
pub type KeyOf = Box<dyn Fn(char) -> Option<(u16, bool)>>;

/// The computer the hands are at.
pub trait World {
	/// Whether the input of the person at the computer is noticed.
	fn is_noticed(&self) -> bool;
	/// Whether that person uses it now.
	fn is_used(&self) -> bool;
	/// Whether its screen shows that person's own desktop: it is not locked.
	fn is_shown(&self) -> bool;
	/// Whether what `act` goes to takes it from here: a program run as administrator does not.
	fn takes(&self, act: &Act) -> bool;
	/// Whether the person at the computer holds `what` themselves.
	fn is_theirs(&self, what: Held) -> bool;
	/// Does `act` over `area`; answers whether the computer took it.
	fn perform(&self, act: &Act, area: &Area) -> bool;
	/// Notes what is down, for whoever lets go of it when this process dies; answers whether they heard.
	fn note(&self, down: &[Held]) -> bool;
	/// The keys as they write now.
	fn typing(&self) -> KeyOf;
	/// The key of a shortcut with `character`, and what else it takes: 1 Shift, 2 Ctrl, 4 Alt.
	fn shortcut(&self, character: char) -> Option<(u16, u8)>;
}

/// The kinds of records in an input message.
mod record {
	pub const MOVE: u8 = 1;
	pub const BUTTON: u8 = 2;
	pub const SCROLL: u8 = 3;
	pub const KEY: u8 = 4;
	pub const TEXT: u8 = 5;
	pub const SHORTCUT: u8 = 6;
	pub const RELEASE: u8 = 7;
}

/// A mouse button or a key, as what is held is noted: a button's number, or a key's code from the keyboard with 0x100
/// for those marked as extended.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Held {
	Button(u8),
	Key(u16),
}

/// Something a hand does.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
	Move {
		x: u16,
		y: u16,
	},
	Press(Held, bool),
	/// The next press of this button is a single one, or one `more` of a double click. Windows counts by itself: it takes one
	/// soon after another at the same place for the second.
	Count(Held, bool),
	Wheel {
		across: bool,
		turn: i32,
	},
	/// A character no key of the layout writes.
	Character(char),
	/// The app in front takes in what was typed.
	Follow,
}

/// Turns input messages into what the hands do; remembers what is held.
#[derive(Default)]
struct Reader {
	held: Vec<Held>,
	/// The modifiers of these that are down only for the key they came with.
	lent: Vec<Held>,
}

impl Reader {
	/// What the records in `body` do, one after the other; what is no record ends it.
	fn read(&mut self, mut body: &[u8], world: &impl World) -> Vec<Act> {
		let mut acts = Vec::new();
		while let Some(rest) = self.one(body, &mut acts, world) {
			body = rest;
		}
		acts
	}

	fn one<'a>(&mut self, body: &'a [u8], acts: &mut Vec<Act>, world: &impl World) -> Option<&'a [u8]> {
		let (&kind, body) = body.split_first()?;
		let short = |at: usize| Some(u16::from_le_bytes([*body.get(at)?, *body.get(at + 1)?]));
		let place = |at: usize| {
			Some(Act::Move {
				x: short(at)?,
				y: short(at + 2)?,
			})
		};
		match kind {
			record::MOVE => {
				acts.push(place(0)?);
				Some(&body[4..])
			}
			record::BUTTON => {
				acts.push(place(3)?);
				if body[0] < 3 {
					if body[1] != 0 {
						acts.push(Act::Count(Held::Button(body[0]), body[2] > 1));
					}
					self.press(Held::Button(body[0]), body[1] != 0, acts);
				}
				Some(&body[7..])
			}
			record::SCROLL => {
				acts.push(place(4)?);
				// The wheel turns the other way: up is positive there, right too.
				let [dx, dy] = [short(0)? as i16, short(2)? as i16].map(i32::from);
				for (across, points) in [(false, -dy), (true, dx)] {
					if points != 0 {
						acts.push(Act::Wheel {
							across,
							turn: points * 120 / 100,
						});
					}
				}
				Some(&body[8..])
			}
			record::KEY => {
				let (down, usage, with) = (*body.first()? != 0, short(1)?, *body.get(3)?);
				if let Some(key) = scan_code(usage) {
					self.key(Held::Key(key), down, with, acts);
				}
				Some(&body[4..])
			}
			record::TEXT => {
				let rest = body.get(2 + usize::from(short(0)?)..)?;
				// Pasted with Ctrl still down, say: the characters are no shortcuts.
				let modifiers = self
					.held
					.iter()
					.filter(|what| is_modifier(what))
					.copied()
					.collect::<Vec<_>>();
				acts.extend(modifiers.iter().map(|what| Act::Press(*what, false)));
				let text = String::from_utf8_lossy(&body[2..body.len() - rest.len()]);
				type_text(&text, world.typing(), acts);
				acts.extend(modifiers.iter().map(|what| Act::Press(*what, true)));
				Some(rest)
			}
			record::SHORTCUT => {
				let rest = body.get(2 + usize::from(*body.get(1)?)..)?;
				let text = String::from_utf8_lossy(&body[2..body.len() - rest.len()]).into_owned();
				if let Some((key, extra)) = text.chars().next().and_then(|character| world.shortcut(character)) {
					self.key(Held::Key(key), true, body[0] | extra, acts);
					self.key(Held::Key(key), false, body[0] | extra, acts);
				}
				Some(rest)
			}
			record::RELEASE => {
				acts.extend(self.release());
				Some(body)
			}
			_ => None,
		}
	}

	fn press(&mut self, what: Held, down: bool, acts: &mut Vec<Act>) {
		let held = self.held.contains(&what);
		if !down && !held {
			return;
		}
		if down && !held {
			self.held.push(what);
		} else if !down {
			self.held.retain(|other| *other != what);
		}
		// A key held down repeats; a button does not.
		if !(down && held && matches!(what, Held::Button(_))) {
			acts.push(Act::Press(what, down));
		}
	}

	/// Presses or lets go of a key. Modifiers it comes `with` that are not held go down before it and up after it, as at a
	/// keyboard: newer apps ask late whether they are.
	fn key(&mut self, key: Held, down: bool, with: u8, acts: &mut Vec<Act>) {
		const MODIFIERS: [(u8, u16, u16); 4] = [(1, 0x2a, 0x36), (2, 0x1d, 0x11d), (4, 0x38, 0x138), (8, 0x15b, 0x15c)];
		// One pressed by itself now stays down until it is let go.
		self.lent.retain(|lent| *lent != key);
		if !down {
			self.press(key, false, acts);
			let lent = std::mem::take(&mut self.lent);
			if !lent.is_empty() {
				acts.push(Act::Follow);
			}
			for modifier in lent.into_iter().rev() {
				self.press(modifier, false, acts);
			}
			return;
		}
		for (bit, left, right) in MODIFIERS {
			let there = [Held::Key(left), Held::Key(right)];
			if with & bit != 0 && !there.contains(&key) && !there.iter().any(|one| self.held.contains(one)) {
				self.press(there[0], true, acts);
				self.lent.push(there[0]);
			}
		}
		self.press(key, true, acts);
	}

	/// Lets everything go.
	fn release(&mut self) -> Vec<Act> {
		self.lent.clear();
		self.held.drain(..).rev().map(|what| Act::Press(what, false)).collect()
	}
}

fn is_modifier(what: &Held) -> bool {
	matches!(
		what,
		Held::Key(0x1d | 0x11d | 0x2a | 0x36 | 0x38 | 0x138 | 0x15b | 0x15c)
	)
}

/// Types `text` with the keys that write it, as `key_of` knows them (a key's code, and whether with Shift), the rest as
/// characters. A line break is Return, a tab Tab.
fn type_text(text: &str, key_of: KeyOf, acts: &mut Vec<Act>) {
	const SHIFT: Held = Held::Key(0x2a);
	for character in text.replace("\r\n", "\n").chars() {
		let key = match character {
			'\n' | '\r' => Some((0x1c, false)),
			'\t' => Some((0x0f, false)),
			_ => key_of(character),
		};
		let Some((code, shift)) = key else {
			// These are asked for even later than keys.
			acts.extend([Act::Character(character), Act::Follow, Act::Follow, Act::Follow]);
			continue;
		};
		acts.extend(shift.then_some(Act::Press(SHIFT, true)));
		acts.extend([true, false].map(|down| Act::Press(Held::Key(code), down)));
		acts.push(Act::Follow);
		// Only now: newer apps ask late whether it is held.
		if shift {
			acts.extend([Act::Press(SHIFT, false), Act::Follow]);
		}
	}
}

/// Why an input was left out.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Lost {
	/// It had waited too long for what came before it.
	Late,
	/// The computer did not take it.
	Refused,
}

/// What a viewer is told about its hands, as an event of its stream.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum News {
	/// Whether the person at the computer uses it: while they do, nothing of a viewer counts.
	Used(bool),
	/// So many of its messages are done or dropped; why this one was lost, where it was.
	Did(u32, Option<Lost>),
	/// The hands were taken from it.
	Gone,
	/// Input came though it has no hands: it goes nowhere. Said once, until it has some.
	Ignored,
}

/// Tells a viewer.
pub type Tell = Arc<dyn Fn(News) + Send + Sync>;

/// One viewer's hands, as given once: what they share with their seat at the queue.
struct Viewer {
	/// The display they are over.
	area: Area,
	/// Rises with each release: what was handed over before it and is not done yet no longer counts.
	round: AtomicU32,
	/// Whether they were given back or taken away: nothing of theirs counts any more.
	void: AtomicBool,
	tell: Tell,
	/// What it was last told of the person at the computer.
	used: Mutex<Option<bool>>,
}

impl Viewer {
	/// Tells whether the person at the computer uses it, where that is news or `again`.
	fn tell_used(&self, world: &impl World, again: bool) {
		let mut last = self.used.lock().unwrap();
		let now = Some(world.is_used());
		if again || *last != now {
			*last = now;
			(self.tell)(News::Used(now == Some(true)));
		}
	}

	fn is_void(&self) -> bool {
		self.void.load(Ordering::Relaxed)
	}
}

/// A viewer's hands: void as soon as they are dropped, whatever the queue does then.
pub struct Hands {
	id: u64,
	queue: Queue,
	viewer: Arc<Viewer>,
}

/// The way to the queue.
#[derive(Clone)]
pub struct Queue(mpsc::Sender<Told>);

/// What the queue is told of one viewer's hands, by the number they got when they were given.
enum Told {
	Here(u64, Arc<Viewer>),
	Input {
		hands: u64,
		round: u32,
		body: Vec<u8>,
		came: Instant,
		done: Arc<Done>,
	},
	Gone(u64),
	/// Asks for a word once all before is done.
	Settle(mpsc::Sender<()>),
}

/// How many messages of a stream are done or dropped, whoever had its hands; moves alone do not count.
pub struct Done {
	count: AtomicU32,
	tell: Tell,
}

impl Done {
	fn count(&self, body: &[u8], lost: Option<Lost>) {
		if body.first() != Some(&record::MOVE) {
			(self.tell)(News::Did(self.count.fetch_add(1, Ordering::Relaxed) + 1, lost));
		}
	}
}

impl Queue {
	/// The queue of `world`, on a thread of its own.
	pub fn start(world: impl World + Send + 'static) -> Self {
		let (tell, told) = mpsc::channel();
		std::thread::spawn(move || Table::new(world).serve(&told));
		Queue(tell)
	}

	/// Waits until all that was handed over is done or dropped, but no longer than `most`.
	pub fn settle(&self, most: Duration) {
		let (done, wait) = mpsc::channel();
		if self.0.send(Told::Settle(done)).is_ok() {
			let _ = wait.recv_timeout(most);
		}
	}
}

impl Hands {
	/// New hands over `area`; their viewer hears first whether the person at the computer uses it.
	fn new(queue: Queue, area: Area, tell: Tell, world: &impl World) -> Self {
		static LAST: AtomicU64 = AtomicU64::new(0);
		let id = LAST.fetch_add(1, Ordering::Relaxed);
		let viewer = Arc::new(Viewer {
			area,
			round: AtomicU32::new(0),
			void: AtomicBool::new(false),
			tell,
			used: Mutex::new(None),
		});
		let _ = queue.0.send(Told::Here(id, viewer.clone()));
		viewer.tell_used(world, true);
		Hands { id, queue, viewer }
	}

	fn take(&self, body: Vec<u8>, done: Arc<Done>) {
		if body == [record::RELEASE] {
			self.viewer.round.fetch_add(1, Ordering::Relaxed);
		}
		let _ = self.queue.0.send(Told::Input {
			hands: self.id,
			round: self.viewer.round.load(Ordering::Relaxed),
			body,
			came: Instant::now(),
			done,
		});
	}
}

impl Drop for Hands {
	fn drop(&mut self) {
		self.viewer.void.store(true, Ordering::Relaxed);
		let _ = self.queue.0.send(Told::Gone(self.id));
	}
}

/// What a stream gives its viewer of the computer: hands or none. Everything but `give` counts at once.
pub struct Grip {
	hands: Mutex<Option<Hands>>,
	/// Rises when the hands are given back: a grant asked for before that gives none.
	returns: AtomicU32,
	/// Whether the stream is over: nobody sees any more what hands would do.
	over: AtomicBool,
	done: Arc<Done>,
	tell: Tell,
	/// Whether it was said that input goes nowhere.
	ignored: AtomicBool,
}

impl Grip {
	pub fn new(tell: Tell) -> Self {
		Grip {
			hands: Mutex::new(None),
			returns: AtomicU32::new(0),
			over: AtomicBool::new(false),
			done: Arc::new(Done {
				count: AtomicU32::new(0),
				tell: tell.clone(),
			}),
			tell,
			ignored: AtomicBool::new(false),
		}
	}

	/// Whether its viewer has hands now.
	pub fn has_hands(&self) -> bool {
		let hands = self.hands.lock().unwrap();
		hands.as_ref().is_some_and(|hands| !hands.viewer.is_void())
	}

	/// What a grant asked for now has to name.
	pub fn asked(&self) -> u32 {
		self.returns.load(Ordering::Relaxed)
	}

	pub fn is_over(&self) -> bool {
		self.over.load(Ordering::Relaxed)
	}

	/// Gives hands over `area`, unless they were given back since `asked`; answers whether the viewer has some.
	pub fn give(&self, asked: u32, queue: &Queue, area: Area, world: &impl World) -> bool {
		let mut hands = self.hands.lock().unwrap();
		if self.asked() != asked || self.is_over() {
			return false;
		}
		match hands.as_ref().filter(|hands| !hands.viewer.is_void()) {
			Some(hands) => hands.viewer.tell_used(world, true),
			None => *hands = Some(Hands::new(queue.clone(), area, self.tell.clone(), world)),
		}
		self.ignored.store(false, Ordering::Relaxed);
		true
	}

	/// Takes the hands back; answers whether there were any.
	pub fn close(&self) -> bool {
		self.returns.fetch_add(1, Ordering::Relaxed);
		let hands = self.hands.lock().unwrap().take();
		hands.is_some_and(|hands| !hands.viewer.is_void())
	}

	/// The stream is over; answers whether its viewer had hands.
	pub fn end(&self) -> bool {
		self.over.store(true, Ordering::Relaxed);
		self.close()
	}

	/// Hands over a viewer's input; without hands it is dropped.
	pub fn input(&self, body: Vec<u8>) {
		match self.hands.lock().unwrap().as_ref() {
			Some(hands) if !hands.viewer.is_void() => hands.take(body, self.done.clone()),
			_ => {
				if !self.is_over() && !self.ignored.swap(true, Ordering::Relaxed) {
					(self.tell)(News::Ignored);
				}
				self.done.count(&body, None);
			}
		}
	}
}

/// One viewer's hands, at the queue.
struct Seat {
	viewer: Arc<Viewer>,
	reader: Reader,
	/// The round whose releases were done.
	round: u32,
	/// Whether something was left out: then nothing counts until its viewer lets everything go, or a word would be typed
	/// without the click before it.
	awaits_release: bool,
}

/// Everyone's hands.
struct Table<W> {
	world: W,
	seats: BTreeMap<u64, Seat>,
	/// What could not come up when it should have: a prompt of Windows' own was in the way.
	owed: Vec<Held>,
	/// Whose typing was done last, and when, while nobody has clicked or typed anything else since.
	typist: Option<(u64, Instant)>,
}

/// How often the queue looks at the computer while it has nothing to do.
const LOOK: Duration = Duration::from_millis(50);

/// How long a message may wait for what came before it: later its viewer may see another screen.
const LATEST: Duration = Duration::from_secs(1);

/// How a message went.
#[derive(Debug, PartialEq)]
enum Went {
	Done,
	/// It did not count any more, or not to its end.
	Dropped,
	/// The computer did not take it.
	Refused,
}

impl<W: World> Table<W> {
	fn new(world: W) -> Self {
		Table {
			world,
			seats: BTreeMap::new(),
			owed: Vec::new(),
			typist: None,
		}
	}

	fn serve(&mut self, told: &mpsc::Receiver<Told>) {
		loop {
			let next = if self.seats.is_empty() && self.owed.is_empty() {
				told.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected)
			} else {
				told.recv_timeout(LOOK)
			};
			match next {
				Ok(news) => self.hear(news),
				Err(mpsc::RecvTimeoutError::Timeout) => {
					self.give_way();
				}
				Err(mpsc::RecvTimeoutError::Disconnected) => return,
			}
		}
	}

	fn hear(&mut self, told: Told) {
		match told {
			Told::Here(id, viewer) => {
				let seat = Seat {
					viewer,
					reader: Reader::default(),
					round: 0,
					awaits_release: false,
				};
				self.seats.insert(id, seat);
			}
			Told::Input {
				hands,
				round,
				body,
				came,
				done,
			} => {
				let lost = self.take(hands, round, &body, came);
				done.count(&body, lost);
			}
			Told::Gone(id) => {
				self.release(id);
				self.seats.remove(&id);
				self.note(&[]);
			}
			Told::Settle(done) => {
				let _ = done.send(());
			}
		}
	}

	/// Does what a message says, where it still counts; answers why it was lost, where it was.
	fn take(&mut self, id: u64, round: u32, body: &[u8], came: Instant) -> Option<Lost> {
		if self.awaits_release(id, body) || !self.is_wanted(id, round) {
			return None;
		}
		// Who types faster than the computer follows waits for their own letters: these go where the last ones went.
		let waits = match self.typist {
			Some((typist, until)) if typist == id && is_typing(body) => came.max(until),
			_ => came,
		};
		let lost = if waits.elapsed() > LATEST && !goes_up(body) {
			Some(Lost::Late)
		} else {
			(self.input(id, round, body) == Went::Refused).then_some(Lost::Refused)
		};
		if body.first() != Some(&record::MOVE) {
			self.typist = (lost.is_none() && is_typing(body)).then(|| (id, Instant::now()));
		}
		let lost = lost?;
		// Nobody hears of a move, and nothing follows from one.
		if body.first() == Some(&record::MOVE) {
			return None;
		}
		self.release(id);
		self.note(&[]);
		if let Some(seat) = self.seats.get_mut(&id) {
			seat.awaits_release = true;
		}
		Some(lost)
	}

	/// Whether nothing of a viewer counts yet since something of it was left out; a release ends that.
	fn awaits_release(&mut self, id: u64, body: &[u8]) -> bool {
		let Some(seat) = self.seats.get_mut(&id) else {
			return false;
		};
		seat.awaits_release &= body.first() != Some(&record::RELEASE);
		seat.awaits_release
	}

	/// Whether what was handed over in `round` was not taken back since.
	fn is_wanted(&self, id: u64, round: u32) -> bool {
		let viewer = self.seats.get(&id).map(|seat| &seat.viewer);
		viewer.is_some_and(|viewer| viewer.round.load(Ordering::Relaxed) == round && !viewer.is_void())
	}

	fn input(&mut self, id: u64, round: u32, body: &[u8]) -> Went {
		// Nobody unlocks a computer through here.
		if self.give_way() || !self.world.is_shown() {
			return Went::Dropped;
		}
		let Some(seat) = self.seats.get_mut(&id) else {
			return Went::Dropped;
		};
		let area = seat.viewer.area;
		seat.round = round;
		// What is held is noted as it happens, not as it was meant.
		let held = seat.reader.held.clone();
		let acts = seat.reader.read(body, &self.world);
		seat.reader.held = held;
		// Whenever this process ends, all that may be down comes up.
		let mut may: Vec<Held> = Vec::new();
		for act in &acts {
			if let Act::Press(what, true) = act
				&& !may.contains(what)
			{
				may.push(*what);
			}
		}
		if !self.note(&may) {
			self.take_all();
			return Went::Dropped;
		}
		let mut went = Went::Done;
		for act in &acts {
			self.release_void();
			if let Act::Press(what, false) = act {
				// Only what went down comes up: a key of the same name may be the person's own.
				let held = self.held(id);
				if let Some(at) = held.iter().position(|one| one == what) {
					held.remove(at);
					if !self.up(*what, &area) {
						went = Went::Refused;
					}
				}
				continue;
			}
			if went != Went::Done {
				continue;
			}
			if !self.is_wanted(id, round) || self.world.is_used() || !self.world.is_shown() {
				went = Went::Dropped;
			} else if !self.world.takes(act) || !self.world.perform(act, &area) {
				went = Went::Refused;
			} else if let Act::Press(what, true) = act {
				self.owed.retain(|one| one != what);
				let held = self.held(id);
				if !held.contains(what) {
					held.push(*what);
				}
			}
		}
		self.note(&[]);
		went
	}

	/// What one viewer holds; the seat is there.
	fn held(&mut self, id: u64) -> &mut Vec<Held> {
		&mut self.seats.get_mut(&id).unwrap().reader.held
	}

	/// Whether the person at the computer uses it now: then everything held comes up, as it does under a screen of Windows'
	/// own. The viewers hear when it changes.
	fn give_way(&mut self) -> bool {
		self.pay();
		self.release_void();
		if !self.world.is_noticed() {
			self.take_all();
			return true;
		}
		let (used, shown) = (self.world.is_used(), self.world.is_shown());
		let ids: Vec<u64> = self.seats.keys().copied().collect();
		for id in ids {
			if used || !shown {
				self.release(id);
			}
			let viewer = &self.seats[&id].viewer;
			if !viewer.is_void() {
				viewer.tell_used(&self.world, false);
			}
		}
		self.note(&[]);
		used
	}

	/// Lets go of what one viewer holds.
	fn release(&mut self, id: u64) {
		let Some(seat) = self.seats.get_mut(&id) else { return };
		let area = seat.viewer.area;
		seat.round = seat.viewer.round.load(Ordering::Relaxed);
		seat.reader.lent.clear();
		for what in std::mem::take(&mut seat.reader.held).into_iter().rev() {
			self.up(what, &area);
		}
	}

	/// Lets go of what those hold who gave their hands back or let go since, also while another's text is typed.
	fn release_void(&mut self) {
		let over = |seat: &Seat| seat.viewer.is_void() || seat.viewer.round.load(Ordering::Relaxed) != seat.round;
		let ids: Vec<u64> = self
			.seats
			.iter()
			.filter(|(_, seat)| !seat.reader.held.is_empty() && over(seat))
			.map(|(id, _)| *id)
			.collect();
		ids.into_iter().for_each(|id| self.release(id));
	}

	/// Lets `what` come up; answers whether it did. Else it is owed.
	fn up(&mut self, what: Held, area: &Area) -> bool {
		let act = Act::Press(what, false);
		// Also on a locked screen: only a desktop of Windows' own takes none of it.
		let came = self.world.perform(&act, area) && self.world.takes(&act);
		if !came && !self.owed.contains(&what) {
			self.owed.push(what);
		}
		came
	}

	/// Lets what is owed come up, once: when what it goes to takes it, and the person at the computer does not hold the same.
	fn pay(&mut self) {
		if self.owed.is_empty() {
			return;
		}
		let world = &self.world;
		self.owed.retain(|what| {
			let up = Act::Press(*what, false);
			!world.takes(&up) || world.is_theirs(*what) || !world.perform(&up, &Area::default())
		});
		self.note(&[]);
	}

	/// Takes everyone's hands away: what they hold could not be let go, or the person here would go unnoticed.
	fn take_all(&mut self) {
		let ids: Vec<u64> = self.seats.keys().copied().collect();
		for id in ids {
			self.release(id);
			let viewer = &self.seats[&id].viewer;
			if !viewer.void.swap(true, Ordering::Relaxed) {
				(viewer.tell)(News::Gone);
			}
		}
	}

	/// Notes what is down now, and what `may` be in a moment; answers whether that was heard.
	fn note(&self, may: &[Held]) -> bool {
		let mut all = may.to_vec();
		let held = self.seats.values().flat_map(|seat| seat.reader.held.iter());
		for what in held.chain(&self.owed) {
			if !all.contains(what) {
				all.push(*what);
			}
		}
		self.world.note(&all)
	}
}

/// Whether a message types: it goes where the keyboard's focus is.
fn is_typing(body: &[u8]) -> bool {
	matches!(body, [record::KEY | record::TEXT | record::SHORTCUT, ..])
}

/// Whether a message lets go of something: that is never too late.
fn goes_up(body: &[u8]) -> bool {
	matches!(
		body,
		[record::RELEASE, ..] | [record::BUTTON, _, 0, ..] | [record::KEY, 0, ..]
	)
}

/// The code a keyboard sends for a key by its USB HID usage: the place on the keyboard, whatever is printed there. 0x100
/// marks the extended ones.
fn scan_code(usage: u16) -> Option<u16> {
	#[rustfmt::skip]
	const FROM_A: [u16; 98] = [
		// A to Z
		0x1e, 0x30, 0x2e, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32, 0x31, 0x18, 0x19, 0x10, 0x13,
		0x1f, 0x14, 0x16, 0x2f, 0x11, 0x2d, 0x15, 0x2c,
		// 1 to 0
		0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
		// Return, Escape, Backspace, Tab, Space, - = [ ] \ # ; ' ` , . /
		0x1c, 0x01, 0x0e, 0x0f, 0x39, 0x0c, 0x0d, 0x1a, 0x1b, 0x2b, 0x2b, 0x27, 0x28, 0x29, 0x33, 0x34, 0x35,
		// Caps Lock, F1 to F12
		0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x41, 0x42, 0x43, 0x44, 0x57, 0x58,
		// Print Screen, Scroll Lock, Pause (none), Insert, Home, Page Up, Delete, End, Page Down
		0x137, 0x46, 0, 0x152, 0x147, 0x149, 0x153, 0x14f, 0x151,
		// Right, Left, Down, Up
		0x14d, 0x14b, 0x150, 0x148,
		// The number pad: Num Lock, / * - + Enter, 1 to 0, the point
		0x45, 0x135, 0x37, 0x4a, 0x4e, 0x11c, 0x4f, 0x50, 0x51, 0x4b, 0x4c, 0x4d, 0x47, 0x48, 0x49, 0x52, 0x53,
		// The key beside the left Shift, the menu key
		0x56, 0x15d,
	];
	const MODIFIERS: [u16; 8] = [0x1d, 0x2a, 0x38, 0x15b, 0x11d, 0x36, 0x138, 0x15c];
	let code = match usage {
		0x04..=0x65 => FROM_A[usize::from(usage) - 4],
		0xe0..=0xe7 => MODIFIERS[usize::from(usage) - 0xe0],
		_ => 0,
	};
	(code != 0).then_some(code)
}

#[cfg(test)]
mod tests {
	use super::*;

	const A: Held = Held::Key(0x1e);
	const SHIFT: Held = Held::Key(0x2a);

	#[test]
	fn records_are_read_one_after_the_other() {
		let body = [
			&[1, 1, 0, 2, 0][..],
			&[2, 0, 1, 1, 3, 0, 4, 0],
			&[3, 0, 0, 100, 0, 5, 0, 6, 0],
		]
		.concat();
		let acts = Reader::default().read(&body, &Pc::default());
		let expected = [
			Act::Move { x: 1, y: 2 },
			Act::Move { x: 3, y: 4 },
			Act::Count(Held::Button(0), false),
			Act::Press(Held::Button(0), true),
			Act::Move { x: 5, y: 6 },
			Act::Wheel {
				across: false,
				turn: -120,
			},
		];
		assert_eq!(acts, expected);
	}

	#[test]
	fn a_modifier_said_but_not_held_is_down_as_long_as_its_key() {
		let (mut reader, pc) = (Reader::default(), Pc::default());
		let pressed = |what, down| Act::Press(what, down);
		assert_eq!(
			reader.read(&[4, 1, 4, 0, 1], &pc),
			[pressed(SHIFT, true), pressed(A, true)]
		);
		assert_eq!(reader.held, [SHIFT, A], "it comes up whatever happens");
		let up = [pressed(A, false), Act::Follow, pressed(SHIFT, false)];
		assert_eq!(reader.read(&[4, 0, 4, 0, 1], &pc), up);
		// A shortcut does both.
		let shortcut = [&[pressed(SHIFT, true), pressed(A, true)][..], &up].concat();
		assert_eq!(reader.read(&[6, 1, 1, b'a'], &pc), shortcut);
		assert!(reader.held.is_empty() && reader.lent.is_empty());
		// One held by itself stays, also where it was lent first.
		reader.read(&[4, 1, 4, 0, 1], &pc);
		assert_eq!(reader.read(&[4, 1, 0xe1, 0, 1], &pc), [pressed(SHIFT, true)]);
		assert_eq!(reader.read(&[4, 0, 4, 0, 1], &pc), [pressed(A, false)]);
		assert_eq!(reader.held, [SHIFT]);
	}

	#[test]
	fn a_press_says_whether_it_is_one_more_of_a_double_click() {
		let (mut reader, pc) = (Reader::default(), Pc::default());
		let mut count = |body: &[u8]| {
			let acts = reader.read(body, &pc);
			acts.iter().find_map(|act| {
				if let Act::Count(_, more) = act {
					Some(*more)
				} else {
					None
				}
			})
		};
		assert_eq!(count(&[2, 0, 1, 1, 1, 0, 1, 0]), Some(false));
		assert_eq!(count(&[2, 0, 0, 1, 1, 0, 1, 0]), None);
		assert_eq!(count(&[2, 0, 1, 2, 1, 0, 1, 0]), Some(true));
	}

	#[test]
	fn everything_held_is_let_go() {
		let mut reader = Reader::default();
		reader.read(&[4, 1, 4, 0, 0], &Pc::default());
		reader.read(&[2, 1, 1, 1, 0, 0, 0, 0], &Pc::default());
		assert_eq!(
			reader.read(&[7], &Pc::default()),
			[Act::Press(Held::Button(1), false), Act::Press(A, false)]
		);
		assert_eq!(reader.release(), []);
	}

	#[test]
	fn a_broken_record_does_nothing_and_ends_the_message() {
		let mut reader = Reader::default();
		assert_eq!(reader.read(&[5, 200, 0, b'a'], &Pc::default()), []);
		assert_eq!(reader.read(&[99, 1, 1, 1, 1, 1], &Pc::default()), []);
		assert_eq!(reader.read(&[2, 0, 1], &Pc::default()), []);
		assert_eq!(reader.release(), []);
	}

	#[test]
	fn text_comes_with_its_keys_and_the_rest_as_characters() {
		let mut acts = Vec::new();
		type_text("aA\u{1f600}\r\n", Pc::default().typing(), &mut acts);
		let line = Held::Key(0x1c);
		assert_eq!(
			acts,
			[
				Act::Press(A, true),
				Act::Press(A, false),
				Act::Follow,
				Act::Press(SHIFT, true),
				Act::Press(A, true),
				Act::Press(A, false),
				Act::Follow,
				Act::Press(SHIFT, false),
				Act::Follow,
				Act::Character('\u{1f600}'),
				Act::Follow,
				Act::Follow,
				Act::Follow,
				Act::Press(line, true),
				Act::Press(line, false),
				Act::Follow,
			]
		);
	}

	#[test]
	fn text_is_typed_without_the_modifiers_held() {
		let mut reader = Reader::default();
		reader.read(&[4, 1, 0xe0, 0, 2], &Pc::default());
		let ctrl = Held::Key(0x1d);
		let acts = reader.read(&[5, 1, 0, b'a'], &Pc::default());
		assert_eq!(
			[acts.first(), acts.last()],
			[Some(&Act::Press(ctrl, false)), Some(&Act::Press(ctrl, true))]
		);
		assert_eq!(reader.release(), [Act::Press(ctrl, false)]);
	}

	#[test]
	fn what_goes_up_is_never_late() {
		let up: [&[u8]; 3] = [&[7], &[2, 0, 0, 1, 0, 0, 0, 0], &[4, 0, 4, 0, 0]];
		let down: [&[u8]; 4] = [&[], &[2, 0, 1, 1, 0, 0, 0, 0], &[4, 1, 4, 0, 0], &[5, 1, 0, b'a']];
		assert!(up.into_iter().all(goes_up));
		assert!(!down.into_iter().any(goes_up));
	}

	#[test]
	fn keys_are_named_by_their_place() {
		assert_eq!(
			[0x04, 0x1d, 0x28, 0x52, 0xe7].map(scan_code),
			[0x1e, 0x2c, 0x1c, 0x148, 0x15c].map(Some)
		);
		assert_eq!([0x00, 0x48, 0x66, 0xff].map(scan_code), [None; 4]);
	}

	/// A computer that writes down what is done to it.
	#[derive(Clone, Default)]
	struct Pc(Arc<Mutex<State>>);

	#[derive(Default)]
	struct State {
		done: Vec<Act>,
		noted: Vec<Held>,
		unnoticed: bool,
		used: bool,
		locked: bool,
		/// A program run as administrator takes keys, or presses.
		elevated: bool,
		/// What the person at the computer holds.
		theirs: Vec<Held>,
		/// Events the computer takes before it takes no more; `None`: all.
		takes: Option<usize>,
		deaf: bool,
		/// How long each event takes.
		slow: Duration,
	}

	impl Pc {
		fn with(&self, change: impl FnOnce(&mut State)) {
			change(&mut self.0.lock().unwrap());
		}

		fn done(&self) -> Vec<Act> {
			self.0.lock().unwrap().done.clone()
		}
	}

	impl World for Pc {
		fn is_noticed(&self) -> bool {
			!self.0.lock().unwrap().unnoticed
		}
		fn is_used(&self) -> bool {
			self.0.lock().unwrap().used
		}
		fn is_shown(&self) -> bool {
			!self.0.lock().unwrap().locked
		}
		fn takes(&self, act: &Act) -> bool {
			!self.0.lock().unwrap().elevated || matches!(act, Act::Move { .. })
		}
		fn is_theirs(&self, what: Held) -> bool {
			self.0.lock().unwrap().theirs.contains(&what)
		}
		fn perform(&self, act: &Act, _: &Area) -> bool {
			let slow = self.0.lock().unwrap().slow;
			std::thread::sleep(slow);
			let mut state = self.0.lock().unwrap();
			if state.locked || state.takes == Some(0) {
				return false;
			}
			state.takes = state.takes.map(|left| left - 1);
			state.done.push(act.clone());
			true
		}
		fn note(&self, down: &[Held]) -> bool {
			let mut state = self.0.lock().unwrap();
			state.noted = down.to_vec();
			!state.deaf
		}
		fn typing(&self) -> KeyOf {
			Box::new(|character| (character.eq_ignore_ascii_case(&'a')).then_some((0x1e, character == 'A')))
		}
		fn shortcut(&self, _: char) -> Option<(u16, u8)> {
			Some((0x1e, 0))
		}
	}

	const HOLD_A: [u8; 5] = [4, 1, 4, 0, 0];
	const LET_GO_A: [u8; 5] = [4, 0, 4, 0, 0];
	const CLICK: [u8; 8] = [2, 0, 1, 1, 1, 0, 1, 0];
	const UP: Act = Act::Press(A, false);

	fn text(text: &str) -> Vec<u8> {
		[&[5][..], &(text.len() as u16).to_le_bytes(), text.as_bytes()].concat()
	}

	/// A queue without a thread, and a viewer's hands at it.
	struct Desk {
		pc: Pc,
		table: Table<Pc>,
		told: mpsc::Receiver<Told>,
		queue: Queue,
	}

	impl Desk {
		fn new() -> Self {
			let pc = Pc::default();
			let (tell, told) = mpsc::channel();
			Desk {
				table: Table::new(pc.clone()),
				pc,
				told,
				queue: Queue(tell),
			}
		}

		fn viewer(&self) -> (Grip, mpsc::Receiver<News>) {
			let (tell, news) = mpsc::channel();
			let grip = Grip::new(Arc::new(move |one| {
				let _ = tell.send(one);
			}));
			assert!(grip.give(grip.asked(), &self.queue, [0, 0, 100, 100], &self.pc));
			assert_eq!(news.recv(), Ok(News::Used(false)));
			(grip, news)
		}

		/// Looks at the computer as often as said, with nothing to do.
		fn look(&mut self, times: usize) {
			for _ in 0..times {
				self.table.give_way();
			}
		}

		/// Does all that waits.
		fn work(&mut self) {
			while let Ok(told) = self.told.try_recv() {
				self.table.hear(told);
			}
		}
	}

	#[test]
	fn who_lets_go_is_heard_at_once_whatever_another_types_and_gives_back() {
		let pc = Pc::default();
		pc.with(|state| state.slow = Duration::from_millis(1));
		let queue = Queue::start(pc.clone());
		let give = || {
			let grip = Grip::new(Arc::new(|_| {}));
			assert!(grip.give(grip.asked(), &queue, Area::default(), &pc));
			grip
		};
		let (a, b) = (give(), give());
		a.input(text(&"a".repeat(2500)));
		std::thread::sleep(Duration::from_millis(50));
		let begun = Instant::now();
		b.close();
		a.input(vec![record::RELEASE]);
		a.close();
		assert!(begun.elapsed() < Duration::from_millis(500), "the reader waited");
		queue.settle(Duration::from_secs(10));
		let done = pc.done();
		let count = |down| done.iter().filter(|act| **act == Act::Press(A, down)).count();
		assert!(count(true) < 1000, "the text went on");
		assert_eq!(count(true), count(false));
	}

	#[test]
	fn who_gives_back_lets_go_while_another_types() {
		let pc = Pc::default();
		pc.with(|state| state.slow = Duration::from_millis(1));
		let queue = Queue::start(pc.clone());
		let (a, b) = (Grip::new(Arc::new(|_| {})), Grip::new(Arc::new(|_| {})));
		for grip in [&a, &b] {
			assert!(grip.give(grip.asked(), &queue, Area::default(), &pc));
		}
		b.input(vec![4, 1, 5, 0, 0]);
		a.input(text(&"a".repeat(1000)));
		std::thread::sleep(Duration::from_millis(50));
		b.close();
		let up = Act::Press(Held::Key(0x30), false);
		let deadline = Instant::now() + Duration::from_secs(10);
		while !pc.done().contains(&up) && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(5));
		}
		let after = pc.done().len();
		assert!(pc.done().contains(&up), "b came up");
		a.close();
		assert!(after < 1000, "only with the end of a's text");
	}

	#[test]
	fn what_the_computer_does_not_take_ends_that_viewers_input_until_a_release() {
		let mut desk = Desk::new();
		let (grip, news) = desk.viewer();
		desk.pc.with(|state| state.elevated = true);
		grip.input(CLICK.to_vec());
		desk.work();
		desk.pc.with(|state| state.elevated = false);
		grip.input(text("a"));
		desk.work();
		assert!(!desk.pc.done().iter().any(|act| matches!(act, Act::Press(..))));
		grip.input(vec![record::RELEASE]);
		grip.input(HOLD_A.to_vec());
		desk.work();
		assert_eq!(desk.pc.done().last(), Some(&Act::Press(A, true)));
		let told: Vec<News> = news.try_iter().collect();
		let refused = News::Did(1, Some(Lost::Refused));
		assert_eq!(
			told,
			[refused, News::Did(2, None), News::Did(3, None), News::Did(4, None)]
		);
	}

	#[test]
	fn an_event_that_fails_is_a_lost_input_and_a_press_after_a_failed_move_never_comes() {
		let mut desk = Desk::new();
		let (grip, news) = desk.viewer();
		desk.pc.with(|state| state.takes = Some(0));
		grip.input(CLICK.to_vec());
		desk.work();
		assert_eq!(desk.pc.done(), []);
		assert_eq!(news.try_iter().last(), Some(News::Did(1, Some(Lost::Refused))));
		grip.input(vec![record::MOVE, 0, 0, 0, 0]);
		grip.input(vec![record::RELEASE]);
		grip.input(vec![record::MOVE, 0, 0, 0, 0]);
		desk.work();
		assert_eq!(news.try_iter().last(), Some(News::Did(2, None)), "a move is no loss");
	}

	#[test]
	fn only_what_went_down_comes_up() {
		let mut desk = Desk::new();
		let (grip, _news) = desk.viewer();
		// The text ends after its first letter went down and up.
		desk.pc.with(|state| state.takes = Some(2));
		grip.input(text("aaa"));
		desk.work();
		assert_eq!(desk.pc.done(), [Act::Press(A, true), UP]);
		desk.pc.with(|state| state.takes = None);
		grip.input(vec![record::RELEASE]);
		grip.input(LET_GO_A.to_vec());
		desk.work();
		assert_eq!(desk.pc.done().len(), 2, "a key nobody here holds is not let go");
	}

	#[test]
	fn a_key_that_could_not_come_up_does_once_the_desktop_is_back() {
		let mut desk = Desk::new();
		let (grip, _news) = desk.viewer();
		grip.input(HOLD_A.to_vec());
		desk.work();
		desk.pc.with(|state| state.locked = true);
		grip.input(LET_GO_A.to_vec());
		desk.work();
		assert_eq!(desk.pc.done().len(), 1);
		assert_eq!(
			desk.pc.0.lock().unwrap().noted,
			[A],
			"it comes up too if this process ends"
		);
		desk.pc.with(|state| state.locked = false);
		desk.table.give_way();
		assert_eq!(desk.pc.done().last(), Some(&UP));
		assert_eq!(desk.pc.0.lock().unwrap().noted, []);
		// So also where the hands are gone by then.
		grip.input(HOLD_A.to_vec());
		desk.work();
		desk.pc.with(|state| state.elevated = true);
		grip.end();
		desk.work();
		desk.pc.with(|state| (state.elevated, state.done) = (false, Vec::new()));
		desk.table.give_way();
		assert_eq!(desk.pc.done(), [UP]);
	}

	#[test]
	fn what_is_owed_is_let_go_once_and_never_out_of_the_persons_hand() {
		let mut desk = Desk::new();
		let (grip, _news) = desk.viewer();
		let left = Held::Button(0);
		grip.input(CLICK.to_vec());
		desk.work();
		// Dragged over a program run as administrator, and let go there.
		desk.pc.with(|state| state.elevated = true);
		grip.input(vec![2, 0, 0, 1, 1, 0, 1, 0]);
		desk.work();
		let count = |desk: &Desk| {
			desk.pc
				.done()
				.iter()
				.filter(|act| **act == Act::Press(left, false))
				.count()
		};
		let first = count(&desk);
		desk.look(40);
		assert_eq!(count(&desk), first, "nothing is sent while it is not taken");
		desk.pc
			.with(|state| (state.elevated, state.used, state.theirs) = (false, true, vec![left]));
		desk.look(40);
		assert_eq!(count(&desk), first, "the person drags");
		desk.pc.with(|state| state.theirs.clear());
		desk.look(40);
		assert_eq!(count(&desk), first + 1, "then once");
	}

	#[test]
	fn the_person_at_the_computer_comes_first() {
		let mut desk = Desk::new();
		let (grip, news) = desk.viewer();
		grip.input(HOLD_A.to_vec());
		desk.work();
		desk.pc.with(|state| state.used = true);
		desk.table.give_way();
		assert_eq!(desk.pc.done().last(), Some(&UP));
		grip.input(CLICK.to_vec());
		desk.work();
		assert_eq!(desk.pc.done().len(), 2);
		desk.pc.with(|state| state.used = false);
		desk.table.give_way();
		let told: Vec<News> = news.try_iter().collect();
		assert_eq!(told[1..], [News::Used(true), News::Did(2, None), News::Used(false)]);
		desk.pc.with(|state| state.unnoticed = true);
		desk.table.give_way();
		assert_eq!(news.try_iter().collect::<Vec<_>>(), [News::Gone]);
	}

	#[test]
	fn nothing_goes_down_that_nobody_would_let_go() {
		let mut desk = Desk::new();
		let (grip, news) = desk.viewer();
		desk.pc.with(|state| state.deaf = true);
		grip.input(HOLD_A.to_vec());
		desk.work();
		assert_eq!(desk.pc.done(), []);
		assert_eq!(news.try_iter().next(), Some(News::Gone));
	}

	#[test]
	fn what_comes_too_late_goes_with_all_that_follows_but_a_late_move_goes_alone() {
		let mut desk = Desk::new();
		let (grip, news) = desk.viewer();
		desk.work();
		let old = Instant::now() - LATEST * 2;
		let id = *desk.table.seats.keys().next().unwrap();
		assert_eq!(desk.table.take(id, 0, &[record::MOVE, 0, 0, 0, 0], old), None);
		assert_eq!(desk.table.take(id, 0, &HOLD_A, Instant::now()), None);
		assert_eq!(desk.table.take(id, 0, &CLICK, old), Some(Lost::Late));
		assert_eq!(desk.pc.done(), [Act::Press(A, true), UP]);
		assert_eq!(desk.table.take(id, 0, &text("a"), Instant::now()), None);
		assert_eq!(desk.pc.done().len(), 2);
		assert_eq!(news.try_iter().count(), 0);
		drop(grip);
	}

	#[test]
	fn who_types_faster_than_the_computer_loses_nothing_but_a_click_after_it_is_late() {
		let mut desk = Desk::new();
		let ((one, _), (other, _)) = (desk.viewer(), desk.viewer());
		desk.work();
		let ids: Vec<u64> = desk.table.seats.keys().copied().collect();
		let old = Instant::now() - LATEST * 2;
		assert_eq!(desk.table.take(ids[0], 0, &text("a"), Instant::now()), None);
		assert_eq!(
			desk.table.take(ids[0], 0, &[record::MOVE, 0, 0, 0, 0], Instant::now()),
			None
		);
		assert_eq!(desk.table.take(ids[0], 0, &text("a"), old), None);
		assert_eq!(desk.table.take(ids[0], 0, &HOLD_A, old), None);
		assert_eq!(
			desk.table.take(ids[1], 0, &text("a"), old),
			Some(Lost::Late),
			"another's text"
		);
		assert_eq!(
			desk.table.take(ids[0], 0, &text("a"), old),
			Some(Lost::Late),
			"after another's"
		);
		assert_eq!(desk.table.take(ids[1], 0, &[record::RELEASE], Instant::now()), None);
		assert_eq!(desk.table.take(ids[1], 0, &text("a"), Instant::now()), None);
		assert_eq!(
			desk.table.take(ids[1], 0, &CLICK, old),
			Some(Lost::Late),
			"a click on an old picture"
		);
		drop((one, other));
	}

	#[test]
	fn input_without_hands_is_said_to_go_nowhere_once_until_there_are_some() {
		let desk = Desk::new();
		let (grip, news) = desk.viewer();
		let ignored = || news.try_iter().filter(|one| *one == News::Ignored).count();
		grip.close();
		grip.input(CLICK.to_vec());
		grip.input(CLICK.to_vec());
		assert_eq!(ignored(), 1);
		assert!(grip.give(grip.asked(), &desk.queue, Area::default(), &desk.pc));
		grip.input(CLICK.to_vec());
		assert_eq!(ignored(), 0);
		grip.close();
		grip.input(CLICK.to_vec());
		assert_eq!(ignored(), 1);
		grip.end();
		grip.input(CLICK.to_vec());
		assert_eq!(ignored(), 0);
	}

	#[test]
	fn hands_given_back_while_they_are_fetched_are_none() {
		let desk = Desk::new();
		let grip = Grip::new(Arc::new(|_| {}));
		let asked = grip.asked();
		assert!(!grip.close());
		assert!(!grip.give(asked, &desk.queue, Area::default(), &desk.pc));
		assert!(grip.give(grip.asked(), &desk.queue, Area::default(), &desk.pc));
		assert!(grip.end());
		assert!(!grip.give(grip.asked(), &desk.queue, Area::default(), &desk.pc));
	}
}
