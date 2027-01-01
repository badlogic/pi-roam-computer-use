// The promise of the background: an action leaves the frontmost app, the keyboard, the order of the windows and the
// pointer as they were. All are read before and after; a change nobody at the Mac can have made fails the action, loudly.
// An app in front is worked on like any other: whoever asks for that shares it with who uses it. An action under way stops
// as soon as someone locks the screen or takes the request back (`goOn`, asked before every event and press). A menu takes the
// keyboard while it is open (`popup.swift`).
import Cocoa

/// What must not change.
struct Surroundings {
	let front: NSRunningApplication?
	/// Who gets what is typed; nothing where macOS does not tell.
	let keyboard: pid_t?
	let pointer: CGPoint
	let order: [(window: CGWindowID, pid: pid_t)]

	static func now() -> Surroundings {
		Surroundings(
			front: frontApp(), keyboard: keyboardOwner(),
			pointer: CGEvent(source: nil)?.location ?? .zero, order: windowOrder())
	}

	var fields: Fields {
		[
			"front": front?.localizedName ?? "",
			"keyboard": keyboard.map { NSRunningApplication(processIdentifier: $0)?.localizedName ?? "\($0)" } ?? "unknown",
			"pointer": [Int(pointer.x.rounded()), Int(pointer.y.rounded())],
			"windowOrder": order.prefix(6).map { Int($0.window) },
		]
	}

	/// The windows of other apps above the first window of app `pid`.
	func above(_ pid: pid_t) -> Set<CGWindowID> {
		guard let first = order.firstIndex(where: { $0.pid == pid }) else { return Set(order.map(\.window)) }
		return Set(order[..<first].map(\.window))
	}

	/// Whether app `pid` has a window above one in `later` that was above all of its windows here.
	func raised(_ pid: pid_t, in later: Surroundings) -> Bool {
		let still = above(pid).intersection(later.order.map(\.window))
		return !still.isSubset(of: later.above(pid))
	}
}

/// Seconds since the last `event` of a mouse, a trackpad or a keyboard of this Mac.
func idle(_ event: CGEventType) -> Double {
	CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: event)
}

func lockedMeanwhile() -> Failure {
	Failure("locked", "The screen was locked meanwhile: it stopped where it was, and says nothing of what it saw.")
}

/// Refuses to go on with an action. It is asked before each event, press and change: an action may take seconds, and the
/// screen may be locked meanwhile.
func goOn(_ target: Target) throws {
	if requests.stops { throw stopped() }
	if screenLocked() { throw lockedMeanwhile() }
	if isGone(target.app) { throw Failure("gone", "\(target.name) has ended.") }
	if isDragged(target) { throw dragging(target) }
}

/// For tests: someone drags in every window while this file is there (`COMPUTER_USE_DRAG_FILE`).
private let dragFile = getenv("COMPUTER_USE_DRAG_FILE").map { String(cString: $0) }

/// Whether an action on `target` may do what the person at this Mac notices, a click that raises a window or a menu that takes
/// the keyboard: where the caller accepts it, and where the app is in front of them already.
func mayDisturb(_ request: Request, _ target: Target) -> Bool { request.mayDisturb == true || target.inFront }

/// Whether someone holds a mouse button over the target's window, at the Mac or from afar, though its app is behind: it may be
/// dragged, or dragged onto, without coming to the front. In an app in front that is no reason to wait.
private func isDragged(_ target: Target) -> Bool {
	if target.inFront { return false }
	if let dragFile, access(dragFile, F_OK) == 0 { return true }
	let down = [CGMouseButton.left, .right].contains { CGEventSource.buttonState(.hidSystemState, button: $0) }
	return down && windowAt(CGEvent(source: nil)?.location ?? .zero) == target.window.id
}

private func dragging(_ target: Target) -> Failure {
	Failure("busy", "Someone is dragging in this window of \(target.name): nothing more was done. Try again later.")
}

/// Waits up to a second for a drag in the target's window to end.
private func waitForDrag(_ target: Target) throws {
	let deadline = Date(timeIntervalSinceNow: 1)
	while isDragged(target) {
		if Date() > deadline { throw dragging(target) }
		usleep(20_000)
	}
}

/// How long the effects of an action get before the surroundings are read again.
private let settle: TimeInterval = 0.12

