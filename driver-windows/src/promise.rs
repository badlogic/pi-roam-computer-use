//! What an action has to leave as it was, and what counts as broken: the app in front, who has the keyboard, the order of the
//! windows and the pointer. An app that is in front already has nothing to take: an action works on it as on any other. It
//! knows nothing of Windows: `rustc --test src/promise.rs`.

use std::collections::HashSet;

/// What must not change.
#[derive(Clone, Default)]
pub struct Surroundings {
	/// The process of the app in front; 0 where there is none.
	pub front: u32,
	/// Whose process gets what is typed; nothing where Windows does not tell.
	pub keyboard: Option<u32>,
	pub pointer: (i32, i32),
	/// The windows on the screen from front to back, each with its app's process.
	pub order: Vec<(isize, u32)>,
}

/// How an action broke it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Broken {
	/// The app has the keyboard, though another is in front.
	TookKeyboard,
	/// The app came to the front.
	TookFocus,
	/// Its window came above others.
	Raised,
	MovedPointer,
}

impl Surroundings {
	/// The windows of other apps above the first window of app `pid`.
	fn above(&self, pid: u32) -> HashSet<isize> {
		self.order
			.iter()
			.take_while(|(_, own)| *own != pid)
			.map(|(window, _)| *window)
			.collect()
	}

	/// Whether app `pid` has a window above one in `later` that was above all of its windows here.
	pub fn raised(&self, pid: u32, later: &Surroundings) -> bool {
		let there: HashSet<isize> = later.order.iter().map(|(window, _)| *window).collect();
		let above = later.above(pid);
		self.above(pid)
			.intersection(&there)
			.any(|window| !above.contains(window))
	}

	/// What an action on app `pid` broke, by how it is `later`. Of what `touched` says a person at the computer did
	/// meanwhile only one thing can't be theirs. `accepted`: the caller accepts a window that comes above others.
	pub fn broken(&self, pid: u32, later: &Surroundings, touched: bool, accepted: bool) -> Option<Broken> {
		// Not a person's doing: whoever moves to an app also brings it to the front.
		if later.keyboard == Some(pid) && self.keyboard != Some(pid) && later.front != pid {
			return Some(Broken::TookKeyboard);
		}
		if touched {
			return None;
		}
		if self.front != later.front && later.front == pid {
			return Some(Broken::TookFocus);
		}
		// An app in front may order its own windows as it likes.
		if self.front != pid && !accepted && self.raised(pid, later) {
			return Some(Broken::Raised);
		}
		(self.pointer != later.pointer).then_some(Broken::MovedPointer)
	}
}

/// Whether an action on app `pid` may do what the person at the computer notices, a click that raises a window or a menu
/// above the others: where the caller accepts it, and where the app is in front of them already.
pub fn may_disturb(accepted: bool, front: u32, pid: u32) -> bool {
	accepted || front == pid
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The person's app, and the agent's.
	const EDITOR: u32 = 1;
	const BROWSER: u32 = 2;

	/// `front` is in front and has the keyboard; the windows' order is by app.
	fn seen(front: u32, order: [u32; 3]) -> Surroundings {
		Surroundings {
			front,
			keyboard: Some(front),
			pointer: (5, 5),
			order: order.iter().map(|pid| (*pid as isize * 10, *pid)).collect(),
		}
	}

	#[test]
	fn an_app_behind_leaves_the_one_in_front_alone() {
		let before = seen(EDITOR, [EDITOR, 3, BROWSER]);
		let broken = |later: &Surroundings| before.broken(BROWSER, later, false, false);
		assert_eq!(broken(&before), None);
		assert_eq!(broken(&seen(BROWSER, [BROWSER, EDITOR, 3])), Some(Broken::TookFocus));
		assert_eq!(broken(&seen(EDITOR, [EDITOR, BROWSER, 3])), Some(Broken::Raised));
		let typing = Surroundings {
			keyboard: Some(BROWSER),
			..before.clone()
		};
		assert_eq!(broken(&typing), Some(Broken::TookKeyboard));
		let pointing = Surroundings {
			pointer: (6, 5),
			..before.clone()
		};
		assert_eq!(broken(&pointing), Some(Broken::MovedPointer));
	}

	#[test]
	fn a_caller_accepts_a_window_above_others_but_never_the_keyboard_or_the_front() {
		let before = seen(EDITOR, [EDITOR, 3, BROWSER]);
		let broken = |later: &Surroundings| before.broken(BROWSER, later, false, true);
		assert_eq!(broken(&seen(EDITOR, [EDITOR, BROWSER, 3])), None);
		assert_eq!(broken(&seen(BROWSER, [BROWSER, EDITOR, 3])), Some(Broken::TookFocus));
		let typing = Surroundings {
			keyboard: Some(BROWSER),
			..before.clone()
		};
		assert_eq!(broken(&typing), Some(Broken::TookKeyboard));
		// Even while the person does something: they did not do that.
		assert_eq!(before.broken(BROWSER, &typing, true, true), Some(Broken::TookKeyboard));
	}

	#[test]
	fn what_changed_while_a_person_was_there_may_be_theirs() {
		let before = seen(EDITOR, [EDITOR, 3, BROWSER]);
		assert_eq!(
			before.broken(BROWSER, &seen(BROWSER, [BROWSER, EDITOR, 3]), true, false),
			None
		);
	}

	#[test]
	fn an_app_in_front_takes_nothing_from_anybody() {
		let before = seen(EDITOR, [3, EDITOR, BROWSER]);
		let broken = |later: &Surroundings| before.broken(EDITOR, later, false, false);
		assert_eq!(broken(&before), None);
		assert_eq!(broken(&seen(EDITOR, [EDITOR, 3, BROWSER])), None);
		// What it opens in another app is not its own coming to the front.
		assert_eq!(broken(&seen(BROWSER, [BROWSER, 3, EDITOR])), None);
	}

	#[test]
	fn only_an_app_behind_needs_the_callers_yes() {
		assert!(may_disturb(false, EDITOR, EDITOR));
		assert!(!may_disturb(false, EDITOR, BROWSER));
		assert!(may_disturb(true, EDITOR, BROWSER));
	}
}
