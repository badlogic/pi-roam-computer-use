// A display that sleeps: macOS gives no picture of one. Who opens the live view wakes it, as a key or the mouse would, and
// it stays awake while somebody watches. No setting of the Mac is changed, and nothing an agent asks for comes here.
import Cocoa
import IOKit.pwr_mgt

/// What a viewer hears where nothing woke the display.
let displayAsleep = "The display is asleep and could not be woken. Someone at this Mac has to wake it."

/// Whether `display` sleeps.
func isAsleep(_ display: CGDirectDisplayID) -> Bool { CGDisplayIsAsleep(display) != 0 }

/// Wakes `display` if it sleeps, for somebody who wants to see it now, and waits for it a moment. A locked screen is left
/// alone.
func wake(_ display: CGDirectDisplayID) {
	guard isAsleep(display), !screenLocked() else { return }
	var assertion = IOPMAssertionID(0)
	let result = IOPMAssertionDeclareUserActivity(
		"Computer use: someone opens the remote desktop" as CFString, kIOPMUserActiveLocal, &assertion)
	guard result == kIOReturnSuccess else { return }
	let deadline = Date(timeIntervalSinceNow: 3)
	while isAsleep(display), Date() < deadline { usleep(20_000) }
	IOPMAssertionRelease(assertion)
}

/// Keeps the displays awake until it goes, or this process ends.
final class KeepsAwake {
	private let assertion: IOPMAssertionID?

	init() {
		var made = IOPMAssertionID(0)
		let result = IOPMAssertionCreateWithName(
			kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
			"Computer use: someone watches the remote desktop" as CFString, &made)
		assertion = result == kIOReturnSuccess ? made : nil
	}

	deinit {
		if let assertion { IOPMAssertionRelease(assertion) }
	}
}
