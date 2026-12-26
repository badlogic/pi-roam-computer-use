// What macOS lets the driver do: its permissions and who holds them, and the private functions it needs, looked up at
// run time so that one missing in a macOS version is said, never a crash.
import ApplicationServices
import Cocoa

private let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)

private func symbol<T>(_ name: String, as type: T.Type) -> T? {
	guard let found = dlsym(skyLight, name) ?? dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
	return unsafeBitCast(found, to: type)
}

/// The private functions, each `nil` where this macOS lacks it.
enum Private {
	/// Sends an input event to one process through the window server.
	static let postEvent = symbol("SLEventPostToPid", as: (@convention(c) (pid_t, CGEvent) -> Void).self)
	static let setWindowLocation = symbol(
		"CGEventSetWindowLocation", as: (@convention(c) (CGEvent, CGPoint) -> Void).self)
	/// The window number of an accessibility window.
	static let windowOf = symbol(
		"_AXUIElementGetWindow", as: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
	/// The process that gets what is typed: not always the one in front, as an open menu takes the keyboard.
	static let keyboardProcess = symbol(
		"SLPSGetKeyFocusProcess", as: (@convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32).self)
	/// The process in front, as the window server has it now.
	static let frontProcess = symbol(
		"SLPSGetFrontProcess", as: (@convention(c) (UnsafeMutableRawPointer) -> Int32).self)
	static let processOf = symbol(
		"GetProcessPID", as: (@convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32).self)
	/// Tells of a process, among other things by what its code is recognized.
	static let codeSigning = symbol(
		"csops", as: (@convention(c) (pid_t, UInt32, UnsafeMutableRawPointer, Int) -> Int32).self)
	/// The process macOS asks for permissions in another one's place.
	static let responsible = symbol(
		"responsibility_get_pid_responsible_for_pid", as: (@convention(c) (pid_t) -> pid_t).self)

	static var found: [String: Bool] {
		[
			"SLEventPostToPid": postEvent != nil,
			"CGEventSetWindowLocation": setWindowLocation != nil,
			"SLPSGetKeyFocusProcess": keyboardProcess != nil,
			"SLPSGetFrontProcess": frontProcess != nil,
			"GetProcessPID": processOf != nil,
			"_AXUIElementGetWindow": windowOf != nil,
			"responsibility_get_pid_responsible_for_pid": responsible != nil,
		]
	}
}

/// The process that gets what is typed, where this macOS tells.
func keyboardOwner() -> pid_t? {
	guard let read = Private.keyboardProcess, let processOf = Private.processOf else { return nil }
	var serial: (UInt32, UInt32) = (0, 0)
	// The second argument is not known; it gets room to write.
	var rest: (UInt64, UInt64) = (0, 0)
	var pid: pid_t = 0
	guard read(&serial, &rest) == 0, processOf(&serial, &pid) == 0 else { return nil }
	return pid
}

/// When the lock was looked at last on the requests' queue, and what it was.
private var lookedAtLock = (at: Date.distantPast, isLocked: false)

/// Whether the screen is locked, looked at every 50 ms at most: for a read of thousands of elements.
func screenLockedLately() -> Bool {
	if Date().timeIntervalSince(lookedAtLock.at) > 0.05 { lookedAtLock = (Date(), screenLocked()) }
	return lookedAtLock.isLocked
}

/// By what macOS recognizes the code process `pid` runs, whatever is at its path by now; nothing for unsigned code.
func codeOf(_ pid: pid_t) -> Data? {
	var hash = Data(count: 20)
	// 5: `CS_OPS_CDHASH`.
	let status = hash.withUnsafeMutableBytes { Private.codeSigning?(pid, 5, $0.baseAddress!, 20) }
	return status == 0 ? hash : nil
}

/// The app in front now. The window server is asked: what AppKit says of it comes later, by way of the main thread.
func frontApp() -> NSRunningApplication? {
	var serial: (UInt32, UInt32) = (0, 0)
	var pid: pid_t = 0
	if let read = Private.frontProcess, let processOf = Private.processOf, read(&serial) == 0, processOf(&serial, &pid) == 0,
		let app = NSRunningApplication(processIdentifier: pid)
	{
		return app
	}
	return NSWorkspace.shared.frontmostApplication
}

/// The program that holds the permissions, as System Settings lists it: an app by its name, else the file's name.
func permissionHolder() -> Fields {
	let pid = Private.responsible?(getpid()) ?? getpid()
	var buffer = [CChar](repeating: 0, count: 4096)
	guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return ["name": "unknown", "path": ""] }
	let path = String(cString: buffer)
	// An app's own program: <name>.app/Contents/MacOS/<program>.
	let app = URL(fileURLWithPath: path).deletingLastPathComponent().deletingLastPathComponent()
		.deletingLastPathComponent()
	if app.pathExtension == "app" {
		return ["name": app.deletingPathExtension().lastPathComponent, "path": app.path]
	}
	return ["name": URL(fileURLWithPath: path).lastPathComponent, "path": path]
}

/// For tests: the screen counts as locked while this file is there (`COMPUTER_USE_LOCKED_FILE`). It locks, never unlocks.
private let lockedFile = getenv("COMPUTER_USE_LOCKED_FILE").map { String(cString: $0) }

func screenLocked() -> Bool {
	if let lockedFile, access(lockedFile, F_OK) == 0 { return true }
	guard let session = CGSessionCopyCurrentDictionary() as? Fields else { return true }
	return (session["CGSSessionScreenIsLocked"] as? Bool ?? false) || !(session["kCGSSessionOnConsoleKey"] as? Bool ?? true)
}

/// The permissions, as System Settings > Privacy & Security names them.
private let accessibilityName = "Accessibility"
private let screenRecordingName = "Screen & System Audio Recording"

func status() -> Fields {
	let version = ProcessInfo.processInfo.operatingSystemVersion
	return [
		"system": "macos",
		"osVersion": "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)",
		"permissions": [
			["id": "accessibility", "name": accessibilityName, "granted": AXIsProcessTrusted()],
			["id": "screenRecording", "name": screenRecordingName, "granted": CGPreflightScreenCaptureAccess()],
		],
		"holder": permissionHolder(),
		"locked": screenLocked(),
		"private": Private.found,
	]
}

/// Brings up macOS's own prompts for what is missing, and with `settings` the page of System Settings to grant it on.
/// Granting stays with the person there.
func requestPermissions(settings: Bool) -> Fields {
	let accessibility = AXIsProcessTrusted()
	let screen = CGPreflightScreenCaptureAccess()
	if !accessibility {
		_ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
	}
	if !screen { _ = CGRequestScreenCaptureAccess() }
	if settings, !accessibility || !screen {
		let page = accessibility ? "Privacy_ScreenCapture" : "Privacy_Accessibility"
		NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(page)")!)
	}
	return status()
}

/// Refuses to go on without Accessibility.
func needAccessibility() throws {
	if !AXIsProcessTrusted() { throw missing(accessibilityName) }
}

/// Refuses to go on without Screen Recording.
func needScreenRecording() throws {
	if !CGPreflightScreenCaptureAccess() { throw missing(screenRecordingName) }
}

private func missing(_ permission: String) -> Failure {
	let holder = permissionHolder()["name"] as? String ?? "the program that started this driver"
	return Failure(
		"not_permitted",
		"macOS does not allow this yet. A person at this Mac has to switch on \"\(holder)\" in System Settings > "
			+ "Privacy & Security > \(permission).",
		["permission": permission, "holder": holder])
}
