// The person at this Mac while others control it from afar: their own mouse and keyboard are noticed, and while they use
// them nobody else's count. The driver looks at every mouse and key event from the first control until it ends, and takes
// one thing from it: whether it is its own, which carry a mark, or theirs. It remembers when their last one came, and while
// they use the Mac it asks macOS whether any button or key is down. Which, or what was typed, it neither keeps nor sends.
import Carbon
import Cocoa

/// On every event the driver makes, for an app or for the screen.
let ownMark: Int64 = 0x6d61_632d_6375

/// For tests: as if macOS did not let the driver see this Mac's own input (`COMPUTER_USE_BLIND=1`).
private let isRefused = getenv("COMPUTER_USE_BLIND") != nil

/// How long after the last they did the others stay out.
private let restsAfter: TimeInterval = 1

/// How long something down counts as held without another event. A key can stay down for macOS though nobody holds it, as
/// when the Mac locks or sleeps under it: that must not keep everyone out for good.
private let heldFor: TimeInterval = 10

final class PersonHere {
	private let lock = NSLock()
	private var last = Date.distantPast
	/// When an event of theirs came last.
	private var heard = Date.distantPast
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
		// Whoever holds something already has it from the start.
		if isAnythingDown() { uses() }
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

	/// Whether `tap` works: macOS switches off one that was slow, and it is switched on again. What came in between was not
	/// seen, so it counts as theirs.
	private func isOn(_ tap: CFMachPort) -> Bool {
		if CGEvent.tapIsEnabled(tap: tap) { return true }
		CGEvent.tapEnable(tap: tap, enable: true)
		uses()
		return CGEvent.tapIsEnabled(tap: tap)
	}

	/// They use the Mac now.
	private func uses() {
		let begins = locked { () -> Bool in
			last = Date()
			heard = last
			defer { isUsing = true }
			return !isUsing
		}
		if begins { tellViews(true) }
	}

	private func noticed(_ type: CGEventType, _ event: CGEvent) {
		if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { return look() }
		if event.getIntegerValueField(.eventSourceUserData) != ownMark { uses() }
	}

	/// Looks whether they still hold what they held, and whether they rest.
	private func look() {
		if let tap, !isOn(tap) { return closeHands() }
		let ends = locked { () -> Bool in
			guard isUsing else { return false }
			// Nobody else holds anything while they use it: what is down is theirs.
			if Date().timeIntervalSince(heard) < heldFor, isAnythingDown() { last = Date() }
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

/// Whether a mouse button or a key is down. Caps Lock does not count: macOS says that it is down while it is on.
private func isAnythingDown() -> Bool {
	let state = CGEventSourceStateID.hidSystemState
	let buttons: [CGMouseButton] = [.left, .right, .center]
	return buttons.contains { CGEventSource.buttonState(state, button: $0) }
		|| (0..<CGKeyCode(128)).contains { $0 != CGKeyCode(kVK_CapsLock) && CGEventSource.keyState(state, key: $0) }
}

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
