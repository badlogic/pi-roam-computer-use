// The window the macOS driver's tests type and choose in (`mac-driver.test.ts` builds and starts it): behind everything
// else, never active. Its fields take text only as keys, as some apps' do, and say what they hold.
import Cocoa

/// A field that takes keys and shows them, but lets nobody set its text. With `most` it hands the focus on once full.
final class Keys: NSView {
	private let name: String
	private let most: Int
	private var text = ""
	weak var following: Keys?

	init(_ name: String, at y: CGFloat, most: Int = .max) {
		self.name = name
		self.most = most
		super.init(frame: NSRect(x: 10, y: y, width: 280, height: 30))
	}
	required init?(coder: NSCoder) { nil }

	override var acceptsFirstResponder: Bool { true }
	override func keyDown(with event: NSEvent) {
		text += event.characters ?? ""
		if text.count >= most, let following { window?.makeFirstResponder(following) }
	}
	override func isAccessibilityElement() -> Bool { true }
	override func accessibilityRole() -> NSAccessibility.Role? { .textArea }
	override func accessibilityLabel() -> String? { name }
	override func accessibilityValue() -> Any? { text }
	override func isAccessibilityFocused() -> Bool { window?.firstResponder === self }
	override func setAccessibilityFocused(_ focused: Bool) { if focused { window?.makeFirstResponder(self) } }
}

/// A long text of lines 15 points high that says more or less of what shows, as apps do. The window shows four of them.
final class Long: NSView {
	/// What it says of its characters: `all` are in view, as Chrome says of a text area, with their places; the same without
	/// places, as Ghostty does; a part, counted in another text than its value.
	enum Says { case allWithPlaces, all, another }
	private let name: String
	private let says: Says
	private let isSecret: Bool
	private let lines = (1...400).map { "line \($0) of a long text" }
	private let firstShown = 200
	private var text: String { lines.joined(separator: "\n") }

	init(_ name: String, at y: CGFloat, _ says: Says, isSecret: Bool = false) {
		(self.name, self.says, self.isSecret) = (name, says, isSecret)
		super.init(frame: NSRect(x: 310, y: y, width: 280, height: 60))
	}
	required init?(coder: NSCoder) { nil }

	override func isAccessibilityElement() -> Bool { true }
	override func accessibilityRole() -> NSAccessibility.Role? { .textArea }
	override func accessibilitySubrole() -> NSAccessibility.Subrole? { isSecret ? .secureTextField : nil }
	override func accessibilityLabel() -> String? { name }
	override func accessibilityValue() -> Any? { text }
	override func accessibilitySelectedText() -> String? { isSecret ? "a secret" : nil }
	override func accessibilityVisibleCharacterRange() -> NSRange {
		says == .another ? NSRange(location: 0, length: 20) : NSRange(location: 0, length: text.count)
	}
	override func accessibilityString(for range: NSRange) -> String? {
		says == .another ? "line 390 of a long text" : (text as NSString).substring(with: range)
	}
	override func accessibilityFrame(for range: NSRange) -> NSRect {
		guard says == .allWithPlaces, let window else { return .zero }
		let before = (text as NSString).substring(to: range.location).components(separatedBy: "\n")
		let top = frame.maxY - CGFloat(before.count - firstShown) * 15
		return window.convertToScreen(NSRect(x: 310 + CGFloat(before.last!.count) * 7, y: top - 15, width: 7, height: 15))
	}
}

/// A text as AppKit draws it, scrolled, with something selected.
func scrolled(at y: CGFloat) -> NSScrollView {
	let scroll = NSTextView.scrollableTextView()
	scroll.frame = NSRect(x: 310, y: y, width: 280, height: 60)
	let view = scroll.documentView as! NSTextView
	view.string = (1...400).map { "row \($0) of an editor" }.joined(separator: "\n")
	view.setAccessibilityLabel("Editor")
	let words = (view.string as NSString).range(of: "row 300 of an editor")
	view.setSelectedRange(words)
	view.scrollRangeToVisible(words)
	return scroll
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(
	contentRect: NSRect(x: 200, y: 200, width: 600, height: 330), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "The driver's test"
let (field, short, next) = (Keys("Keys", at: 130), Keys("Short", at: 90, most: 5), Keys("Next", at: 50))
short.following = next
let colours = NSPopUpButton(frame: NSRect(x: 10, y: 10, width: 120, height: 28), pullsDown: false)
colours.addItems(withTitles: ["Red", "Green", "Blue"])
colours.setAccessibilityLabel("Colour")
let texts = [
	Long("Everything", at: 10, .allWithPlaces), Long("A terminal", at: 70, .all), Long("No places", at: 130, .all),
	Long("Another text", at: 190, .another), Long("Secret", at: 250, .all, isSecret: true),
]
let editor = scrolled(at: 10)
editor.frame.origin.x = 10
editor.frame.origin.y = 180
for view in [field, short, next, colours, editor] + texts as [NSView] { window.contentView!.addSubview(view) }
window.makeFirstResponder(field)
window.orderBack(nil)
// Whoever started it is gone: so is it.
DispatchQueue.global().async {
	while readLine() != nil {}
	exit(0)
}
app.run()
