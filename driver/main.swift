// The driver: one process per Mac, driven over its stdin and stdout in binary frames (`wire.swift`). It ends with its
// input. The main thread runs the run loop (macOS updates the running apps and the frontmost one there); requests run
// one after the other on a queue of their own.
//
// `computer-use-driver permissions` prints one JSON line and exits: a new process sees a permission granted a moment ago.
import Cocoa

/// The requests heard and not answered yet: one taken back is not begun any more, or stops halfway.
final class Requests {
	private let lock = NSLock()
	/// Each by its id: whether it was taken back.
	private var open: [UInt32: Bool] = [:]
	/// The one `work` does now.
	private var running: UInt32?

	func heard(_ id: UInt32) { locked { open[id] = false } }
	func cancel(_ id: UInt32) { locked { if open[id] != nil { open[id] = true } } }
	func cancelAll() { locked { open = open.mapValues { _ in true } } }
	func begin(_ id: UInt32) { locked { running = id } }
	func end(_ id: UInt32) {
		locked {
			open[id] = nil
			running = nil
		}
	}
	func isCancelled(_ id: UInt32) -> Bool { locked { open[id] == true } }
	/// Whether the one under way was taken back.
	var stops: Bool { locked { running.map { open[$0] == true } ?? false } }

	private func locked<T>(_ act: () -> T) -> T {
		lock.lock()
		defer { lock.unlock() }
		return act()
	}
}

let requests = Requests()

/// A request taken back.
func stopped() -> Failure { Failure("stopped", "This was taken back: it stopped where it was.") }

/// What is answered while the screen is locked: nothing of what it shows.
private let answersLocked: Set<String> = ["status", "permissions", "ping"]

/// Answers `request`: what it did or found, or a thrown `Failure`.
func answer(_ id: UInt32, _ request: Request) throws -> Answer {
	try request.check()
	if !answersLocked.contains(request.do), screenLocked() {
		throw Failure("locked", "The screen is locked: nothing is read or done until someone at this Mac unlocks it.")
	}
	switch request.do {
	// What the viewers' pictures say when they were captured, by the same clock.
	case "ping": return Answer(["at": machMicroseconds()])
	case "status": return Answer(status())
	case "permissions": return Answer(requestPermissions(settings: request.settings ?? false))
	case "apps": return Answer(try apps(request))
	case "tree": return Answer(try tree(request))
	case "screenshot": return try screenshot(request)
	case "press": return try press(request)
	case "type": return try type(request)
	case "key": return try key(request)
	case "click": return try click(request)
	case "scroll": return try scroll(request)
	case "close_menu": return try closeMenu(request)
	case "view": return Answer(try startView(id, request))
	default: throw Failure("bad_request", "unknown request \(request.do)")
	}
}

/// How long nothing may be heard. A server with a use for the driver says something every two minutes.
private let mostSilence = Double(getenv("COMPUTER_USE_SILENCE").flatMap { String(cString: $0) } ?? "") ?? 600
private var heard = Date()

/// Ends the driver: what a viewer held is let go, nothing that waits is begun, and an action under way stops where it is
/// and closes what menu it opened.
func end() {
	requests.cancelAll()
	endViews()
	let done = DispatchSemaphore(value: 0)
	work.async { done.signal() }
	_ = done.wait(timeout: .now() + 4)
	closeAccessibility()
	exit(0)
}

/// Does what waits for no other request: what ends something, and who controls the screen. Answers whether it was that.
private func atOnce(_ id: UInt32, _ request: Request) -> Bool {
	switch request.do {
	case "cancel":
		if let taken = request.request { requests.cancel(taken) }
	case "unview":
		// The stream may be on its way still: its request is taken back too.
		if let stream = request.stream {
			requests.cancel(stream)
			endView(stream)
		}
	case "control":
		controlView(id, request)
		return true
	default: return false
	}
	output.send(.answer, id, Fields())
	return true
}

/// `failure` as it is told: of a screen locked meanwhile nothing it showed, candidates and their values neither, only how
/// far the request came.
private func told(_ failure: Failure, _ body: Data) -> Failure {
	let verb = (try? JSONDecoder().decode(Request.self, from: body))?.do ?? ""
	guard !answersLocked.contains(verb), screenLocked() else { return failure }
	let locked = lockedMeanwhile()
	return Failure(locked.code, locked.message, failure.more.filter { $0.key == "typed" })
}

/// Runs requests in their order.
let work = DispatchQueue(label: "requests", qos: .userInitiated)

func reply(_ id: UInt32, _ body: Data) {
	requests.begin(id)
	defer { requests.end(id) }
	do {
		if requests.isCancelled(id) { throw stopped() }
		let request = try JSONDecoder().decode(Request.self, from: body)
		let answer = try answer(id, request)
		// Locked while it was done or read: what the screen showed is not told any more.
		if !answersLocked.contains(request.do), screenLocked() { throw lockedMeanwhile() }
		if let bytes = answer.bytes { output.send(.bytes, id, bytes) }
		output.send(.answer, id, answer.fields)
	} catch let failure as Failure {
		output.send(.failure, id, told(failure, body).fields)
	} catch {
		output.send(.failure, id, ["code": "bad_request", "message": "\(error)"])
	}
}

if CommandLine.arguments.contains("permissions") {
	print(String(decoding: try JSONSerialization.data(withJSONObject: status()), as: UTF8.self))
	exit(0)
}
if CommandLine.arguments.contains("release") { releaseWhenOver() }
// A write after the reader is gone fails instead of ending the process halfway.
signal(SIGPIPE, SIG_IGN)
// Second processes (`release.swift`) that ended leave nothing behind.
signal(SIGCHLD, SIG_IGN)
// The window server is not there for a program until it asked once.
_ = CGMainDisplayID()
readKeyboardLayout()
watchLock()
output.start()
output.send(.hello, 0, ["protocol": protocolVersion, "version": driverVersion, "system": "macos", "pid": Int(getpid())])
Thread.detachNewThread {
	readMessages { kind, id, body in
		heard = Date()
		switch Kind(rawValue: kind) {
		case .request:
			if let request = try? JSONDecoder().decode(Request.self, from: body), atOnce(id, request) { return }
			requests.heard(id)
			work.async { autoreleasepool { reply(id, body) } }
		case .input: view(id)?.hands.take(body)
		case .feedback: view(id)?.feedback(body)
		default: break
		}
	}
	end()
}
// A server that hangs neither speaks nor closes: nothing runs on for it.
Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in
	if Date().timeIntervalSince(heard) > mostSilence { Thread.detachNewThread(end) }
}
RunLoop.main.run()
