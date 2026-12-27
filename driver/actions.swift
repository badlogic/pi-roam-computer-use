// The actions: each on one app and window, by element where it names one, and guarded (`guard.swift`).
import ApplicationServices
import Cocoa

/// Refuses while a menu is open: the app then waits for the menu and takes nothing else.
private func needNoMenu(_ target: Target) throws {
	if menuIsOpen(target.pid) {
		throw Failure("menu_open", "\(target.name) has a menu open: press one of its items, or close it with close_menu")
	}
}

/// The `press` request: an element's own press, or its context menu; with `menu`, an item of the menu bar.
func press(_ request: Request) throws -> Answer {
	let target = try target(request)
	try needAccessibility()
	if let menu = request.menu {
		return try guarded(target, request) { try perform(kAXPressAction, on: try menuBarItem(menu, target), target) }
	}
	guard namesElement(request) else { throw Failure("bad_request", "name what to press: a label, a role or a ref") }
	let item = try find(request, in: target)
	if menuIsOpen(target.pid), !["MenuItem", "MenuButton"].contains(item.role) { try needNoMenu(target) }
	if item.states.contains("disabled") {
		throw Failure("disabled", "\(item.role) \"\(item.label)\" is disabled", ["element": item.fields(pid: target.pid)])
	}
	let offered = actions(item.element)
	let wanted = request.contextMenu == true ? [kAXShowMenuAction] : [kAXPressAction, kAXPickAction, "AXOpen", kAXConfirmAction]
	guard let action = wanted.first(where: { offered.contains($0) }) else {
		return try guarded(target, request) { try select(item, target, offered) }
	}
	if opensNativeMenu(item, target) || request.contextMenu == true && !isElectron(target.app) {
		try needMayDisturb(request, target, "\(item.role) \"\(item.label)\"")
	} else if request.mayDisturb == true, !target.inFront {
		try waitForPause()
	}
	return try guarded(target, request) { try perform(action, on: item, target) }
}

/// Whether pressing `item` is known to open a menu in a window of its own. In Electron only a page's select does: other
/// menus are mostly drawn in the page, and one that is not is noticed as it opens.
private func opensNativeMenu(_ item: Element, _ target: Target) -> Bool {
	guard ["PopUpButton", "MenuButton"].contains(item.role) else { return false }
	if !isElectron(target.app) { return true }
	return elements(item.element, kAXChildrenAttribute).contains {
		attribute($0, kAXRoleAttribute) as? String == kAXMenuItemRole
	}
}

/// Selects an element that has no press of its own: a row of a list, a cell.
private func select(_ item: Element, _ target: Target, _ offered: [String]) throws -> Fields {
	let fields = item.fields(pid: target.pid)
	try goOn(target)
	if AXUIElementSetAttributeValue(item.element, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
		return ["did": "selected", "element": fields]
	}
	let words = offered.isEmpty ? "nothing" : offered.joined(separator: ", ")
	throw Failure("no_action", "\(item.role) \"\(item.label)\" can't be pressed here. It offers \(words).", ["element": fields])
}

private func perform(_ action: String, on item: Element, _ target: Target) throws -> Fields {
	let fields = item.fields(pid: target.pid)
	let did = action == kAXShowMenuAction ? "opened its context menu" : "pressed"
	try goOn(target)
	switch performWatched(action, on: item.element, target) {
	case .success: return ["did": did, "element": fields]
	// An app that answers late took it: it is showing a menu or a dialog.
	case .cannotComplete: return ["did": did, "element": fields, "slow": true]
	case .invalidUIElement: throw Failure("gone", "\(item.role) \"\(item.label)\" is gone. Read the window again.")
	case let error: throw Failure("failed", "\(item.role) \"\(item.label)\" took no press (\(error.rawValue))")
	}
}

/// Why a menu item is off. Most apps switch off what acts on the front window or the selection while they are behind.
private func disabled(_ item: String) -> Failure {
	Failure("disabled", "\(item) is disabled. Apps disable what acts on the front window or its selection in the background.")
}

