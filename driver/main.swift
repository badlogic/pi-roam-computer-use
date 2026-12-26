// The driver: one process per Mac, driven over its stdin and stdout in binary frames (`wire.swift`). It ends with its
// input. The main thread runs the run loop (macOS updates the running apps and the frontmost one there); requests run
// one after the other on a queue of their own.
//
// `computer-use-driver permissions` prints one JSON line and exits: a new process sees a permission granted a moment ago.
import Cocoa

/// Answers `request`: what it did or found, or a thrown `Failure`.
func answer(_ id: UInt32, _ request: Request) throws -> Answer {
	if request.do != "status", request.do != "permissions", request.do != "ping", screenLocked() {
		throw Failure("locked", "The screen is locked: nothing is read or done until someone at this Mac unlocks it.")
	}
	switch request.do {
	case "ping": return Answer([:])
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

/// Ends the driver: what a viewer held is let go, and an action under way finishes, so that no menu of it stays open.
func end() {
	endViews()
	let done = DispatchSemaphore(value: 0)
	work.async { done.signal() }
	_ = done.wait(timeout: .now() + 4)
	closeAccessibility()
	exit(0)
}

/// Runs requests in their order.
let work = DispatchQueue(label: "requests", qos: .userInitiated)

func reply(_ id: UInt32, _ body: Data) {
	do {
		let answer = try answer(id, try JSONDecoder().decode(Request.self, from: body))
		if let bytes = answer.bytes { output.send(.bytes, id, bytes) }
		output.send(.answer, id, answer.fields)
	} catch let failure as Failure {
		output.send(.failure, id, failure.fields)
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
// The window server is not there for a program until it asked once.
_ = CGMainDisplayID()
readKeyboardLayout()
output.start()
output.send(.hello, 0, ["protocol": protocolVersion, "version": driverVersion, "system": "macos", "pid": Int(getpid())])
Thread.detachNewThread {
	readFrames { kind, id, body in
		heard = Date()
		switch Kind(rawValue: kind) {
		case .request:
			// A view ends at once, whatever action is under way: what its viewer holds is let go with it.
			if let request = try? JSONDecoder().decode(Request.self, from: body), request.do == "unview" {
				stopView(request)
				output.send(.answer, id, Fields())
			} else {
				work.async { autoreleasepool { reply(id, body) } }
			}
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
