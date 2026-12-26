// Where the text cursor is on the screen: a viewer with a keyboard over half of its page keeps that place in sight. Only the
// place is told, only to who controls the screen, and only where the app says it.
import ApplicationServices
import Cocoa

/// Asked one after the other, apart from everything else: an app may take its time to answer.
private let asks = DispatchQueue(label: "caret", qos: .utility)

/// The largest field whose middle stands for the cursor in it, in points: in a larger one that says nothing.
private let smallField: CGFloat = 60

final class CaretWatch {
	private let area: CGRect
	private var isAsking = false
	private var last: CGPoint?
	private var turn = 0

	init(over area: CGRect) { self.area = area }

	/// Looks where the cursor is, every sixth time this is called, and calls `changed` on `queue` when it is somewhere else.
	func look(on queue: DispatchQueue, _ changed: @escaping (CGPoint) -> Void) {
		turn += 1
		guard turn % 6 == 0, !isAsking else { return }
		isAsking = true
		asks.async { [weak self] in
			let found = screenLocked() ? nil : caretPlace()
			queue.async {
				guard let self else { return }
				self.isAsking = false
				guard let found, self.area.contains(found) else { return }
				if let last = self.last, hypot(last.x - found.x, last.y - found.y) < 3 { return }
				self.last = found
				changed(found)
			}
		}
	}
}

/// The text cursor's place in the app that gets what is typed, in points of the screen.
private func caretPlace() -> CGPoint? {
	guard let pid = keyboardOwner() ?? frontApp()?.processIdentifier,
		let field = element(application(pid), kAXFocusedUIElementAttribute)
	else { return nil }
	if let range = attribute(field, kAXSelectedTextRangeAttribute), let bounds = bounds(of: range, in: field) {
		return CGPoint(x: bounds.minX, y: bounds.midY)
	}
	guard let role = attribute(field, kAXRoleAttribute) as? String, ["AXTextField", "AXTextArea", "AXComboBox"].contains(role),
		let place = frame(of: field), place.height < smallField, place.height > 0
	else { return nil }
	return CGPoint(x: place.midX, y: place.midY)
}

private func bounds(of range: AnyObject, in field: AXUIElement) -> CGRect? {
	var value: CFTypeRef?
	let name = kAXBoundsForRangeParameterizedAttribute as CFString
	guard AXUIElementCopyParameterizedAttributeValue(field, name, range, &value) == .success, let value,
		CFGetTypeID(value) == AXValueGetTypeID()
	else { return nil }
	var bounds = CGRect.zero
	// Some apps answer with nothing at all in a corner of the screen.
	guard AXValueGetValue(value as! AXValue, .cgRect, &bounds), bounds.height > 0, bounds.origin != .zero else { return nil }
	return bounds
}
