// The person at this Mac while others control it from afar: their own mouse and keyboard are noticed, and for a moment
// nobody else's count. The driver's own events carry a mark; whatever comes without it is theirs.
import Cocoa

/// On every event the driver makes, for an app or for the screen.
let ownMark: Int64 = 0x6d61_632d_6375

/// How long after their last move the others stay out.
private let quietAfter: TimeInterval = 1

/// Listens to the Mac's input from the first time a viewer takes control.
final class PersonHere {
	private let lock = NSLock()
	private var last = Date.distantPast
	private var told = Date.distantPast
	private var tap: CFMachPort?
	private var listens = false

	/// Whether they are using it now.
	var acts: Bool {
		lock.lock()
		defer { lock.unlock() }
		return Date().timeIntervalSince(last) < quietAfter
	}

	/// Begins to listen, once. It only looks: every event goes its way.
	func listen() {
		lock.lock()
		let begins = !listens
		listens = true
		lock.unlock()
		guard begins else { return }
		Thread.detachNewThread { [self] in
			let types: [CGEventType] = [
				.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
				.leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged,
			]
			let made = CGEvent.tapCreate(
				tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
				eventsOfInterest: types.reduce(0) { $0 | 1 << CGEventMask($1.rawValue) },
				callback: { _, type, event, _ in
					here.noticed(type, event)
					return Unmanaged.passUnretained(event)
				}, userInfo: nil)
			guard let made else {
				FileHandle.standardError.write(Data("computer use: macOS does not let the driver see this Mac's own input\n".utf8))
				return
			}
			tap = made
			CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, made, 0), .commonModes)
			CFRunLoopRun()
		}
	}

	private func noticed(_ type: CGEventType, _ event: CGEvent) {
		if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
			if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
			return
		}
		guard event.getIntegerValueField(.eventSourceUserData) != ownMark else { return }
		lock.lock()
		let now = Date()
		last = now
		let tells = now.timeIntervalSince(told) > quietAfter
		if tells { told = now }
		lock.unlock()
		if tells { DispatchQueue.global(qos: .userInteractive).async { personActs() } }
	}
}

let here = PersonHere()
