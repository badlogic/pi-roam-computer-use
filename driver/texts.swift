// What a reader of a window is told of its texts beyond the beginning of each: of a long one the part in view, and what is
// selected. Asked only of the elements that are answered, a question or two each.
import ApplicationServices
import Cocoa

/// The most characters of a part in view, and of a selection. A terminal of 120 by 30 has room.
private let mostShown = 2_000

/// How long the places of characters may be asked for in one answer: what is left then is said to be unknown.
private let placesTime: TimeInterval = 0.5

/// The longest text of Chrome's engine whose characters are asked for their places: on Windows the same engine takes the
/// square of the length for it, and the whole browser stands still meanwhile.
private let mostInChromium = 4_000

/// Programs whose long texts are a terminal's: where nobody says what is in view, it is most likely the end.
private let terminals: Set<String> = [
	"com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.github.wez.wezterm", "net.kovidgoyal.kitty",
	"org.alacritty", "dev.warp.Warp-Stable", "co.zeit.hyper", "org.tabby",
]

/// A part of a text as it is found: its words, and where it begins in the whole, as far as that is known.
private struct Part {
	let text: String
	var from: Int?
}

/// What is known of the part of a text in view.
private enum InView {
	case part(Part)
	/// The element itself is not in view.
	case none
	case unknown
}

/// One reading of a window for an answer.
final class TextReading {
	private let target: Target
	private let deadline = Date(timeIntervalSinceNow: placesTime)

	init(_ target: Target) {
		self.target = target
	}

	/// The fields of `items`, with what their long texts show and what is selected in them.
	func fields(of items: [Element]) -> [Fields] {
		let selections = selections(in: items)
		// Safari's engine says the text of a field again in the field.
		let inFields = Set(items.filter { textRoles.contains($0.role) && $0.value.count > mostOfValue }.map(\.value))
		return items.enumerated().map { at, item in
			var fields = item.fields(pid: target.pid)
			let isAgain = item.role == "StaticText" && inFields.contains(item.value)
			if fields["valueLength"] != nil, !isAgain, !item.states.contains("password") {
				fields.merge(view(of: item)) { _, new in new }
			}
			if let selected = selections[at] {
				fields["selected"] = String(selected.prefix(mostShown))
				if selected.count > mostShown { fields["selectedLength"] = selected.count }
			}
			return fields
		}
	}

	/// What is selected in each of `items`, by its place among them. A page says again what is selected in a field of it.
	private func selections(in items: [Element]) -> [Int: String] {
		var found: [Int: String] = [:]
		for (at, item) in items.enumerated() where !item.states.contains("password") {
			if textRoles.contains(item.role) || item.states.contains("focused") {
				found[at] = attribute(item.element, kAXSelectedTextAttribute) as? String
			} else if item.role == "StaticText", item.value.count > mostOfValue,
				let range = characters(attribute(item.element, kAXSelectedTextRangeAttribute)),
				let words = (item.value as NSString).words(in: range)
			{
				// A page of a PDF: each says what is selected on all of them, and its own part by its place.
				found[at] = words
			}
		}
		for (at, item) in items.enumerated() where item.role == "WebArea" {
			let selected = selectedInPage(item.element)
			found[at] = found.contains { $0.key != at && $0.value == selected } ? nil : selected
		}
		return found.filter { !$0.value.allSatisfy(\.isWhitespace) }
	}

	private func view(of item: Element) -> Fields {
		switch partInView(item) {
		case .none: return [:]
		case .unknown:
			return isTerminal(item) ? ["end": bounded(Part(text: item.value), toEnd: true).text] : ["inViewUnknown": true]
		case .part(let whole):
			let part = bounded(whole, toEnd: whole.text.count > mostShown && isTerminal(item))
			var fields: Fields = ["inView": part.text]
			if let from = part.from { fields["inViewFrom"] = from }
			if whole.text.count > mostShown { fields["inViewLength"] = whole.text.count }
			return fields
		}
	}

	/// Whether `item` is a terminal: by its program, or by what it is called.
	private func isTerminal(_ item: Element) -> Bool {
		if target.app.bundleIdentifier.map(terminals.contains) == true { return true }
		let names = [item.label, attribute(item.element, kAXHelpAttribute) as? String ?? ""]
		return names.contains { $0.localizedCaseInsensitiveContains("terminal") }
	}

	/// The part of `item`'s text that is in view, by what the app says of it, else by where its characters are.
	private func partInView(_ item: Element) -> InView {
		let box = item.frame.intersection(CGRect(origin: .zero, size: target.window.frame.size))
		// A page that ends where the window begins shows less than a point of itself.
		if box.width < 1 || box.height < 1 { return .none }
		let text = item.value as NSString
		if let range = characters(attribute(item.element, kAXVisibleCharacterRangeAttribute)), range.length > 0,
			text.words(in: range) != nil,
			// Chrome and Ghostty call all of a text visible, whatever shows: that says nothing.
			range.location > 0 || range.length < item.value.count
		{
			return .part(part(range, of: text, in: item.element))
		}
		if isChromium(target.app), text.length > mostInChromium { return .unknown }
		let places = Places(text, in: item.element, box.offsetBy(dx: target.window.frame.minX, dy: target.window.frame.minY))
		guard let range = places.inView(until: deadline) else { return .unknown }
		return range.length == 0 ? .none : .part(part(range, of: text, in: item.element))
	}

