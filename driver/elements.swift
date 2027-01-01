// The elements of a window, from the app's accessibility tree: read in one bounded walk, named by short references that
// stay the same while the element lives, found by label and role.
import ApplicationServices
import Cocoa

/// How long an app may take to answer one question. An app that shows a dialog or a menu can keep a caller waiting.
private let answerTime: Float = 2

func application(_ pid: pid_t) -> AXUIElement {
	let app = AXUIElementCreateApplication(pid)
	AXUIElementSetMessagingTimeout(app, answerTime)
	return app
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
	var value: AnyObject?
	return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func element(_ owner: AXUIElement, _ name: String) -> AXUIElement? { asElement(attribute(owner, name)) }

func elements(_ owner: AXUIElement, _ name: String) -> [AXUIElement] {
	attribute(owner, name) as? [AXUIElement] ?? []
}

private func asElement(_ value: AnyObject?) -> AXUIElement? {
	guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
	return (value as! AXUIElement)
}

func parent(of element: AXUIElement) -> AXUIElement? { asElement(attribute(element, kAXParentAttribute)) }

func frame(of element: AXUIElement) -> CGRect? {
	rectangle(attribute(element, kAXPositionAttribute), attribute(element, kAXSizeAttribute))
}

private func rectangle(_ position: AnyObject?, _ size: AnyObject?) -> CGRect? {
	guard let position, let size, CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
	else { return nil }
	var origin = CGPoint.zero
	var extent = CGSize.zero
	guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent)
	else { return nil }
	return CGRect(origin: origin, size: extent)
}

func actions(_ element: AXUIElement) -> [String] {
	var names: CFArray?
	return AXUIElementCopyActionNames(element, &names) == .success ? names as? [String] ?? [] : []
}

/// The most characters of a value an answer gives: its beginning. What shows of a longer one is said besides (`texts.swift`).
let mostOfValue = 500

/// An element as one read found it. `frame` is in its window's points.
struct Element {
	let element: AXUIElement
	let role: String
	var label: String
	let value: String
	let frame: CGRect
	let states: [String]

	/// The fields an answer gives, those that say nothing left out.
	func fields(pid: pid_t) -> Fields {
		var fields: Fields = ["ref": References.of(element, pid: pid), "role": role, "at": numbers(frame)]
		if !label.isEmpty { fields["label"] = String(label.prefix(300)) }
		if !value.isEmpty && value != label {
			fields["value"] = String(value.prefix(mostOfValue))
			if value.count > mostOfValue { fields["valueLength"] = value.count }
		}
		if !states.isEmpty { fields["states"] = states }
		return fields
	}
	var says: Bool { role != "Group" && role != "Unknown" || !label.isEmpty }
}

/// The names given to elements, `e1`, `e2`, …: an element keeps its name while the driver runs.
enum References {
	private struct Key: Hashable {
		let element: AXUIElement
		static func == (a: Key, b: Key) -> Bool { CFEqual(a.element, b.element) }
		func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
	}
	private static var names: [Key: String] = [:]
	private static var elements: [String: (element: AXUIElement, pid: pid_t)] = [:]
	private static var last = 0
	/// More than any window shows. Past it the older half is forgotten, and reads as gone.
	private static let most = 20_000

	static func of(_ element: AXUIElement, pid: pid_t) -> String {
		if let name = names[Key(element: element)] { return name }
		if names.count >= most {
			let from = last - most / 2
			names = names.filter { Int($0.value.dropFirst())! > from }
			elements = elements.filter { Int($0.key.dropFirst())! > from }
		}
		last += 1
		let name = "e\(last)"
		names[Key(element: element)] = name
		elements[name] = (element, pid)
		return name
	}

	static func find(_ name: String, pid: pid_t) -> AXUIElement? {
		guard let found = elements[name], found.pid == pid else { return nil }
		return found.element
	}
}

/// What a walk reads of each element, in one question to the app.
private let attributes = [
	kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute,
	kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute,
	kAXSelectedAttribute, kAXExpandedAttribute, kAXTitleUIElementAttribute, kAXChildrenAttribute,
]

