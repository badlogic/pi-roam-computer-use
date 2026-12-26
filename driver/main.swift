// The helper: one process per Mac, driven over its stdin and stdout in binary frames (`wire.swift`). It ends with its
// input. The main thread runs the run loop (macOS updates the running apps and the frontmost one there); requests run
// one after the other on a queue of their own.
//
// `mac-cu permissions` prints one JSON line and exits: a new process sees a permission granted a moment ago.
import Cocoa

/// Answers `request`: what it did or found, or a thrown `Failure`.
func answer(_ id: UInt32, _ request: Request) throws -> Answer {
	switch request.do {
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
	case "unview": return Answer(stopView(request))
	default: throw Failure("bad_request", "unknown request \(request.do)")
	}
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
// A write after the reader is gone fails instead of ending the process halfway.
signal(SIGPIPE, SIG_IGN)
// The window server is not there for a program until it asked once.
_ = CGMainDisplayID()
readKeyboardLayout()
output.start()
output.send(.hello, 0, ["protocol": protocolVersion, "version": driverVersion, "system": "macos", "pid": Int(getpid())])
Thread.detachNewThread {
	readFrames { kind, id, body in
		switch Kind(rawValue: kind) {
		case .request: work.async { autoreleasepool { reply(id, body) } }
		case .input: view(id)?.hands.take(body)
		case .feedback: view(id)?.feedback(body)
		default: break
		}
	}
	// Whoever started the helper is gone: what a viewer held is let go first.
	endViews()
	exit(0)
}
RunLoop.main.run()
