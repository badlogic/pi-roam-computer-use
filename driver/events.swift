// Input events sent to one app and one of its windows, never to the screen: the pointer stays, and nothing comes to the
// front but, for a click, the window it goes to.
import Carbon
import Cocoa

private let source = CGEventSource(stateID: .privateState)

/// Fields of a mouse event that name its window; the first has no public name.
private let windowFields: [CGEventField] = [
	CGEventField(rawValue: 51)!, .mouseEventWindowUnderMousePointer,
	.mouseEventWindowUnderMousePointerThatCanHandleThisEvent,
]

/// When the driver last sent an event of each type: macOS counts them as if a person had made them.
private var lastSent: [CGEventType: Date] = [:]

/// Whether a person has used this Mac's mouse, trackpad or keyboard since `start`. An event that comes within a moment of
/// one of the driver's own is taken for that.
func personActed(since start: Date) -> Bool {
	let types: [CGEventType] = [
		.mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .scrollWheel, .keyDown, .flagsChanged,
	]
	return types.contains { type in
		let last = Date(timeIntervalSinceNow: -idle(type))
		return last > start && last.timeIntervalSince(lastSent[type] ?? .distantPast) > 0.05
	}
}

private func post(_ event: CGEvent, to pid: pid_t) {
	lastSent[event.type] = Date()
	if let send = Private.postEvent { send(pid, event) } else { event.postToPid(pid) }
}

private func address(_ event: CGEvent, _ target: Target, _ point: CGPoint) {
	event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(target.pid))
	for field in windowFields { event.setIntegerValueField(field, value: Int64(target.window.id)) }
	event.location = CGPoint(x: target.window.frame.minX + point.x, y: target.window.frame.minY + point.y)
	Private.setWindowLocation?(event, point)
	event.flags = []
}

private func sendMouse(
	_ type: CGEventType, _ point: CGPoint, _ target: Target, button: CGMouseButton = .left, count: Int = 1
) {
	guard
		let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: .zero, mouseButton: button)
	else { return }
	event.setIntegerValueField(.mouseEventNumber, value: 3)
	event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
	event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
	event.setIntegerValueField(.mouseEventSubtype, value: 3)
	address(event, target, point)
	post(event, to: target.pid)
}

/// Clicks in the window. The app may bring the window above others for it, as for a person's click.
func sendClick(_ point: CGPoint, _ target: Target, right: Bool, count: Int) throws {
	try goOn(target)
	sendMouse(.mouseMoved, point, target)
	usleep(30_000)
	for number in 1...count {
		try goOn(target)
		try needSamePlace(target)
		sendMouse(right ? .rightMouseDown : .leftMouseDown, point, target, button: right ? .right : .left, count: number)
		usleep(30_000)
		// What went down comes up, whoever uses the Mac by now.
		sendMouse(right ? .rightMouseUp : .leftMouseUp, point, target, button: right ? .right : .left, count: number)
		if number < count { usleep(40_000) }
	}
}

/// Refuses a click into a window that has moved since it was read: something else may be there now.
private func needSamePlace(_ target: Target) throws {
	if frameNow(target.window.id) != target.window.frame {
		throw Failure("gone", "The window moved or closed meanwhile: read it again.")
	}
}

/// Scrolls by `dx` and `dy` points, down and right positive, in steps as a trackpad sends them.
func sendScroll(_ point: CGPoint, _ target: Target, dx: Double, dy: Double) throws {
	try goOn(target)
	sendMouse(.mouseMoved, point, target)
	usleep(20_000)
	let steps = max(1, Int((max(abs(dx), abs(dy)) / 80).rounded(.up)))
	var sent = (x: 0, y: 0)
	for step in 1...steps {
		try goOn(target)
		let to = (x: Int(dx * Double(step) / Double(steps)), y: Int(dy * Double(step) / Double(steps)))
		// The wheel turns the other way: up and left are positive there.
		if let event = CGEvent(
			scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(sent.y - to.y),
			wheel2: Int32(sent.x - to.x), wheel3: 0)
		{
			address(event, target, point)
			post(event, to: target.pid)
		}
		sent = to
		usleep(12_000)
	}
}

func sendKey(_ code: CGKeyCode, _ flags: CGEventFlags, _ target: Target) throws {
	try goOn(target)
	postKey(code, flags, target)
}

