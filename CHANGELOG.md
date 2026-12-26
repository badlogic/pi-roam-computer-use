# Changelog

## [0.2.0]

### Added

- Several people see and control a screen at the same time. Each sees the others' pointers with their names. A drag, a held
  key and typing are one person's until they are done; what another does meanwhile waits for a second, then it is left out
  and they are told.
- Whoever is at the Mac has it: while they use its own mouse or keyboard, and for a second after, nothing from afar counts.

### Changed

- An agent's action waits for a drag in the same window, and is refused when it goes on.

## [0.1.0]

### Added

- Computer use tools: agents read and operate the apps of a Mac in the background, by element, without its pointer or its
  focus. One switch per tool; nobody has them until an Admin adds them.
- Computer screen: people watch and control a Mac's screen from their Pi, on a desktop or a phone, as hardware video with
  sharp text. Two rights of their own, an Admin's by default, given to others as roles.
- The macOS driver: downloaded once from the repository, pinned by its SHA-256, and put on the Mac by itself.
