// Apps and their windows: found by name, never raised.
import ApplicationServices
import Cocoa

/// A window as the window server knows it, with its accessibility element where the app gives one.
struct Window {
	let id: CGWindowID
	let title: String
	/// In screen points, the origin at the top left.
	let frame: CGRect
	let onScreen: Bool
	var element: AXUIElement?

	var fields: Fields {
		["window": Int(id), "title": title, "at": numbers(frame), "onScreen": onScreen]
	}
}

/// A frame as an answer gives it: x, y, width, height.
func numbers(_ frame: CGRect) -> [Int] {
	// An app says where its elements are: any number at all.
	[frame.minX, frame.minY, frame.width, frame.height].map { $0.isFinite ? Int(min(max($0, -1e9), 1e9).rounded()) : 0 }
}

/// The window layer menus open on.
private let menuLayer = Int(CGWindowLevelForKey(.popUpMenuWindow))

private func windowRows(_ options: CGWindowListOption) -> [Fields] {
	CGWindowListCopyWindowInfo(options.union(.excludeDesktopElements), kCGNullWindowID) as? [Fields] ?? []
}

/// The menus app `pid` has open in windows of their own, by their windows' frames. On another desktop they count as not on
/// screen, and still have the keyboard: that tells them from one an app only keeps.
func menuFrames(_ pid: pid_t) -> [CGRect] {
	let shown = menuFrames(pid, .optionOnScreenOnly)
	return shown.isEmpty && keyboardOwner() == pid ? menuFrames(pid, .optionAll) : shown
}

private func menuFrames(_ pid: pid_t, _ which: CGWindowListOption) -> [CGRect] {
	windowRows(which).compactMap { row in
		guard row[kCGWindowOwnerPID as String] as? pid_t == pid, row[kCGWindowLayer as String] as? Int == menuLayer,
			let bounds = row[kCGWindowBounds as String]
		else { return nil }
		return CGRect(dictionaryRepresentation: bounds as! CFDictionary)
	}
}

func menuIsOpen(_ pid: pid_t) -> Bool { !menuFrames(pid).isEmpty }

/// The ordinary windows on screen, front to back, each with its app.
func windowOrder() -> [(window: CGWindowID, pid: pid_t)] {
	windowRows(.optionOnScreenOnly).compactMap { row in
		guard row[kCGWindowLayer as String] as? Int == 0, let pid = row[kCGWindowOwnerPID as String] as? pid_t,
			let id = row[kCGWindowNumber as String] as? CGWindowID
		else { return nil }
		return (id, pid)
	}
}

/// The ordinary window a click at `point` of the screen would reach.
func windowAt(_ point: CGPoint) -> CGWindowID? {
	windowRows(.optionOnScreenOnly).first { row in
		guard row[kCGWindowLayer as String] as? Int == 0, let bounds = row[kCGWindowBounds as String] else { return false }
		return CGRect(dictionaryRepresentation: bounds as! CFDictionary)?.contains(point) == true
	}?[kCGWindowNumber as String] as? CGWindowID
}

/// Where window `id` is now; nothing once it is closed.
func frameNow(_ id: CGWindowID) -> CGRect? {
	// An array of the bare numbers, not of objects.
	var ids = [UnsafeRawPointer(bitPattern: UInt(id))]
	guard let array = CFArrayCreate(nil, &ids, 1, nil) else { return nil }
	let rows = CGWindowListCreateDescriptionFromArray(array) as? [Fields]
	guard let bounds = rows?.first?[kCGWindowBounds as String] else { return nil }
	return CGRect(dictionaryRepresentation: bounds as! CFDictionary)
}

/// The ordinary windows of every app, those on screen first and front to back.
private func serverWindows() -> [pid_t: [Window]] {
	var windows: [pid_t: [Window]] = [:]
	for row in windowRows(.optionAll) {
		guard row[kCGWindowLayer as String] as? Int == 0, let pid = row[kCGWindowOwnerPID as String] as? pid_t,
			let id = row[kCGWindowNumber as String] as? CGWindowID, let bounds = row[kCGWindowBounds as String],
			let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary), frame.width > 40, frame.height > 40,
			row[kCGWindowAlpha as String] as? Double ?? 1 > 0
		else { continue }
		let title = row[kCGWindowName as String] as? String ?? ""
		let onScreen = row[kCGWindowIsOnscreen as String] as? Bool ?? false
		windows[pid, default: []].append(Window(id: id, title: title, frame: frame, onScreen: onScreen))
	}
	return windows
}