/// Does `act` on `target`, takes what it wants of a menu that opens, and answers what it says with the surroundings before
/// and after.
func guarded(_ target: Target, _ request: Request, _ act: () throws -> Fields) throws -> Answer {
	// Before anything is looked at: what the drag did is not the action's.
	try waitForDrag(target)
	let before = Surroundings.now()
	let wasInFront = before.front?.processIdentifier == target.pid
	let menuBefore = menuIsOpen(target.pid)
	let started = Date()
	let shown = request.see == "changes" ? try snapshot(target) : nil
	var fields = try act()
	if !menuBefore, waitForMenu(target, settle) {
		fields.merge(try popup(target, request, fields)) { _, new in new }
	} else if let choice = request.choose, fields["chose"] == nil {
		fields.merge(try choosePageItem(choice, target)) { _, new in new }
	}
	let after = Surroundings.now()
	fields["surroundings"] = ["before": before.fields, "after": after.fields]
	let touched = personActed(since: started)
	if touched { fields["note"] = "A person used this Mac meanwhile: what changed around may be theirs." }
	// An app in front may order its own windows as it likes.
	if !wasInFront, before.raised(target.pid, in: after) { fields["raised"] = true }
	try check(before, after, target, request, touched: touched, fields)
	return try seen(target, request, shown, fields)
}

/// Fails an action that changed what it must leave alone.
private func check(
	_ before: Surroundings, _ after: Surroundings, _ target: Target, _ request: Request, touched: Bool, _ fields: Fields
) throws {
	// Not a person's doing: whoever moves to an app also brings it to the front.
	if after.keyboard == target.pid, before.keyboard != target.pid, after.front?.processIdentifier != target.pid {
		let front = after.front?.localizedName ?? "the app in front"
		throw Failure(
			"took_keyboard",
			"The action was done, but \(target.name) has the keyboard now: what a person types no longer reaches \(front).",
			fields)
	}
	if touched { return }
	if before.front?.processIdentifier != after.front?.processIdentifier,
		after.front?.processIdentifier == target.pid
	{
		let isBack = before.front.map(givenBack) ?? false
		let front = before.front?.localizedName ?? "the app before"
		// Some apps come to the front for some of what they do, whoever asks: seen for a moment, where the caller accepts that.
		if isBack, request.mayDisturb == true { return }
		throw Failure(
			"took_focus",
			"The action was done, but \(target.name) came to the front with it"
				+ (isBack ? " for a moment: \(front) is in front again. Say mayDisturb: true if that is all right." : "."),
			fields)
	}
	if fields["raised"] != nil, request.mayDisturb != true {
		throw Failure("raised_window", "The action was done, but it brought the window above others.", fields)
	}
	if before.pointer != after.pointer {
		throw Failure("moved_pointer", "The action was done, but the pointer moved with it.", fields)
	}
}

/// Brings `app` to the front again, which another took; whether it is there.
private func givenBack(_ app: NSRunningApplication) -> Bool {
	guard !isGone(app) else { return false }
	AXUIElementSetAttributeValue(
		application(app.processIdentifier), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
	let deadline = Date(timeIntervalSinceNow: 0.6)
	while Date() < deadline {
		if frontApp()?.processIdentifier == app.processIdentifier { return true }
		usleep(20_000)
	}
	return false
}

/// Adds what the caller asked to see of the window after an action.
private func seen(_ target: Target, _ request: Request, _ shown: Snapshot?, _ fields: Fields) throws -> Answer {
	guard request.see != nil else { return Answer(fields) }
	usleep(useconds_t(settle * 1_000_000))
	var fields = fields
	if let shown { fields["changes"] = shown.changes(to: try snapshot(target), target) }
	guard request.see == "screenshot" else { return Answer(fields) }
	// The action may have closed its window; what it did still counts.
	do {
		let picture = try picture(of: target, request)
		fields["screenshot"] = picture.fields
		return Answer(fields, bytes: picture.bytes)
	} catch let failure as Failure {
		fields["screenshotFailed"] = failure.message
		return Answer(fields)
	}
}

/// What a window showed at a time, by element.
struct Snapshot {
	fileprivate let rows: [(ref: String, item: Element)]

	/// What differs in `later`: elements that came, went, or say something else; the first of each.
	func changes(to later: Snapshot, _ target: Target) -> Fields {
		let old = Dictionary(rows.map { ($0.ref, $0.item) }) { first, _ in first }
		let new = Set(later.rows.map(\.ref))
		let came = later.rows.filter { old[$0.ref] == nil }
		let went = rows.filter { !new.contains($0.ref) }
		let changed = later.rows.filter { row in
			guard let before = old[row.ref] else { return false }
			return before.label != row.item.label || before.value != row.item.value || before.states != row.item.states
		}
		var fields: Fields = [:]
		for (name, rows) in [("came", came), ("went", went), ("changed", changed)] {
			let items = rows.prefix(25).map(\.item)
			// What went shows nothing any more.
			fields[name] = name == "went" ? items.map { $0.fields(pid: target.pid) } : TextReading(target).fields(of: items)
			if rows.count > 25 { fields["\(name)More"] = rows.count - 25 }
		}
		return fields
	}
}

private func snapshot(_ target: Target) throws -> Snapshot {
	Snapshot(rows: try read(target).items.filter(\.says).map { (References.of($0.element, pid: target.pid), $0) })
}