/// Performs `action` and waits for its end, but no longer than until a menu is open: an app often answers only once its
/// menu has closed again.
private func performWatched(_ action: String, on element: AXUIElement, _ target: Target) -> AXError {
	lastPressed = element
	let done = DispatchSemaphore(value: 0)
	var result = AXError.cannotComplete
	DispatchQueue.global(qos: .userInitiated).async {
		let answer = AXUIElementPerformAction(element, action as CFString)
		result = answer
		done.signal()
	}
	let menuBefore = menuIsOpen(target.pid)
	let deadline = Date(timeIntervalSinceNow: 2)
	while Date() < deadline {
		if done.wait(timeout: .now() + 0.005) == .success { return result }
		if !menuBefore, menuIsOpen(target.pid) { return .success }
	}
	return .cannotComplete
}

/// The item of the menu bar `path` names: `File > Save As…`. No menu opens for it.
private func menuBarItem(_ path: String, _ target: Target) throws -> Element {
	guard let bar = element(application(target.pid), kAXMenuBarAttribute) else {
		throw Failure("no_match", "\(target.name) has no menu bar")
	}
	return try menuItem(path, in: bar, target)
}

/// The item `path` names below `menu`, submenus read without opening them.
func menuItem(_ path: String, in menu: AXUIElement, _ target: Target) throws -> Element {
	var at = menu
	for name in path.split(separator: ">").map({ $0.trimmingCharacters(in: .whitespaces) }) {
		var items = elements(at, kAXChildrenAttribute)
		// A menu's items are in the menu below the item that opens it.
		if let menu = items.first, attribute(menu, kAXRoleAttribute) as? String == kAXMenuRole {
			items = elements(menu, kAXChildrenAttribute)
		}
		let titled = items.map { ($0, attribute($0, kAXTitleAttribute) as? String ?? "") }
		// Three dots are as good as the one character menus use.
		let plain = { (title: String) in title.lowercased().replacingOccurrences(of: "...", with: "…") }
		guard let found = titled.first(where: { plain($0.1) == plain(name) }) else {
			let there = titled.map(\.1).filter { !$0.isEmpty }
			throw Failure("no_match", "\(target.name) has no menu item \(name). There are: \(there.joined(separator: ", ")).")
		}
		at = found.0
	}
	guard let item = single(at, target.window) else { throw Failure("gone", "the menu item is gone") }
	if item.states.contains("disabled") { throw disabled(path) }
	return item
}

/// The menu item a shortcut with Command stands for, if one does: an app in the background takes no shortcuts, but its
/// menu items can be pressed.
private func shortcut(_ chord: String, _ flags: CGEventFlags, _ target: Target) throws -> Element? {
	let key = chord.hasSuffix("+") ? "+" : String(chord.split(separator: "+").last ?? "")
	guard key.count == 1, let bar = element(application(target.pid), kAXMenuBarAttribute) else { return nil }
	// As menus count them: Command goes without saying.
	let modifiers =
		(flags.contains(.maskShift) ? 1 : 0) | (flags.contains(.maskAlternate) ? 2 : 0)
		| (flags.contains(.maskControl) ? 4 : 0)
	// The first menu is the system's own.
	for menu in elements(bar, kAXChildrenAttribute).dropFirst() {
		guard let found = shortcutItem(key.uppercased(), modifiers, in: menu, depth: 0) else { continue }
		guard let item = single(found, target.window) else { return nil }
		if item.states.contains("disabled") { throw disabled("\(item.label) (\(chord))") }
		return item
	}
	return nil
}

private func shortcutItem(_ key: String, _ modifiers: Int, in menu: AXUIElement, depth: Int) -> AXUIElement? {
	for child in elements(menu, kAXChildrenAttribute) {
		if attribute(child, kAXMenuItemCmdCharAttribute) as? String == key,
			attribute(child, kAXMenuItemCmdModifiersAttribute) as? Int == modifiers
		{
			return child
		}
		if depth < 3, let found = shortcutItem(key, modifiers, in: child, depth: depth + 1) { return found }
	}
	return nil
}