/// The windows of app `pid` that a person can use: those its accessibility names, and any other on screen.
private func usable(_ windows: [Window], of pid: pid_t) -> [Window] {
	// Accessibility can only match windows the server found. Windowless helpers may never answer it.
	guard !windows.isEmpty else { return [] }
	guard AXIsProcessTrusted() else { return windows.filter(\.onScreen) }
	let app = application(pid)
	// Of the windows on other desktops an app lists none, but it still names its main one.
	let elements =
		elements(app, kAXWindowsAttribute)
		+ [kAXMainWindowAttribute, kAXFocusedWindowAttribute].compactMap { element(app, $0) }
	var named: [CGWindowID: AXUIElement] = [:]
	for element in elements {
		var id: CGWindowID = 0
		if Private.windowOf?(element, &id) == .success { named[id] = element }
	}
	return windows.compactMap { window in
		var window = window
		window.element = named[window.id] ?? elements.first { Private.windowOf == nil && frame(of: $0) == window.frame }
		guard window.onScreen || window.element != nil else { return nil }
		guard window.title.isEmpty, let element = window.element else { return window }
		let title = attribute(element, kAXTitleAttribute) as? String ?? ""
		return Window(id: window.id, title: title, frame: window.frame, onScreen: window.onScreen, element: element)
	}
}

/// The running apps: those AppKit lists and every other that has a window. AppKit's own list does not always learn of an app
/// that started after this process, so it is not trusted alone.
private func runningApps() -> [NSRunningApplication] {
	let listed = NSWorkspace.shared.runningApplications
	let known = Set(listed.map(\.processIdentifier))
	let owners = Set(windowRows(.optionAll).compactMap { $0[kCGWindowOwnerPID as String] as? pid_t })
	let others = owners.subtracting(known).sorted().compactMap { NSRunningApplication(processIdentifier: $0) }
	return (listed + others).filter { $0.activationPolicy != .prohibited && !isGone($0) }
}

/// Whether `app` has ended: asked of the system, as AppKit may not have heard of it.
func isGone(_ app: NSRunningApplication) -> Bool {
	app.isTerminated || kill(app.processIdentifier, 0) != 0 && errno == ESRCH
}

/// The running apps with a window or a place in the Dock, or the one named, each with its windows.
func apps(_ request: Request) throws -> Fields {
	let windows = serverWindows()
	let front = frontApp()?.processIdentifier
	let named = try request.app.map { [try app(named: $0)] }
	let rows = try (named ?? runningApps()).compactMap { app -> Fields? in
		if requests.stops { throw stopped() }
		let pid = app.processIdentifier
		let own = usable(windows[pid] ?? [], of: pid)
		if named == nil, own.isEmpty, app.activationPolicy != .regular { return nil }
		return [
			"app": app.localizedName ?? "", "bundle": app.bundleIdentifier ?? "", "pid": Int(pid),
			"inFront": pid == front, "windows": own.map(\.fields),
		]
	}
	return ["apps": rows]
}

/// The running app `name` names: a bundle id, a name or a process id, in any case.
func app(named name: String) throws -> NSRunningApplication {
	let wanted = name.lowercased()
	let running = runningApps()
	let found = running.filter {
		$0.bundleIdentifier?.lowercased() == wanted || $0.localizedName?.lowercased() == wanted
			|| String($0.processIdentifier) == wanted
	}
	// Of two copies, the one people see.
	if let app = found.first(where: { $0.activationPolicy == .regular }) ?? found.first { return app }
	let open = running.filter { $0.activationPolicy == .regular }.compactMap(\.localizedName).sorted()
	throw Failure("no_app", "\(name) is not running. Running: \(open.joined(separator: ", ")).")
}

/// What an action works on: an app and one of its windows.
struct Target {
	let app: NSRunningApplication
	let window: Window
	var pid: pid_t { app.processIdentifier }
	var name: String { app.localizedName ?? app.bundleIdentifier ?? String(pid) }
	/// Whether the person at this Mac has it in front now.
	var inFront: Bool { frontApp()?.processIdentifier == pid }
}

/// The app and window a request names: without `window`, the one the app itself takes as its main window.
func target(_ request: Request) throws -> Target {
	guard let name = request.app else { throw Failure("bad_request", "name an app: its bundle id or its name") }
	let app = try app(named: name)
	let pid = app.processIdentifier
	let windows = usable(serverWindows()[pid] ?? [], of: pid)
	if let wanted = request.window?.text {
		let byTitle = windows.filter { $0.title.lowercased().contains(wanted.lowercased()) }
		guard let window = windows.first(where: { String($0.id) == wanted }) ?? byTitle.first else {
			throw Failure("no_window", "\(name) has no window \(wanted)", ["windows": windows.map(\.fields)])
		}
		return Target(app: app, window: window)
	}
	let main = [kAXFocusedWindowAttribute, kAXMainWindowAttribute].lazy
		.compactMap { element(application(pid), $0) }
		.compactMap { chosen in windows.first { $0.element.map { CFEqual($0, chosen) } ?? false } }
		.first
	guard let window = main ?? windows.first(where: \.onScreen) ?? windows.first else {
		throw Failure("no_window", "\(name) has no window on this desktop")
	}
	return Target(app: app, window: window)
}
