// The line to a viewer, as its answers show it: how long the way there and back takes, how much goes through, and so how
// much may be under way. More than the line carries only waits somewhere on it, and everything after it with it.
import Foundation

struct Line {
	/// A picture or still under way: when it left (a picture that is still being encoded has no size yet).
	private struct Item {
		var at: Date
		var bytes = 0
	}

	/// What the line carries, in bits a second: where it starts, and between what it moves.
	private static let speeds = 750_000.0...50_000_000
	private var carries = 15_000_000.0
	private var videos: [UInt32: Item] = [:]
	private var stills: [UInt32: Item] = [:]
	/// When something was drawn last.
	private var drew = Date.distantPast
	/// The shortest way there and back of late, by halves of twice `memory`.
	private var fastest: (now: TimeInterval, before: TimeInterval, since: Date) = (1, 1, Date())

	/// How long the shortest way counts: a line may get longer.
	private static let memory: TimeInterval = 5
	/// How long something may wait at the line's slowest place: for more the encoder makes less.
	private static let waits: TimeInterval = 0.04

	private var shortest: TimeInterval { min(fastest.now, fastest.before) }
	private func bytes(_ items: [UInt32: Item]) -> Int { items.values.reduce(0) { $0 + $1.bytes } }
	/// What the line holds, and a little that waits.
	private var holds: Int { Int(carries / 8 * (min(shortest, 0.4) + Line.waits)) }

	/// The encoder's bit rate: a little less than the line carries, so that what waits gets through.
	var rate: Int { Int(min(max(carries * 0.8, 600_000), 20_000_000)) }

	/// Whether another picture may go: as many as the line is long at 60 a second, as long as they are no more than it holds.
	var takesPicture: Bool {
		let most = min(max(3, Int(min(shortest, 0.2) * 60) + 2), 12)
		return videos.count < 2 || (videos.count < most && bytes(videos) < holds)
	}

	/// Whether a still may go: they are for quiet moments, and what comes next must not wait behind them.
	var takesStill: Bool { videos.isEmpty && bytes(stills) < holds }

	mutating func encodes(_ number: UInt32) { videos[number] = Item(at: Date()) }
	mutating func sendsVideo(_ number: UInt32, _ bytes: Int) {
		if videos[number] != nil { videos[number] = Item(at: Date(), bytes: bytes) }
	}
	mutating func sendsStill(_ number: UInt32, _ bytes: Int) { stills[number] = Item(at: Date(), bytes: bytes) }

	/// Everything up to `video` and `still` was drawn, heard at `now`. Answers whether the bit rate is another now.
	mutating func drew(video: UInt32, still: UInt32, at now: Date) -> Bool {
		let before = rate
		let there = videos.filter { $0.key <= video && $0.value.bytes > 0 }.map(\.value) + stills.filter { $0.key <= still }.map(\.value)
		videos = videos.filter { $0.key > video }
		stills = stills.filter { $0.key > still }
		guard let first = there.map(\.at).min(), let last = there.map(\.at).max() else { return false }
		let time = max(now.timeIntervalSince(last), 0.001)
		if now.timeIntervalSince(fastest.since) > Line.memory { fastest = (time, fastest.now, now) }
		fastest.now = min(fastest.now, time)
		// It was on the line alone from when it got there, or from when what was before it was through.
		let began = max(first.addingTimeInterval(shortest), drew)
		drew = now
		learn(there.reduce(0) { $0 + $1.bytes }, in: max(now.timeIntervalSince(began), 0.001))
		return rate != before
	}

	/// What is under way will never be answered.
	mutating func forget() {
		videos = [:]
		stills = [:]
	}

	/// Picture `number` never left.
	mutating func lost(_ number: UInt32) { videos[number] = nil }

	/// `bytes` took `time` to go through: that is what the line carries, unless they were so few that the time is the
	/// viewer's own.
	private mutating func learn(_ bytes: Int, in time: TimeInterval) {
		guard bytes > 8_000 else { return }
		let speed = Double(bytes) * 8 / time
		guard speed > carries || time > 0.025 else { return }
		carries = min(max((carries + speed) / 2, Line.speeds.lowerBound), Line.speeds.upperBound)
	}
}

/// What all views of this driver together may send, whatever their lines carry: a connection may end one that sends too much
/// for long, and with it everything else that goes over it. A picture that may not go now is not kept: the newest goes once
/// one may.
final class Budget {
	/// The bytes a second, and the most that is saved up while nothing goes.
	private static let perSecond = Double(3 << 20)
	private static let saved = Double(1 << 20)

	private let lock = NSLock()
	/// The bytes that may go now. The last picture may be larger: that is made up for before the next.
	private var left = Budget.saved
	/// When it was looked at last, by a clock nobody sets.
	private var at = ProcessInfo.processInfo.systemUptime

	private func look() -> Double {
		let now = ProcessInfo.processInfo.systemUptime
		left = min(left + (now - at) * Budget.perSecond, Budget.saved)
		at = now
		return left
	}

	var takesPicture: Bool {
		lock.lock()
		defer { lock.unlock() }
		return look() > 0
	}

	/// Stills leave half of it for what moves.
	var takesStill: Bool {
		lock.lock()
		defer { lock.unlock() }
		return look() > Budget.saved / 2
	}

	func sends(_ bytes: Int) {
		lock.lock()
		defer { lock.unlock() }
		_ = look()
		left -= Double(bytes)
	}
}

let budget = Budget()