/// Sends a key without asking first (`goOn`).
func postKey(_ code: CGKeyCode, _ flags: CGEventFlags, _ target: Target) {
	for down in [true, false] {
		guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
		event.flags = flags
		post(event, to: target.pid)
		usleep(12_000)
	}
}

/// How often it is looked whether what has the focus still takes text.
private let focusLook: TimeInterval = 0.05

/// Types `text` as characters, whatever the keyboard's layout, for as long as `takesText`. A line break is Return, a tab
/// Tab. Stopped halfway, the failure says how many characters are typed.
func sendText(_ text: String, _ target: Target, while takesText: () -> Bool) throws {
	var typed = 0
	var looked = Date()
	do {
		for character in text {
			try goOn(target)
			if Date().timeIntervalSince(looked) > focusLook {
				guard takesText() else { throw Failure("no_focus", "The focus left the field while it was typed in.") }
				looked = Date()
			}
			send(character, target)
			typed += 1
		}
	} catch let failure as Failure {
		throw Failure(failure.code, failure.message, ["typed": typed])
	}
}

private func send(_ character: Character, _ target: Target) {
	if character.isNewline { return postKey(CGKeyCode(kVK_Return), [], target) }
	if character == "\t" { return postKey(CGKeyCode(kVK_Tab), [], target) }
	let units = Array(String(character).utf16)
	for down in [true, false] {
		guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
		event.flags = []
		event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
		post(event, to: target.pid)
	}
	usleep(6_000)
}

let escapeKey = CGKeyCode(kVK_Escape)

/// Keys by the names requests use.
private let namedKeys: [String: Int] = [
	"return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "escape": kVK_Escape,
	"esc": kVK_Escape, "backspace": kVK_Delete, "delete": kVK_ForwardDelete, "left": kVK_LeftArrow,
	"right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow, "home": kVK_Home, "end": kVK_End,
	"pageup": kVK_PageUp, "pagedown": kVK_PageDown, "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4,
	"f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11,
	"f12": kVK_F12,
]

private let modifiers: [String: CGEventFlags] = [
	"cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate,
	"ctrl": .maskControl, "control": .maskControl,
]

/// The keys that write each character on this keyboard's layout, with Shift where it takes it.
private var layoutKeys: [String: (code: CGKeyCode, shift: Bool)] = [:]

/// Reads the keyboard's layout; on the main thread, as macOS asks.
func readKeyboardLayout() {
	guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
		let pointer = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData)
	else { return }
	let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
	data.withUnsafeBytes { buffer in
		guard let layout = buffer.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
		for shift in [false, true] {
			for code in 0..<UInt16(127) {
				var dead: UInt32 = 0
				var length = 0
				var units = [UniChar](repeating: 0, count: 4)
				let status = UCKeyTranslate(
					layout, code, UInt16(kUCKeyActionDown), shift ? UInt32(shiftKey >> 8) : 0, UInt32(LMGetKbdType()),
					OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, units.count, &length, &units)
				guard status == noErr, length > 0 else { continue }
				let text = String(utf16CodeUnits: units, count: length)
				if layoutKeys[text] == nil { layoutKeys[text] = (code, shift) }
			}
		}
	}
}

/// The key and modifiers `chord` names: `cmd+shift+s`, `return`, `ctrl+alt+left`.
func parseKey(_ chord: String) throws -> (code: CGKeyCode, flags: CGEventFlags) {
	// The plus key itself ends the chord: `cmd++`.
	let plus = chord == "+" || chord.hasSuffix("++")
	var parts = (plus ? String(chord.dropLast()) : chord).split(separator: "+").map(String.init)
	if plus { parts.append("+") }
	guard let name = parts.popLast() else { throw Failure("bad_request", "name a key") }
	var flags: CGEventFlags = []
	for part in parts {
		guard let flag = modifiers[part.lowercased()] else {
			throw Failure("bad_request", "\(part) is no modifier: cmd, shift, alt, ctrl")
		}
		flags.insert(flag)
	}
	if let code = namedKeys[name.lowercased()] { return (CGKeyCode(code), flags) }
	if let key = layoutKeys[name] ?? layoutKeys[name.lowercased()] {
		return (key.code, key.shift ? flags.union(.maskShift) : flags)
	}
	let names = namedKeys.keys.sorted().joined(separator: ", ")
	throw Failure("bad_request", "\(name) is no key: one character of this keyboard, or \(names)")
}
