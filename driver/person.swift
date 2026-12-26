// The person at this Mac while others control it from afar: their own mouse and keyboard are noticed, and while they use
// them nobody else's count. The driver looks at every mouse and key event from the first control until it ends, and takes
// two things from each: when it came and whose it is. The driver's own events carry a mark; what comes without it is theirs.
import Cocoa

/// On every event the driver makes, for an app or for the screen.
let ownMark: Int64 = 0x6d61_632d_6375

/// For tests: as if macOS did not let the driver see this Mac's own input (`COMPUTER_USE_BLIND=1`).
private let isRefused = getenv("COMPUTER_USE_BLIND") != nil

/// How long after the last they did the others stay out.
private let restsAfter: TimeInterval = 1

final class PersonHere {
	private let lock = NSLock()
	private var last = Date.distantPast
	/// What they hold down now: they use the Mac for as long as they do.
	private var buttons: Set<UInt32> = []
	private var keys: Set<CGKeyCode> = []
	private var isUsing = false
	private var tap: CFMachPort?
	private var looks: Timer?

	/// Whether they use it now.
	var acts: Bool { locked { isUsing } }

	/// Begins to look, once. Answers whether they are noticed from now on: without that nobody controls this Mac from afar.
	func listen() -> Bool {
		if isRefused { return false }
		if let tap = locked({ tap }) { return isOn(tap) }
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
		guard let made, let source = CFMachPortCreateRunLoopSource(nil, made, 0) else { return false }
		locked { tap = made }
		let runs = DispatchSemaphore(value: 0)
		Thread.detachNewThread { [self] in
			CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
			looks = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in here.look() }
			runs.signal()
			CFRunLoopRun()
		}
		runs.wait()
		return isOn(made)
	}

	/// Whether `tap` works: macOS switches off one that was slow, and it is switched on again.
	private func isOn(_ tap: CFMachPort) -> Bool {
		if !CGEvent.tapIsEnabled(tap: tap) { CGEvent.tapEnable(tap: tap, enable: true) }
		return CGEvent.tapIsEnabled(tap: tap)
	}

	private func noticed(_ type: CGEventType, _ event: CGEvent) {
		if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { return look() }
		guard event.getIntegerValueField(.eventSourceUserData) != ownMark else { return }
		let button = UInt32(truncatingIfNeeded: event.getIntegerValueField(.mouseEventButtonNumber))
		let key = CGKeyCode(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode))
		let begins = locked { () -> Bool in
			last = Date()
			switch type {
			case .leftMouseDown, .rightMouseDown, .otherMouseDown: buttons.insert(button)
			case .leftMouseUp, .rightMouseUp, .otherMouseUp: buttons.remove(button)
			case .keyDown: keys.insert(key)
			case .keyUp: keys.remove(key)
			// A modifier says only what is down after it: looked at below.
			case .flagsChanged: keys.insert(key)
			default: break
			}
			defer { isUsing = true }
			return !isUsing
		}
		if begins { tellViews(true) }
	}

	/// Looks whether they still hold what they held, and whether they rest.
	private func look() {
		if let tap, !isOn(tap) { return closeHands() }
		let ends = locked { () -> Bool in
			guard isUsing else { return false }
			// An up may have gone unseen: what the Mac itself says counts.
			let state = CGEventSourceStateID.hidSystemState
			buttons = buttons.filter {
				CGMouseButton(rawValue: $0).map { CGEventSource.buttonState(state, button: $0) } ?? false
			}
			keys = keys.filter { CGEventSource.keyState(state, key: $0) }
			if !buttons.isEmpty || !keys.isEmpty { last = Date() }
			guard Date().timeIntervalSince(last) > restsAfter else { return false }
			isUsing = false
			return true
		}
		if ends { tellViews(false) }
	}

	private func locked<T>(_ act: () -> T) -> T {
		lock.lock()
		defer { lock.unlock() }
		return act()
	}
}

let here = PersonHere()

/// Tells whoever controls this Mac whether its own mouse and keyboard are used; then what they hold comes up.
private func tellViews(_ isUsed: Bool) {
	everyView { view in
		guard view.hands.areOpen else { return }
		if isUsed { view.hands.release() }
		view.tell(["used": isUsed])
	}
}

/// The person here is not noticed any more: nobody controls this Mac from afar until they are.
private func closeHands() {
	everyView { view in
		guard view.hands.areOpen else { return }
		view.hands.close()
		view.tell(["controls": false])
	}
}