/// Roles whose elements a person presses, picks or types in.
let usableRoles: Set<String> = [
	"Button", "MenuItem", "MenuButton", "MenuBarItem", "PopUpButton", "RadioButton", "CheckBox", "Link", "Tab", "TextField",
	"TextArea", "ComboBox", "Slider", "Incrementor", "DisclosureTriangle", "Row", "Cell", "Switch", "SearchField",
	"ColorWell", "DockItem", "Image",
]

private let foldingRoles: Set<String> = ["DisclosureTriangle", "PopUpButton", "ComboBox", "Row", "MenuButton"]

/// A walk over one window: bounded in elements, depth and time.
struct Walk {
	private(set) var found: [Element] = []
	/// Elements outside the window, left out with what is in them.
	private(set) var outside = 0
	/// Whether a bound ended it.
	private(set) var cut = false
	private var seen = 0
	private let origin: CGPoint
	private let visible: CGRect?
	private let deadline = Date(timeIntervalSinceNow: 8)
	private static let mostElements = 20_000
	private static let mostDepth = 100

	/// Walks `window`; with `offscreen`, also what is scrolled out of it.
	init(_ window: Window, offscreen: Bool) {
		origin = window.frame.origin
		visible = offscreen ? nil : CGRect(origin: .zero, size: window.frame.size)
		if let element = window.element { visit(element, 0) }
	}

	/// Walks the menus app `pid` has open: they belong to the app, not to its window.
	init(menusOf pid: pid_t, window: Window) {
		origin = window.frame.origin
		visible = nil
		for menu in openMenus(pid) { visit(menu, 0) }
	}

	/// Visits `element` and what is in it; answers the texts directly in it, for an element without a label of its own.
	@discardableResult
	private mutating func visit(_ element: AXUIElement, _ depth: Int, in label: String = "") -> [String] {
		seen += 1
		if seen > Walk.mostElements || depth > Walk.mostDepth || Date() > deadline || requests.stops || screenLockedLately() {
			cut = true
			return []
		}
		guard let (read, children) = read(element) else { return [] }
		var item = read
		if let visible, !item.frame.isEmpty, !item.frame.intersects(visible) {
			outside += 1
			return []
		}
		// A button's text is its label already.
		if item.role == "StaticText", !label.isEmpty, item.value == label || item.label == label { return [] }
		let place = found.count
		if item.says || usableRoles.contains(item.role) { found.append(item) }
		var texts: [String] = []
		var away = 0
		for (at, child) in children.enumerated() {
			// A long list goes on out of sight: only its end is read then, where a page puts its dialogs.
			if away >= 20, at < children.count - 10 {
				outside += 1
				continue
			}
			let before = outside
			texts += visit(child, depth + 1, in: item.label)
			away = outside > before && children.count > 60 ? away + 1 : 0
		}
		if item.label.isEmpty, usableRoles.contains(item.role), !texts.isEmpty {
			item.label = texts.prefix(6).joined(separator: " ")
			found[place] = item
		}
		if item.role == "StaticText" { return [item.value.isEmpty ? item.label : item.value] }
		return item.says && item.role != "Image" ? [] : texts
	}

	private func read(_ element: AXUIElement) -> (Element, [AXUIElement])? {
		var values: CFArray?
		guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &values) == .success,
			let values = values as? [AnyObject], values.count == attributes.count
		else { return nil }
		let text = { (at: Int) in values[at] as? String ?? "" }
		let flag = { (at: Int) in values[at] as? Bool }
		let role = String(text(0).dropFirst(2))
		var label = [text(2), text(3), text(4)].first { !$0.isEmpty } ?? ""
		if label.isEmpty, let title = asElement(values[12]) {
			label = attribute(title, kAXValueAttribute) as? String ?? attribute(title, kAXTitleAttribute) as? String ?? ""
		}
		var states: [String] = []
		if flag(8) == false { states.append("disabled") }
		if flag(9) == true { states.append("focused") }
		if flag(10) == true { states.append("selected") }
		// Electron says "not expanded" of every element: worth saying only of those that open.
		if flag(11) == true { states.append("expanded") }
		if flag(11) == false, foldingRoles.contains(role) { states.append("collapsed") }
		if text(1) == "AXSecureTextField" { states.append("password") }
		let frame = (rectangle(values[6], values[7]) ?? .zero).offsetBy(dx: -origin.x, dy: -origin.y)
		let item = Element(
			element: element, role: role, label: label, value: words(values[5]), frame: frame, states: states)
		return (item, children(of: element, role: role, all: values[13] as? [AXUIElement] ?? []))
	}

	/// What to visit in an element: of a long table, only the rows it shows.
	private func children(of element: AXUIElement, role: String, all: [AXUIElement]) -> [AXUIElement] {
		guard visible != nil, all.count > 50, ["Table", "Outline", "List"].contains(role) else { return all }
		let rows = elements(element, role == "List" ? kAXVisibleChildrenAttribute : kAXVisibleRowsAttribute)
		return rows.isEmpty ? all : rows
	}
}

