// What a viewer holds down is let go whatever ends the driver, a hard kill included: while anything is held, a second
// process of the driver (`computer-use-driver release`), in a session of its own, knows what it is. When the driver's end
// of the pipe closes it lets go of the last it was told, and ends.
import Cocoa

/// The second process, from the first input until the driver ends.
final class Releaser {
	private var pipe: FileHandle?

	/// Tells it what is held now: buttons and keys, all of them each time.
	func holds(buttons: Set<UInt8>, keys: Set<CGKeyCode>, at pointer: CGPoint) {
		if pipe == nil { pipe = start() }
		let line = [
			buttons.map(String.init).joined(separator: ","), keys.map(String.init).joined(separator: ","),
			"\(Int(pointer.x)),\(Int(pointer.y))",
		].joined(separator: " ")
		try? pipe?.write(contentsOf: Data("\(line)\n".utf8))
	}

	private func start() -> FileHandle? {
		var ends: [Int32] = [0, 0]
		guard Darwin.pipe(&ends) == 0 else { return nil }
		var attributes: posix_spawnattr_t?
		posix_spawnattr_init(&attributes)
		defer { posix_spawnattr_destroy(&attributes) }
		// A session of its own: whoever kills the driver kills its process group. No other file of the driver goes along.
		posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT))
		var actions: posix_spawn_file_actions_t?
		posix_spawn_file_actions_init(&actions)
		defer { posix_spawn_file_actions_destroy(&actions) }
		posix_spawn_file_actions_adddup2(&actions, ends[0], STDIN_FILENO)
		// Only a test listens to what it does.
		if isDryRun { posix_spawn_file_actions_addinherit_np(&actions, STDERR_FILENO) }
		var path = [CChar](repeating: 0, count: 4096)
		guard proc_pidpath(getpid(), &path, UInt32(path.count)) > 0 else { return nil }
		var arguments: [UnsafeMutablePointer<CChar>?] = [strdup(path), strdup("release"), nil]
		defer { arguments.forEach { free($0) } }
		var pid: pid_t = 0
		let started = posix_spawn(&pid, path, &actions, &attributes, &arguments, environ) == 0
		close(ends[0])
		guard started else {
			close(ends[1])
			return nil
		}
		return FileHandle(fileDescriptor: ends[1], closeOnDealloc: true)
	}
}

/// The second process's work: reads until the driver is gone, then lets go of what it held last.
func releaseWhenOver() -> Never {
	signal(SIGPIPE, SIG_IGN)
	var last = ""
	while let line = readLine() { last = line }
	let parts = last.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
	guard parts.count == 3 else { exit(0) }
	let place = parts[2].split(separator: ",").compactMap { Double($0) }
	let source = CGEventSource(stateID: .hidSystemState)
	for button in parts[0].split(separator: ",").compactMap({ UInt32($0) }) {
		let type: CGEventType = button == 0 ? .leftMouseUp : button == 1 ? .rightMouseUp : .otherMouseUp
		CGEvent(
			mouseEventSource: source, mouseType: type, mouseCursorPosition: CGPoint(x: place[0], y: place[1]),
			mouseButton: CGMouseButton(rawValue: button) ?? .left
		).map(postInput)
	}
	for key in parts[1].split(separator: ",").compactMap({ CGKeyCode($0) }) {
		CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: false).map(postInput)
	}
	exit(0)
}
