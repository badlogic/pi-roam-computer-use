# Changelog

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