/// An element's value in words: a text, a number, or nothing.
func words(_ value: AnyObject?) -> String {
	if let text = value as? String { return text }
	if let number = value as? NSNumber { return number.stringValue }
	return ""
}

/// What was pressed last: a native select holds its open menu itself.
var lastPressed: AXUIElement?

/// The menus app `pid` has open, found through what is in the middle of their windows: Electron names them nowhere else.
func openMenus(_ pid: pid_t) -> [AXUIElement] {
	let app = application(pid)
	let found: [AXUIElement] = menuFrames(pid).compactMap { frame in
		var hit: AXUIElement?
		AXUIElementCopyElementAtPosition(app, Float(frame.midX), Float(frame.midY), &hit)
		for _ in 0..<4 {
			guard let element = hit else { return nil }
			if attribute(element, kAXRoleAttribute) as? String == kAXMenuRole { return element }
			hit = parent(of: element)
		}
		return nil
	}
	guard found.isEmpty, let lastPressed else { return found }
	return elements(lastPressed, kAXChildrenAttribute).filter {
		attribute($0, kAXRoleAttribute) as? String == kAXMenuRole
	}
}

func isElectron(_ app: NSRunningApplication) -> Bool {
	guard let bundle = app.bundleURL else { return false }
	return FileManager.default.fileExists(
		atPath: bundle.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
}

/// Browsers of Chrome's family, which say what is in their pages only to an app that asks for all of it.
private let browsers = [
	"com.google.Chrome", "org.chromium.Chromium", "com.microsoft.edgemac", "com.brave.Browser",
	"company.thebrowser.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera",
]

/// Whether an app's windows are drawn by Chrome's engine.
func isChromium(_ app: NSRunningApplication) -> Bool { isBrowser(app) || isElectron(app) }

private func isBrowser(_ app: NSRunningApplication) -> Bool {
	browsers.contains { app.bundleIdentifier?.hasPrefix($0) == true }
}

/// Apps asked already, and those to be told again that nobody listens once the driver ends.
private var asked: Set<pid_t> = []
private var listening: Set<pid_t> = []

/// Electron apps and Chrome's family build the accessibility tree of their pages only when asked. Asks once per app and
/// waits until a page is there.
func openAccessibility(_ target: Target) {
	let isBrowser = isBrowser(target.app)
	guard !asked.contains(target.pid), isBrowser || isElectron(target.app) else { return }
	asked.insert(target.pid)
	let app = application(target.pid)
	if isBrowser {
		if attribute(app, "AXEnhancedUserInterface") as? Bool != true { listening.insert(target.pid) }
		// It answers with an error and does it.
		AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
	} else {
		AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
	}
	guard let window = target.window.element else { return }
	let deadline = Date(timeIntervalSinceNow: 3)
	while Date() < deadline, !hasPage(window, 0) { usleep(50_000) }
}

/// Tells the browsers that nobody listens any more: listening makes them slower.
func closeAccessibility() {
	for pid in listening {
		AXUIElementSetAttributeValue(application(pid), "AXEnhancedUserInterface" as CFString, kCFBooleanFalse)
	}
	listening = []
}

private func hasPage(_ element: AXUIElement, _ depth: Int) -> Bool {
	let children = elements(element, kAXChildrenAttribute)
	if attribute(element, kAXRoleAttribute) as? String == "AXWebArea" { return !children.isEmpty }
	return depth < 25 && children.contains { hasPage($0, depth + 1) }
}

/// What a request's window shows now: its open menus first, then its elements.
func read(_ target: Target, offscreen: Bool = false) throws -> (items: [Element], walk: Walk) {
	try needAccessibility()
	openAccessibility(target)
	guard target.window.element != nil else {
		throw Failure("no_window", "\(target.name) does not say what is in this window. Its screenshot still works.")
	}
	let menus = menuIsOpen(target.pid) ? Walk(menusOf: target.pid, window: target.window).found : []
	let walk = Walk(target.window, offscreen: offscreen)
	return (menus + walk.found, walk)
}

/// The `tree` request: the elements of a window, those whose label or value holds `label` and whose role is `role`.
func tree(_ request: Request) throws -> Fields {
	let target = try target(request)
	let (items, walk) = try read(target, offscreen: request.offscreen ?? false)
	let wanted = request.label?.lowercased()
	let role = request.role?.lowercased()
	let found = items.filter { item in
		(role == nil || item.role.lowercased() == role)
			&& (wanted == nil || item.label.lowercased().contains(wanted!) || item.value.lowercased().contains(wanted!))
	}
	let limit = request.limit ?? 300
	var fields: Fields = [
		"app": target.name, "window": target.window.fields,
		"elements": TextReading(target).fields(of: Array(found.prefix(limit))),
	]
	if found.count > limit { fields["more"] = found.count - limit }
	if walk.outside > 0 { fields["scrolledOut"] = walk.outside }
	if walk.cut { fields["cut"] = true }
	return fields
}

/// Whether a request names an element.
func namesElement(_ request: Request) -> Bool { request.ref != nil || request.label != nil || request.role != nil }

/// The one element a request names, by reference or by label and role: what is shown first, then what is scrolled out.
func find(_ request: Request, in target: Target, roles: Set<String>? = nil) throws -> Element {
	try needAccessibility()
	if let ref = request.ref {
		guard let element = References.find(ref, pid: target.pid), let item = single(element, target.window) else {
			throw Failure("gone", "\(ref) is no longer in \(target.name). Read the window again.")
		}
		return item
	}
	for offscreen in [false, true] {
		let items = try read(target, offscreen: offscreen).items
		let matches = best(items, request, roles)
		if matches.count == 1 { return matches[0] }
		if matches.count > 1 {
			throw Failure(
				"ambiguous", "\(matches.count) elements match \(name(request)). Give the ref of the one you mean.",
				["candidates": matches.prefix(12).map { $0.fields(pid: target.pid) }])
		}
	}
	throw Failure("no_match", "nothing in this window of \(target.name) matches \(name(request))")
}

private func name(_ request: Request) -> String {
	[request.role, request.label.map { "\"\($0)\"" }].compactMap { $0 }.joined(separator: " ")
}

/// The elements that fit a request best: the same label before one that starts with it, before one that holds it.
private func best(_ items: [Element], _ request: Request, _ roles: Set<String>?) -> [Element] {
	let role = request.role?.lowercased()
	let fitting = items.filter { item in
		if let role { return item.role.lowercased() == role }
		return (roles ?? usableRoles).contains(item.role)
	}
	guard let wanted = request.label?.lowercased() else { return fitting }
	let fits: [(String) -> Bool] = [{ $0 == wanted }, { $0.hasPrefix(wanted) }, { $0.contains(wanted) }]
	for fit in fits {
		let matches = fitting.filter { fit($0.label.lowercased()) }
		// A button and the picture in it are one thing to a person.
		let pressed = matches.filter { $0.role != "Image" && $0.role != "Cell" }
		if !matches.isEmpty { return pressed.isEmpty ? matches : pressed }
	}
	return []
}

/// `element` read on its own; nothing when it is gone.
func single(_ element: AXUIElement, _ window: Window) -> Element? {
	guard let role = attribute(element, kAXRoleAttribute) as? String else { return nil }
	let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
		.lazy.compactMap { attribute(element, $0) as? String }.first { !$0.isEmpty }
	let place = (frame(of: element) ?? .zero).offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)
	return Element(
		element: element, role: String(role.dropFirst(2)), label: label ?? "",
		value: words(attribute(element, kAXValueAttribute)), frame: place,
		states: attribute(element, kAXEnabledAttribute) as? Bool == false ? ["disabled"] : [])
}
