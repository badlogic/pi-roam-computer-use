// What a viewer holds down is let go whatever ends the driver, a hard kill included: while anything is held, a second
// process of the driver (`computer-use-driver release`), in a session of its own, knows what it is. When the driver's end
// of the pipe closes it lets go of the last it was told, and ends.
import Cocoa

/// The second process, from the first time a viewer takes control until the driver ends.
final class Releaser {
	private var pipe: FileHandle?

	/// Tells it what is held now: buttons and keys, all of them each time. Answers whether it is there to hear it.
	func holds(buttons: Set<UInt8>, keys: Set<CGKeyCode>) -> Bool {
		guard let pipe else { return false }
		let line = [buttons.map(String.init), keys.map(String.init)].map { $0.joined(separator: ",") }.joined(separator: " ")
		do {
			try pipe.write(contentsOf: Data("\(line)\n".utf8))
			return true
		} catch {
			self.pipe = nil
			return false
		}
	}

	/// Starts it, and answers once it hears. It runs the driver's own code or nothing: it starts asleep, and is woken only
	/// when macOS recognizes its code as this process's, whatever the file at the driver's path has become.
	func start() -> Bool {
		var orders: [Int32] = [0, 0]
		var words: [Int32] = [0, 0]
		guard Darwin.pipe(&orders) == 0, Darwin.pipe(&words) == 0 else { return false }
		var attributes: posix_spawnattr_t?
		posix_spawnattr_init(&attributes)
		defer { posix_spawnattr_destroy(&attributes) }
		// A session of its own: whoever kills the driver kills its process group. No other file of the driver goes along.
		posix_spawnattr_setflags(
			&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_START_SUSPENDED))
		var actions: posix_spawn_file_actions_t?
		posix_spawn_file_actions_init(&actions)
		defer { posix_spawn_file_actions_destroy(&actions) }
		posix_spawn_file_actions_adddup2(&actions, orders[0], STDIN_FILENO)
		posix_spawn_file_actions_adddup2(&actions, words[1], STDOUT_FILENO)
		// Only a test listens to what it does.
		if isDryRun { posix_spawn_file_actions_addinherit_np(&actions, STDERR_FILENO) }
		var path = [CChar](repeating: 0, count: 4096)
		var arguments: [UnsafeMutablePointer<CChar>?] = [strdup("computer-use-driver"), strdup("release"), nil]
		defer { arguments.forEach { free($0) } }
		var pid: pid_t = 0
		let started =
			proc_pidpath(getpid(), &path, UInt32(path.count)) > 0
			&& posix_spawn(&pid, path, &actions, &attributes, &arguments, environ) == 0
		close(orders[0])
		close(words[1])
		let mine = codeOf(getpid())
		guard started, mine != nil, codeOf(pid) == mine else {
			if started {
				kill(pid, SIGKILL)
				waitpid(pid, nil, 0)
			}
			close(orders[1])
			close(words[0])
			return false
		}
		// Killed right here, the driver would leave the other asleep: it holds nothing yet, and nobody wakes it.
		kill(pid, SIGCONT)
		let heard = answers(words[0])
		close(words[0])
		pipe = FileHandle(fileDescriptor: orders[1], closeOnDealloc: true)
		if !heard { pipe = nil }
		return heard
	}

	/// Waits up to two seconds for its first word.
	private func answers(_ from: Int32) -> Bool {
		var poll = pollfd(fd: from, events: Int16(POLLIN), revents: 0)
		var byte: UInt8 = 0
		return Darwin.poll(&poll, 1, 2000) == 1 && read(from, &byte, 1) == 1
	}
}

/// The second process's work: reads until the driver is gone, then lets go of what it held last.
func releaseWhenOver() -> Never {
	signal(SIGPIPE, SIG_IGN)
	// It hears from now on.
	var ready: UInt8 = 1
	_ = write(STDOUT_FILENO, &ready, 1)
	var last = ""
	while let line = readLine() { last = line }
	let parts = last.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
	guard parts.count == 2 else { exit(0) }
	// Where it was dragged to by now.
	let pointer = CGEvent(source: nil)?.location ?? .zero
	let source = CGEventSource(stateID: .hidSystemState)
	for button in parts[0].split(separator: ",").compactMap({ UInt32($0) }) {
		let type: CGEventType = button == 0 ? .leftMouseUp : button == 1 ? .rightMouseUp : .otherMouseUp
		CGEvent(
			mouseEventSource: source, mouseType: type, mouseCursorPosition: pointer,
			mouseButton: CGMouseButton(rawValue: button) ?? .left
		).map(postInput)
	}
	for key in parts[1].split(separator: ",").compactMap({ CGKeyCode($0) }) {
		guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: false) else { continue }
		// All of them come up: none may carry the mark of one that macOS still has as down.
		event.flags = []
		postInput(event)
	}
	exit(0)
}
