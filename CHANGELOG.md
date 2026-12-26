# Changelog

## [0.3.3]

### Changed

- No Control button any more. Whoever may use the screen just does: the first click or tap into the picture takes it and counts,
  and mouse and keyboard go there until they click elsewhere, change the window or leave the page. A mouse that only passes
  over the picture does nothing there.

## [0.3.2]

### Added

- A press on the words "Watching" or "Controlling" shows how the pictures come: how many a second, how much, how long the
  server takes to answer. There a person can also record what their fingers do for a minute and copy it as a text, to send on
  when something feels wrong. It holds times and places, nothing of the picture.

### Changed

- While you only watch, or with **Trackpad** off and the picture zoomed, two fingers move and magnify the picture together.

### Fixed

- Spreading two fingers zooms though the hand drifts or one finger does it all; it was often taken for scrolling.
- The zoomed picture stays under the fingers. At its edges it gives a little, and goes back once they leave.
- The video no longer starts over again and again during a zoom: the computer hears the new size once the fingers left.
- A finger that lands beside the picture no longer makes the whole page zoom.
- The last of two fingers to leave moves nothing, and the pointer comes along with the zoomed picture.

## [0.3.1]

### Added

- **+**, Remote desktop in a session without one shows the computers you may use: a press on one makes its screen there and
  opens it, watching. Someone who may not add one reads who can.

### Changed

- Computer screen is called Remote desktop now.

## [0.3.0]

### Added

- Windows 11: the same tools and the same screen for a PC reached over SSH, with a driver of its own. Tried on one virtual PC;
  the README says what works in which kind of app.
- A shortcut or click that the computer does not take is said so, and typing needs a click again.

### Known, on Windows

- A long paste holds the others up: the driver waits for the app after each letter.
- While Windows asks for an administrator's yes, the page says that the screen is locked.
- Why there is no desktop to work on is said in English only.
- No graphics card's encoder was tried.
- A long text that an agent types into a rich field of a web page may take longer than the 40 seconds a request has.
- When the person at the PC closes the window of a program run as administrator, others may use the mouse again sooner than
  after the usual second. Typing needs a click first all the same.
- When the person moves the mouse over such a window while an agent's action ends, the action may be called failed although
  it was done.
- When a web field changes by itself just as a text could not be put into it, the answer says that the text arrived changed.
- While the app in front hangs, nobody may be able to control the PC from afar. Not tried.

### Changed

- A driver may take a minute to start, on a Mac too, before that counts as an error: slow PCs need it.

### Fixed

- Two drivers downloaded at once no longer remove each other's half.

## [0.2.1]

### Changed

- On a phone the picture of a screen is a trackpad: a finger moves the pointer from where it is, and taps, drags and scrolls
  there. **Trackpad** below the picture turns it off for this device.

## [0.2.0]

### Added

- Several people see and control a screen at the same time. Each sees the others' pointers with their names. A drag, a held
  key and typing are one person's until they are done; what another does meanwhile waits for a second, then it is left out
  and they are told. Typing counts for whoever clicked last.
- Whoever is at the Mac has it: while they use its own mouse or keyboard, and for a second after, nothing from afar counts.

### Changed

- An agent's action waits for a drag in the same window, and is refused when it goes on.
- Up to 20,000 bytes of text can be pasted into a screen at once. More is refused as a whole, and said so.
- Controlling a screen needs a driver that notices the person at the Mac: where macOS does not allow that, it is refused.
- `ScreenKind` no longer says who watches a screen: `watchers`, and the type `Watcher`, are gone.

## [0.1.0]

### Added

- Computer use tools: agents read and operate the apps of a Mac in the background, by element, without its pointer or its
  focus. One switch per tool; nobody has them until an Admin adds them.
- Computer screen: people watch and control a Mac's screen from their Pi, on a desktop or a phone, as hardware video with
  sharp text. Two rights of their own, an Admin's by default, given to others as roles.
- The macOS driver: downloaded once from the repository, pinned by its SHA-256, and put on the Mac by itself.
