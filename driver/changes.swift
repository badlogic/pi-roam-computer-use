// Which parts of the screen are new. macOS names rectangles that were drawn, often much larger than what differs, so the
// pixels in them are compared; and each place is remembered until it was sent sharp.
import CoreVideo
import Foundation

/// The most rectangles a picture names.
private let mostRectangles = 8

/// The squares pixels are compared in.
private let square = 32

/// The parts of `rectangles` where `new` differs from `old`, a picture of the same size.
func differing(_ new: CVPixelBuffer, _ old: CVPixelBuffer, in rectangles: [CGRect]) -> [CGRect] {
	CVPixelBufferLockBaseAddress(new, .readOnly)
	CVPixelBufferLockBaseAddress(old, .readOnly)
	defer {
		CVPixelBufferUnlockBaseAddress(old, .readOnly)
		CVPixelBufferUnlockBaseAddress(new, .readOnly)
	}
	guard let a = CVPixelBufferGetBaseAddress(new), let b = CVPixelBufferGetBaseAddress(old) else { return rectangles }
	let strideA = CVPixelBufferGetBytesPerRow(new)
	let strideB = CVPixelBufferGetBytesPerRow(old)
	var found: [CGRect] = []
	for rectangle in rectangles {
		let (left, top) = (Int(rectangle.minX), Int(rectangle.minY))
		let (right, bottom) = (Int(rectangle.maxX), Int(rectangle.maxY))
		for y in stride(from: top, to: bottom, by: square) {
			let rows = min(square, bottom - y)
			var run: CGRect?
			for x in stride(from: left, to: right, by: square) {
				let columns = min(square, right - x)
				let differs = (0..<rows).contains { row in
					memcmp(a + (y + row) * strideA + x * 4, b + (y + row) * strideB + x * 4, columns * 4) != 0
				}
				if differs {
					let here = CGRect(x: x, y: y, width: columns, height: rows)
					run = run?.union(here) ?? here
				} else if let done = run {
					found.append(done)
					run = nil
				}
			}
			if let run { found.append(run) }
		}
	}
	return joined(stacked(found))
}

/// Runs of squares of the same width right below each other as one rectangle.
private func stacked(_ runs: [CGRect]) -> [CGRect] {
	var stacks: [CGRect] = []
	for run in runs {
		if let at = stacks.lastIndex(where: { $0.minX == run.minX && $0.width == run.width && $0.maxY == run.minY }) {
			stacks[at] = stacks[at].union(run)
		} else {
			stacks.append(run)
		}
	}
	return stacks
}

/// `rectangles` as a few that hold them all: two become one where that adds little, and until there are few enough.
func joined(_ rectangles: [CGRect]) -> [CGRect] {
	var left = rectangles
	// Many at once: neighbours first, or weighing each against each would take longer than the picture.
	while left.count > 48 {
		left = stride(from: 0, to: left.count, by: 2).map { at in
			at + 1 < left.count ? left[at].union(left[at + 1]) : left[at]
		}
	}
	while left.count > 1 {
		var best = (extra: CGFloat.infinity, a: 0, b: 0)
		for a in 0..<left.count - 1 {
			for b in a + 1..<left.count {
				let extra = left[a].union(left[b]).area - left[a].area - left[b].area + left[a].intersection(left[b]).area
				if extra < best.extra { best = (extra, a, b) }
			}
		}
		guard best.extra <= 4096 || left.count > mostRectangles else { break }
		left[best.a] = left[best.a].union(left[best.b])
		left.remove(at: best.b)
	}
	return left
}

extension CGRect {
	fileprivate var area: CGFloat { isNull ? 0 : width * height }

	/// What is left of it without `other`: at most four rectangles.
	fileprivate func without(_ other: CGRect) -> [CGRect] {
		let cut = intersection(other)
		if cut.isEmpty { return [self] }
		return [
			CGRect(x: minX, y: minY, width: width, height: cut.minY - minY),
			CGRect(x: minX, y: cut.maxY, width: width, height: maxY - cut.maxY),
			CGRect(x: minX, y: cut.minY, width: cut.minX - minX, height: cut.height),
			CGRect(x: cut.maxX, y: cut.minY, width: maxX - cut.maxX, height: cut.height),
		].filter { !$0.isEmpty }
	}
}

/// The places last sent as video, each with when it last changed.
struct SoftPlaces {
	private var places: [(place: CGRect, at: Date)] = []

	/// Notes that `rectangles` changed now.
	mutating func add(_ rectangles: [CGRect]) {
		let now = Date()
		for rectangle in rectangles {
			places = places.flatMap { old in old.place.without(rectangle).map { ($0, old.at) } }
			places.append((rectangle, now))
		}
		guard places.count > 64 else { return }
		// Too scattered to keep apart: they wait for the last of them.
		let latest = places.map(\.at).max() ?? now
		places = joined(places.map(\.place)).map { ($0, latest) }
	}

	/// Takes a place that has been quiet for `time`, no more than `most` pixels of it; the rest stays, as quiet as it was.
	mutating func quiet(for time: TimeInterval, most: Int) -> CGRect? {
		let now = Date()
		guard let at = places.firstIndex(where: { now.timeIntervalSince($0.at) >= time }) else { return nil }
		let (whole, since) = places.remove(at: at)
		// Rows as wide as it is, or a piece of one where it is wide.
		// No more rows than it has: a low one is wide in one piece.
		let rows = min(max(square, most / Int(whole.width) / square * square), max(square, Int(whole.height)))
		let columns = max(square, most / rows / square * square)
		let piece = CGRect(
			x: whole.minX, y: whole.minY, width: min(whole.width, CGFloat(columns)), height: min(whole.height, CGFloat(rows)))
		places.insert(contentsOf: whole.without(piece).map { ($0, since) }, at: at)
		return piece
	}

	mutating func clear() { places = [] }
}
