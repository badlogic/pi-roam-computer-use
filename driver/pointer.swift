// The computer's own pointer, for a viewer whose fingers move one drawn on their page: where it is, so that theirs begins
// there, and what it looks like over what is under it, as that says where a window can be made larger.
import Cocoa

/// The shapes a viewer draws, by their names: each is one of macOS's own, told by its picture.
private let shapes: [Data: String] = {
	var found: [Data: String] = [:]
	let known: [(String, NSCursor?)] = [
		("text", .iBeam), ("hand", .pointingHand), ("ew", .resizeLeftRight), ("ns", .resizeUpDown),
		("ew", hidden("_windowResizeEastWestCursor")), ("ew", hidden("_windowResizeEastCursor")),
		("ew", hidden("_windowResizeWestCursor")), ("ns", hidden("_windowResizeNorthSouthCursor")),
		("ns", hidden("_windowResizeNorthCursor")), ("ns", hidden("_windowResizeSouthCursor")),
		("nwse", hidden("_windowResizeNorthWestSouthEastCursor")), ("nwse", hidden("_windowResizeNorthWestCursor")),
		("nwse", hidden("_windowResizeSouthEastCursor")), ("nesw", hidden("_windowResizeNorthEastSouthWestCursor")),
		("nesw", hidden("_windowResizeNorthEastCursor")), ("nesw", hidden("_windowResizeSouthWestCursor")),
	]
	for (name, cursor) in known { if let cursor, let look = picture(of: cursor) { found[look] = name } }
	return found
}()

/// A cursor of AppKit's that has no public name; nothing where this macOS lacks it.
private func hidden(_ name: String) -> NSCursor? {
	let selector = Selector((name))
	guard NSCursor.responds(to: selector) else { return nil }
	return NSCursor.perform(selector)?.takeUnretainedValue() as? NSCursor
}

private func picture(of cursor: NSCursor) -> Data? { cursor.image.tiffRepresentation }

final class PointerWatch {
	private let area: CGRect
	private var last: (at: CGPoint, shape: String) = (.zero, "")
	private var turn = 0
	/// The picture looked at last and its name: one is taken apart only when it is another.
	private var seen: (size: NSSize, spot: NSPoint, shape: String)?

	init(over area: CGRect) { self.area = area }

	/// Looks at it, every third time this is called; answers what is new, as an event's fields.
	func look() -> Fields? {
		turn += 1
		guard turn % 3 == 0, let at = CGEvent(source: nil)?.location, area.contains(at) else { return nil }
		let shape = shapeNow()
		let isElsewhere = hypot(at.x - last.at.x, at.y - last.at.y) >= 2
		guard isElsewhere || shape != last.shape else { return nil }
		last = (at, shape)
		let along = { (at: CGFloat, from: CGFloat, length: CGFloat) in Int((at - from) / length * 65535) }
		return [
			"pointer": [along(at.x, area.minX, area.width), along(at.y, area.minY, area.height)], "shape": shape,
		]
	}

	private func shapeNow() -> String {
		guard let cursor = NSCursor.currentSystem else { return "arrow" }
		if let seen, seen.size == cursor.image.size, seen.spot == cursor.hotSpot { return seen.shape }
		let shape = picture(of: cursor).flatMap { shapes[$0] } ?? "arrow"
		seen = (cursor.image.size, cursor.hotSpot, shape)
		return shape
	}
}