	/// The words of `range`, as the app gives them: an app may count in another text than the one it gives as a whole.
	private func part(_ range: NSRange, of text: NSString, in element: AXUIElement) -> Part {
		let own = text.substring(with: range)
		var from: Int? = text.substring(to: range.location).count
		guard let said = parameterized(element, kAXStringForRangeParameterizedAttribute, range) as? String, said != own,
			!said.isEmpty
		else { return Part(text: own, from: from) }
		let found = text.range(of: said, options: [.backwards, .literal])
		from = found.location == NSNotFound ? nil : text.substring(to: found.location).count
		return Part(text: said, from: from)
	}
}

/// No more of `part` than an answer gives, its beginning or its end; a terminal fills its lines with blanks, which say nothing.
private func bounded(_ part: Part, toEnd: Bool) -> Part {
	var text = Substring(part.text)
	while let last = text.last, last.isWhitespace { text.removeLast() }
	guard text.count > mostShown else { return Part(text: String(text), from: part.from) }
	guard toEnd else { return Part(text: String(text.prefix(mostShown)), from: part.from) }
	return Part(text: String(text.suffix(mostShown)), from: part.from.map { $0 + text.count - mostShown })
}

/// No line of a long text is that high, in points: a PDF says of each character that it is as high as its page.
private let mostLineHeight: CGFloat = 100

/// The characters of a text that lie in a box on the screen, found by asking where single ones are: about twenty questions.
private struct Places {
	private let text: NSString
	private let element: AXUIElement
	private let box: CGRect

	init(_ text: NSString, in element: AXUIElement, _ box: CGRect) {
		self.text = text
		self.element = element
		self.box = box
	}

	/// The range in the box; none where the app doesn't say where its characters are, or not in time.
	func inView(until deadline: Date) -> NSRange? {
		guard let first = place(0), let last = place(text.length - 1, back: true) else { return nil }
		// Of one line, what lies to the side is out of view; of several, what lies above and below.
		let isLine = first.minY == last.minY
		let isBefore = { (place: CGRect) in isLine ? place.maxX <= box.minX : place.maxY <= box.minY }
		let isAfter = { (place: CGRect) in isLine ? place.minX >= box.maxX : place.minY >= box.maxY }
		/// The first character after `from` that `fits` holds for, as it does for every one after it; looked for near by first.
		let search = { (from: Int, near: Int, fits: (CGRect) -> Bool) -> Int? in
			var (low, high, step) = (from, text.length, near)
			while low < high {
				let middle = min(low + step, (low + high) / 2)
				guard Date() < deadline, !requests.stops, let place = place(middle) else { return nil }
				if fits(place) { (high, step) = (middle, text.length) } else { (low, step) = (middle + 1, step * 2) }
			}
			return low
		}
		guard let from = isBefore(first) ? search(0, text.length, { !isBefore($0) }) : 0,
			let to = isAfter(last) ? search(from, mostShown, isAfter) : text.length
		else { return nil }
		return NSRange(location: from, length: to - from)
	}

	/// Where character `at` is, or the nearest after it that has a place, or before it: a line's end has none.
	private func place(_ at: Int, back: Bool = false) -> CGRect? {
		for step in 0..<8 {
			let index = back ? at - step : at + step
			guard index >= 0, index < text.length else { return nil }
			var place = CGRect.zero
			let said = parameterized(element, kAXBoundsForRangeParameterizedAttribute, NSRange(location: index, length: 1))
			guard let said, CFGetTypeID(said) == AXValueGetTypeID() else { return nil }
			guard AXValueGetValue(said as! AXValue, .cgRect, &place), place.height < mostLineHeight else { return nil }
			if place.height > 0, place.width > 0 { return place }
		}
		return nil
	}
}

/// What is selected in a web page: of a page apps ask by marks in it, not by numbers.
private func selectedInPage(_ page: AXUIElement) -> String? {
	guard let marks = attribute(page, "AXSelectedTextMarkerRange") else { return nil }
	var text: CFTypeRef?
	let name = "AXStringForTextMarkerRange" as CFString
	return AXUIElementCopyParameterizedAttributeValue(page, name, marks, &text) == .success ? text as? String : nil
}

private func parameterized(_ element: AXUIElement, _ name: String, _ range: NSRange) -> AnyObject? {
	var characters = CFRange(location: range.location, length: range.length)
	var value: CFTypeRef?
	guard let asked = AXValueCreate(.cfRange, &characters),
		AXUIElementCopyParameterizedAttributeValue(element, name as CFString, asked, &value) == .success
	else { return nil }
	return value
}

extension NSString {
	/// The words of `range`; none where it is not in the text, as where an app means that there are none.
	fileprivate func words(in range: NSRange) -> String? {
		guard range.location >= 0, range.length >= 0, range.location <= length, range.length <= length - range.location
		else { return nil }
		return substring(with: range)
	}
}

private func characters(_ value: AnyObject?) -> NSRange? {
	guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
	var range = CFRange()
	return AXValueGetValue(value as! AXValue, .cfRange, &range) ? NSRange(location: range.location, length: range.length) : nil
}
