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

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(
	contentRect: NSRect(x: 200, y: 200, width: 300, height: 170), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "The driver's test"
let (field, short, next) = (Keys("Keys", at: 130), Keys("Short", at: 90, most: 5), Keys("Next", at: 50))
short.following = next
let colours = NSPopUpButton(frame: NSRect(x: 10, y: 10, width: 120, height: 28), pullsDown: false)
colours.addItems(withTitles: ["Red", "Green", "Blue"])
colours.setAccessibilityLabel("Colour")
for view in [field, short, next, colours] as [NSView] { window.contentView!.addSubview(view) }
window.makeFirstResponder(field)
window.orderBack(nil)
// Whoever started it is gone: so is it.
DispatchQueue.global().async {
	while readLine() != nil {}
	exit(0)
}
app.run()
