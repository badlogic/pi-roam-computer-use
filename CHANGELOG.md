# Changelog

## [Unreleased]

### Fixed

- On a Mac, listing apps no longer waits for windowless helpers to answer Accessibility requests. Cancelling the
  list stops it before it asks the next app.

## [0.6.0]

### Added

- Agents read what is on the screen of a terminal or a long file without a picture: `tree` gives the part in view of every text
  longer than its `value` (`inView`), at most 2,000 characters, and says so where the app doesn't tell (`end`,
  `inViewUnknown`). `value` stays the first 500 characters.
- Agents read the selected text of a field, a page or a PDF (`selected`). Password fields give neither.
- On Windows the text of terminals can be read at all: Windows Terminal and the console gave none.

### Changed

- Agents are told to read the result of an action as text (`see: "changes"`, or `tree` with a label or role) and to take a
  screenshot only for what text can't say. Screenshots stay allowed.

### Fixed

- On Windows a key that Calculator and its kind can't hear (Return, Escape, arrows) is refused and points to `press`; it was said
  to be sent and did nothing. A character that needs Shift arrives as itself: `=` came as 0 on a German keyboard.
- On Windows `valueLength` says how long a text is, no longer 4,096 in Notepad and 10,000 in Edge where it is longer.

## [0.5.1]

### Fixed

- On a Mac, Shift, Control, Option or Command held by itself stays down until it is let go, also while other keys are pressed,
  and clicks and scrolling count with it.
- On a Mac, the pointer shows the right shape at a window's corner after its edge.
- A Mac's display that sleeps and can't be woken ends the live view alone, not what agents do there meanwhile.

## [0.5.0]

### Changed

- **Agents work in the app in front too**, without waiting and without `mayDisturb`; it was refused as someone's. Who tells an
  agent to go on in an app they have open shares it with the agent. An app behind is worked on as before: nothing of it reaches
  the app in front.

### Fixed

- A display that sleeps is woken when someone opens its screen, and stays awake while someone watches; it said that Windows
  gives no picture, and trying again did not help. The power settings stay as they are, and agents wake nothing.
- A large screen that changes a lot no longer sends more than a connection takes for long: that could end it, and the picture and
  the agents' calls with it. All views of a computer together send at most 3 MB a second.
- When the connection to a computer is lost, that is what is said, not that the driver ended. What an agent only reads is asked
  once more by itself; an action is not, and its error says that it may have been done.

## [0.4.2]

### Added

- Windows has what the Mac's driver got in 0.4.0: scrolling over a long line comes smoother, the place you type in stays in
  sight over a phone's keyboard, the pointer begins where the computer's is and shows where a window can be made larger, and
  agents hear whether a click changed the picture.

### Fixed

- On Windows a tap and then a drag of a title bar moves the window; it made it as large as the screen.
- On Windows a shortcut's Ctrl or Shift stays down until its key comes up, so newer apps no longer miss it.
- On a slow PC what moves is no longer sent sharp again and again.

## [0.4.1]

### Fixed

- A first picture has 10 seconds before it is asked for again, and longer each time: over a slow line it never came, and a
  driver that macOS no longer answers did not get to start anew.
- A computer whose system was too old once is looked at again, so it is in the list after its update.

## [0.4.0]

The repository is called `pi-roam-computer-use` now; the old address leads there. Inside, the plugin stays `badlogic.mac-cu`.

### Changed

- **The rights are those of Pi's terminals**, for the screen and for the agents' tools. Whoever may use a computer in a session
  sees and controls its screen there; who may only read sees it while one of them has it before them. The agents have the
  tools from the start, their switches are in Settings, Agent tools. Screens are no things of their own any more, and the
  roles for watching and controlling are gone.
- Each remote desktop is a tab of the session, named after its computer; two can stand side by side. **+**, Remote desktop
  lists the computers that can be shown. More than one tab needs a Pi Roam newer than 1.12.
- No Control button any more: the first click or tap into the picture takes it and counts, a click elsewhere gives it back.
- The picture stands alone. What is seldom needed is behind one round button over it; the keys a phone's keyboard lacks are
  there only with that keyboard.
- Typing is never left out because someone else clicked.
- Scrolling over a long line comes with about twice as many pictures, and a click after a large change is seen sooner.

### Added

- On a phone: hold still for a moment to drag, or use the pin that holds the mouse button; the finger that stays after a
  pinch moves the picture; the place you type in stays in sight over the keyboard; the pointer begins where the computer's
  is, and shows where a window can be made larger.
- Of these, the text cursor's place and the pointer's place and shape need the Mac's driver; Windows' has them from 0.4.2 on.
- Pictures that do not come are asked for again, and the page says why.
- For agents, on a Mac: a click where the app names nothing says whether the picture changed, a window can be named by its number as a
  number, and an app that comes to the front by itself is sent back.

### Fixed

- A shortcut from a phone could leave Command or Shift held down on the Mac, which then kept everyone out.
- A capture that macOS does not start begins anew. A list of suggestions is pictured by itself, at its own size.
- Who may only read has no pictures any more once whoever showed them looks away.
- Only someone who may use the computer brings back pictures that the person there stopped.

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
