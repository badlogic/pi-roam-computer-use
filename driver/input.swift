// A viewer's mouse and keys, given to the Mac as its own: unlike everything the agents' tools do, this moves the real
// pointer and goes to whatever is in front, as the person's own hands would. What is held down is let go when the view ends.
import Carbon
import Cocoa

/// Records of an input message (`docs/protocol.md`).
private enum Input: UInt8 {
	case move = 1
	case button = 2
	case scroll = 3
	case key = 4
	case text = 5
	case shortcut = 6
	case release = 7
}

/// A viewer's hands: what they hold.
final class Hands {
	private let area: CGRect
	private let source = CGEventSource(stateID: .hidSystemState)
	private let queue = DispatchQueue(label: "input", qos: .userInteractive)
	private var buttons: Set<UInt8> = []
	private var keys: Set<CGKeyCode> = []
	private let releaser = Releaser()
	private var clicks: UInt8 = 1
	private var pointer = CGPoint.zero
	/// Off while the screen is locked: nobody unlocks a Mac through here.
	var allowed = true

	/// Hands over `area` of the screen, in points.
	init(over area: CGRect) { self.area = area }

	/// Does what the records in `body` say, one after the other; what is no record ends it.
	func take(_ body: Data) { 
		queue.async { [self] in
			guard allowed else { return }
			var at = 0
			while at < body.count, let next = one(body, at) { at = next }
		}
	}

	/// Lets everything go.
	func release() { queue.async { [self] in letGo() } }

	/// Waits until all it was given is done.
	func wait() { queue.sync {} }

	/// Does the record at `at`; answers where the next one starts.
	private func one(_ body: Data, _ at: Int) -> Int? {
		let left = body.count - at - 1
		let byte = { (offset: Int) in body[body.startIndex + at + 1 + offset] }
		let short = { (offset: Int) in body.number(at + 1 + offset, as: UInt16.self) }
		switch Input(rawValue: body[body.startIndex + at]) {
		case .move where left >= 4:
			move(place(short(0), short(2)))
			return at + 5
		case .button where left >= 7:
			button(byte(0), down: byte(1) != 0, clicks: max(byte(2), 1), place(short(3), short(5)))
			return at + 8
		case .scroll where left >= 8:
			scroll(Int16(bitPattern: short(0)), Int16(bitPattern: short(2)), place(short(4), short(6)))
			return at + 9
		case .key where left >= 4:
			if let code = usages[short(1)] { key(code, down: byte(0) != 0, flags(byte(3))) }
			return at + 5
		case .text where left >= 2 && left >= 2 + Int(short(0)):
			let start = body.startIndex + at + 3
			text(String(decoding: body[start..<start + Int(short(0))], as: UTF8.self))
			return at + 3 + Int(short(0))
		case .shortcut where left >= 2 && left >= 2 + Int(byte(1)):
			let start = body.startIndex + at + 3
			let character = String(decoding: body[start..<start + Int(byte(1))], as: UTF8.self)
			if let (code, extra) = try? parseKey(character) {
				let all = flags(byte(0)).union(extra)
				key(code, down: true, all)
				key(code, down: false, all)
			}
			return at + 3 + Int(byte(1))
		case .release:
			letGo()
			return at + 1
		default: return nil
		}
	}

	private func place(_ x: UInt16, _ y: UInt16) -> CGPoint {
		CGPoint(
			x: area.minX + CGFloat(x) / 65535 * (area.width - 1), y: area.minY + CGFloat(y) / 65535 * (area.height - 1))
	}

	private func move(_ to: CGPoint) {
		pointer = to
		let type: CGEventType =
			buttons.contains(0) ? .leftMouseDragged : buttons.contains(1) ? .rightMouseDragged
			: buttons.isEmpty ? .mouseMoved : .otherMouseDragged
		mouse(type, buttons.min() ?? 0)
	}

	private func button(_ button: UInt8, down: Bool, clicks: UInt8, _ at: CGPoint) {
		guard button < 3, down != buttons.contains(button) else { return }
		pointer = at
		self.clicks = clicks
		if down { buttons.insert(button) } else { buttons.remove(button) }
		releaser.holds(buttons: buttons, keys: keys, at: pointer)
		let types: [(CGEventType, CGEventType)] = [
			(.leftMouseDown, .leftMouseUp), (.rightMouseDown, .rightMouseUp), (.otherMouseDown, .otherMouseUp),
		]
		mouse(down ? types[Int(button)].0 : types[Int(button)].1, button)
	}

	private func mouse(_ type: CGEventType, _ button: UInt8) {
		let which: CGMouseButton = button == 0 ? .left : button == 1 ? .right : .center
		guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: pointer, mouseButton: which)
		else { return }
		if type != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
		post(event)
	}

	private func scroll(_ dx: Int16, _ dy: Int16, _ at: CGPoint) {
		if at != pointer { move(at) }
		guard
			let event = CGEvent(
				scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -Int32(dy), wheel2: -Int32(dx), wheel3: 0)
		else { return }
		event.location = pointer
		post(event)
	}

	private func key(_ code: CGKeyCode, down: Bool, _ flags: CGEventFlags) {
		guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
		if down { keys.insert(code) } else { keys.remove(code) }
		releaser.holds(buttons: buttons, keys: keys, at: pointer)
		event.flags = event.flags.union(flags)
		post(event)
	}

	/// Types `text`, a few characters at a time.
	private func text(_ text: String) {
		var units: [UniChar] = []
		let flush = { [self] in
			guard !units.isEmpty else { return }
			for down in [true, false] {
				guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
				event.flags = []
				event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
				post(event)
			}
			units = []
			usleep(2_000)
		}
		for character in text {
			if character.isNewline || character == "\t" {
				flush()
				let code = CGKeyCode(character == "\t" ? kVK_Tab : kVK_Return)
				key(code, down: true, [])
				key(code, down: false, [])
				continue
			}
			let next = Array(String(character).utf16)
			// An event takes twenty; a character is never split.
			if units.count + next.count > 20 { flush() }
			units += next
		}
		flush()
	}

	private func letGo() {
		for button in buttons { self.button(button, down: false, clicks: 1, pointer) }
		for code in keys { key(code, down: false, []) }
	}

	private func post(_ event: CGEvent) { postInput(event) }
}