/// Roles a person types in.
private let textRoles: Set<String> = ["TextField", "TextArea", "ComboBox", "SearchField"]

/// What takes the keys sent to an app: nothing in a window that was never in front.
private func focused(_ target: Target) -> AXUIElement? {
	element(application(target.pid), kAXFocusedUIElementAttribute)
}

/// Whether a person could type in `element`.
private func takesText(_ element: AXUIElement) -> Bool {
	guard let role = attribute(element, kAXRoleAttribute) as? String else { return false }
	return textRoles.contains(String(role.dropFirst(2)))
}

/// Whether `field` has the focus: itself, or the part of it that takes the keys (a combo box's text field).
private func hasFocus(_ field: AXUIElement, _ target: Target) -> Bool {
	var at = focused(target)
	for _ in 0..<3 {
		guard let element = at else { return false }
		if CFEqual(element, field) { return true }
		at = parent(of: element)
	}
	return false
}

/// Puts the focus into the field a request names, or takes the field that has it. A window that was never in front may
/// not give it: whoever sends keys then asks `hasFocus`.
private func focusField(_ request: Request, _ target: Target) throws -> AXUIElement? {
	guard namesElement(request) else { return focused(target) }
	let item = try find(request, in: target, roles: textRoles)
	try goOn(target)
	guard AXUIElementSetAttributeValue(item.element, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
		throw Failure("failed", "\(item.role) \"\(item.label)\" does not take the focus")
	}
	for _ in 0..<8 where !hasFocus(item.element, target) { usleep(15_000) }
	return item.element
}

/// Puts `text` in place of what `field` holds; answers whether the field took it.
private func setValue(_ text: String, of field: AXUIElement) -> Bool {
	guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success else {
		return false
	}
	for _ in 0..<12 {
		if attribute(field, kAXValueAttribute) as? String ?? "" == text { return true }
		usleep(25_000)
	}
	return false
}

/// Puts `text` where the caret is, without keys: exact (no autocorrection) and at once. Not every field takes it.
private func insert(_ text: String, into field: AXUIElement, before: String?) -> Bool {
	var settable = DarwinBoolean(false)
	guard let before, AXUIElementIsAttributeSettable(field, kAXSelectedTextAttribute as CFString, &settable) == .success,
		settable.boolValue,
		AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, text as CFString) == .success
	else { return false }
	for _ in 0..<8 {
		if let now = attribute(field, kAXValueAttribute) as? String, now != before, now.contains(text) { return true }
		usleep(15_000)
	}
	return false
}

/// The `type` request: text into a field, or into what has the focus; `replace` puts it in place of what is there.
func type(_ request: Request) throws -> Answer {
	guard let text = request.text else { throw Failure("bad_request", "give the text to type") }
	let target = try target(request)
	try needAccessibility()
	try needNoMenu(target)
	return try guarded(target, request) {
		guard let field = try focusField(request, target) else {
			throw Failure("no_focus", "Nothing in \(target.name) has the focus: name the field to type in.")
		}
		try goOn(target)
		let before = attribute(field, kAXValueAttribute) as? String
		let item = { single(field, target.window).map { $0.fields(pid: target.pid) } ?? [:] }
		if request.replace == true {
			if setValue(text, of: field) { return ["did": "replaced", "element": item(), "arrived": "yes"] }
			throw Failure("not_typed", "this field does not let its text be replaced", ["element": item()])
		}
		if insert(text, into: field, before: before) {
			return ["did": "typed", "element": item(), "arrived": "yes"]
		}
		// Keys go to what has the focus: to another field, or to nobody and the Mac beeps for each, where this one has not.
		guard hasFocus(field, target), focused(target).map(takesText) == true else {
			try goOn(target)
			if let before, setValue(before + text, of: field) {
				return ["did": "added at the end", "element": item(), "arrived": "yes"]
			}
			throw noFocus(target)
		}
		guard text.count <= mostKeys else {
			throw Failure(
				"bad_request",
				"This field takes text only as keys, one after the other: at most \(mostKeys) characters at once. Type it in parts.")
		}
		// A form may move the focus on by itself: the rest is not for the next field.
		try sendText(text, target) { hasFocus(field, target) }
		var fields: Fields = ["did": "typed"]
		fields.merge(try arrival(text, in: field, before: before, target)) { _, new in new }
		return fields
	}
}