/// Gives `event` to the Mac as its own mouse's or keyboard's.
func postInput(_ event: CGEvent) {
	if let dryRun {
		dryRun(event)
	} else {
		event.post(tap: .cghidEventTap)
	}
}

var isDryRun: Bool { dryRun != nil }

/// For tests: says what would have been posted instead of posting it (`COMPUTER_USE_DRY_INPUT=1`).
private let dryRun: ((CGEvent) -> Void)? = getenv("COMPUTER_USE_DRY_INPUT") == nil
	? nil
	: { event in
		var length = 0
		var units = [UniChar](repeating: 0, count: 40)
		event.keyboardGetUnicodeString(maxStringLength: 40, actualStringLength: &length, unicodeString: &units)
		let isKey = event.type == .keyDown || event.type == .keyUp || event.type == .flagsChanged
		var fields: Fields = [
			"type": Int(event.type.rawValue), "x": Int(event.location.x), "y": Int(event.location.y),
			"clicks": event.getIntegerValueField(.mouseEventClickState),
			"wheel": [
				event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1),
				event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2),
			],
			"flags": Int(event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).rawValue >> 17),
		]
		if isKey {
			fields["key"] = event.getIntegerValueField(.keyboardEventKeycode)
			fields["text"] = String(utf16CodeUnits: units, count: length)
		}
		// To the log: the second process (`release.swift`) has no other way to be heard.
		guard let line = try? JSONSerialization.data(withJSONObject: ["posted": fields], options: .sortedKeys) else { return }
		let text = String(decoding: line, as: UTF8.self) + "\n"
		_ = Darwin.write(STDERR_FILENO, text, text.utf8.count)
	}

private func flags(_ modifiers: UInt8) -> CGEventFlags {
	var flags: CGEventFlags = []
	for (bit, flag) in [(1, .maskShift), (2, .maskControl), (4, .maskAlternate), (8, .maskCommand)]
		as [(UInt8, CGEventFlags)]
	where modifiers & bit != 0 { flags.insert(flag) }
	return flags
}

/// The Mac's keys by their USB HID usage: the place on the keyboard, whatever is printed there.
private let usages: [UInt16: CGKeyCode] = {
	let letters = [
		kVK_ANSI_A, kVK_ANSI_B, kVK_ANSI_C, kVK_ANSI_D, kVK_ANSI_E, kVK_ANSI_F, kVK_ANSI_G, kVK_ANSI_H, kVK_ANSI_I,
		kVK_ANSI_J, kVK_ANSI_K, kVK_ANSI_L, kVK_ANSI_M, kVK_ANSI_N, kVK_ANSI_O, kVK_ANSI_P, kVK_ANSI_Q, kVK_ANSI_R,
		kVK_ANSI_S, kVK_ANSI_T, kVK_ANSI_U, kVK_ANSI_V, kVK_ANSI_W, kVK_ANSI_X, kVK_ANSI_Y, kVK_ANSI_Z,
	]
	let digits = [
		kVK_ANSI_1, kVK_ANSI_2, kVK_ANSI_3, kVK_ANSI_4, kVK_ANSI_5, kVK_ANSI_6, kVK_ANSI_7, kVK_ANSI_8, kVK_ANSI_9,
		kVK_ANSI_0,
	]
	let functions = [
		kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10, kVK_F11, kVK_F12,
	]
	var keys: [Int: Int] = [
		0x28: kVK_Return, 0x29: kVK_Escape, 0x2a: kVK_Delete, 0x2b: kVK_Tab, 0x2c: kVK_Space, 0x2d: kVK_ANSI_Minus,
		0x2e: kVK_ANSI_Equal, 0x2f: kVK_ANSI_LeftBracket, 0x30: kVK_ANSI_RightBracket, 0x31: kVK_ANSI_Backslash,
		0x33: kVK_ANSI_Semicolon, 0x34: kVK_ANSI_Quote, 0x35: kVK_ANSI_Grave, 0x36: kVK_ANSI_Comma,
		0x37: kVK_ANSI_Period, 0x38: kVK_ANSI_Slash, 0x39: kVK_CapsLock, 0x4a: kVK_Home, 0x4b: kVK_PageUp,
		0x4c: kVK_ForwardDelete, 0x4d: kVK_End, 0x4e: kVK_PageDown, 0x4f: kVK_RightArrow, 0x50: kVK_LeftArrow,
		0x51: kVK_DownArrow, 0x52: kVK_UpArrow, 0x58: kVK_ANSI_KeypadEnter, 0x64: kVK_ISO_Section, 0xe0: kVK_Control,
		0xe1: kVK_Shift, 0xe2: kVK_Option, 0xe3: kVK_Command, 0xe4: kVK_RightControl, 0xe5: kVK_RightShift,
		0xe6: kVK_RightOption, 0xe7: kVK_RightCommand,
	]
	for (at, code) in letters.enumerated() { keys[0x04 + at] = code }
	for (at, code) in digits.enumerated() { keys[0x1e + at] = code }
	for (at, code) in functions.enumerated() { keys[0x3a + at] = code }
	return Dictionary(uniqueKeysWithValues: keys.map { (UInt16($0.key), CGKeyCode($0.value)) })
}()