/// The most characters one request types as keys: about half a minute.
private let mostKeys = 4000

/// Why no key is sent: nothing would take it.
private func noFocus(_ target: Target) -> Failure {
	Failure(
		"no_focus",
		"Nothing in \(target.name) takes keys now, and macOS beeps for a key nobody takes. Name a field to put the focus "
			+ "into. A window that was never in front may take none: use press, or type with replace.")
}

/// Says whether typed text is in its field: waits for it a moment. A field that shows nothing of it fails the request.
private func arrival(_ text: String, in field: AXUIElement, before: String?, _ target: Target) throws -> Fields {
	var now = before
	for _ in 0..<20 {
		now = attribute(field, kAXValueAttribute) as? String
		if now?.contains(text) == true { break }
		usleep(25_000)
	}
	let item = single(field, target.window).map { $0.fields(pid: target.pid) } ?? [:]
	let secret = attribute(field, kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole
	if now == nil || secret || text.contains(where: \.isNewline) || text.contains("\t") {
		return ["element": item, "arrived": "unknown"]
	}
	if now?.contains(text) == true { return ["element": item, "arrived": "yes"] }
	if now == before && !text.isEmpty {
		throw Failure("not_typed", "the text did not arrive: \(target.name) has not taken it", ["element": item])
	}
	return ["element": item, "arrived": "changed"]
}

/// The `key` request: a key with its modifiers, into a field where one is named.
func key(_ request: Request) throws -> Answer {
	guard let chord = request.key else { throw Failure("bad_request", "name a key") }
	let (code, flags) = try parseKey(chord)
	let target = try target(request)
	try needAccessibility()
	let count = min(max(request.count ?? 1, 1), 100)
	if flags.contains(.maskCommand), let item = try shortcut(chord, flags, target) {
		return try guarded(target, request) {
			try focusForKeys(request, target)
			var fields = try perform(kAXPressAction, on: item, target)
			fields["shortcut"] = chord
			return fields
		}
	}
	return try guarded(target, request) {
		try focusForKeys(request, target)
		let menu = menuIsOpen(target.pid)
		let taker = focused(target)
		if taker == nil && !menu { throw noFocus(target) }
		for _ in 0..<count { try sendKey(code, flags, target) }
		var fields: Fields = ["did": "sent \(chord)"]
		if !menu, taker.map(takesText) != true {
			fields["warning"] = "No text field has the focus. If \(target.name) has no use for this key, the Mac beeped."
		}
		// What has the focus now says what the key did.
		if let now = focused(target) {
			fields["focus"] = single(now, target.window)?.fields(pid: target.pid)
			fields["selection"] = selection(now)
		}
		return fields
	}
}

/// Puts the focus into the field a request names, if it names one: keys for it go nowhere else.
private func focusForKeys(_ request: Request, _ target: Target) throws {
	guard namesElement(request), let field = try focusField(request, target) else { return }
	guard hasFocus(field, target) else { throw noFocus(target) }
}

/// Where the caret is in `field`, or what is selected: the first character and how many.
private func selection(_ field: AXUIElement) -> [Int]? {
	guard let value = attribute(field, kAXSelectedTextRangeAttribute), CFGetTypeID(value) == AXValueGetTypeID() else {
		return nil
	}
	var range = CFRange()
	return AXValueGetValue(value as! AXValue, .cfRange, &range) ? [range.location, range.length] : nil
}

/// The middle of what shows of `item` in its window.
private func middle(_ item: Element, _ target: Target) -> CGPoint {
	let shown = item.frame.intersection(CGRect(origin: .zero, size: target.window.frame.size))
	return CGPoint(x: shown.midX, y: shown.midY)
}

private func needInside(_ item: Element, _ target: Target) throws {
	if !item.frame.intersects(CGRect(origin: .zero, size: target.window.frame.size)) {
		throw Failure("scrolled_out", "\(item.role) \"\(item.label)\" is scrolled out of the window: scroll to it first")
	}
	try needOnScreen(target)
}

private func needOnScreen(_ target: Target) throws {
	if !target.window.onScreen {
		throw Failure("not_on_screen", "This window is minimized, or on another desktop than the one shown: a click at a place can't reach it. press and type by element still work where the app names them; else someone has to bring the window to the desktop in front.")
	}
}

/// Where a request points: at its element, or at a point of the window.
private func place(_ request: Request, _ target: Target) throws -> (point: CGPoint, fields: Fields) {
	try needAccessibility()
	if namesElement(request) {
		let item = try find(request, in: target)
		try needInside(item, target)
		return (middle(item, target), ["element": item.fields(pid: target.pid)])
	}
	guard let x = request.x, let y = request.y else {
		throw Failure("bad_request", "say where: an element (label, role or ref), or x and y in the window")
	}
	let point = CGPoint(x: x, y: y)
	guard CGRect(origin: .zero, size: target.window.frame.size).contains(point) else {
		throw Failure("bad_request", "\(x), \(y) is outside the window", ["window": target.window.fields])
	}
	try needOnScreen(target)
	var hit: AXUIElement?
	let frame = target.window.frame
	AXUIElementCopyElementAtPosition(
		application(target.pid), Float(frame.minX + x), Float(frame.minY + y), &hit)
	return (point, hit.flatMap { single($0, target.window) }.map { ["element": $0.fields(pid: target.pid)] } ?? [:])
}

/// What a place is where an app draws what it shows itself: nothing in it has a name.
private let blankRoles: Set<String> = ["Window", "Group", "ScrollArea", "WebArea", "Image", "Unknown"]

/// The `click` request: left or right, once or more. An app may bring its window above others for a click, so the caller
/// has to accept that of an app behind.
func click(_ request: Request) throws -> Answer {
	let target = try target(request)
	guard mayDisturb(request, target) else {
		throw Failure(
			"may_disturb",
			"A click can bring the window above others. Use press, or say mayDisturb: true if that is all right.")
	}
	try needNoMenu(target)
	let (point, fields) = try place(request, target)
	let right = request.button == "right"
	if right, !target.inFront { try waitForPause() }
	// Where the app names nothing at that place only the picture tells whether the click did anything.
	let role = (fields["element"] as? Fields)?["role"] as? String
	let shown = role.map(blankRoles.contains) ?? true ? glance(target) : nil
	return try guarded(target, request) {
		try sendClick(point, target, right: right, count: min(max(request.count ?? 1, 1), 3))
		var fields = fields.merging(["did": right ? "right-clicked" : "clicked"]) { old, _ in old }
		if let shown { fields["pictureChanged"] = changes(target, since: shown) }
		return fields
	}
}

/// The `scroll` request: in points, down and right positive; without a place, in the window's middle.
func scroll(_ request: Request) throws -> Answer {
	var request = request
	let target = try target(request)
	try needNoMenu(target)
	if !namesElement(request), request.x == nil, request.y == nil {
		request.x = target.window.frame.width / 2
		request.y = target.window.frame.height / 2
	}
	let (point, fields) = try place(request, target)
	return try guarded(target, request) {
		try sendScroll(point, target, dx: request.dx ?? 0, dy: request.dy ?? 0)
		return fields.merging(["did": "scrolled"]) { old, _ in old }
	}
}
