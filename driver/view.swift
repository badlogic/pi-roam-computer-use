// The live view: a display (or one window) as hardware video, for one viewer. ScreenCaptureKit gives a picture only when
// something changed, and says which rectangles did. Each goes out as video at once; where it has been quiet for a moment
// the same rectangles follow as lossless stills, as video smears small coloured text. A viewer that falls behind gets no
// more until it caught up, then the newest picture: nothing piles up. macOS shows its own sign while it captures.
import Cocoa
import ScreenCaptureKit
import VideoToolbox

/// The formats of pictures, as their headers name them.
enum Format: UInt8 {
	case h264 = 1
	case hevc = 2
	case png = 16
}

/// The codecs this Mac's hardware encodes, by the names viewers ask for them.
private let codecs: [String: (format: Format, type: CMVideoCodecType)] = [
	"hevc": (.hevc, kCMVideoCodecType_HEVC), "h264": (.h264, kCMVideoCodecType_H264),
]

/// The streams running, by the id of the request that started each.
private var views: [UInt32: View] = [:]
private let viewsLock = NSLock()

func view(_ id: UInt32) -> View? {
	viewsLock.lock()
	defer { viewsLock.unlock() }
	return views[id]
}

private func setView(_ id: UInt32, _ view: View?) {
	viewsLock.lock()
	views[id] = view
	viewsLock.unlock()
}

/// Ends every stream, whatever is held down let go before this returns.
func endViews() {
	viewsLock.lock()
	let ending = Array(views.values)
	views = [:]
	viewsLock.unlock()
	for view in ending {
		view.stop()
		view.hands.wait()
	}
}

/// The displays, the main one first.
func displays() -> [Fields] {
	NSScreen.screens.compactMap { screen in
		let key = NSDeviceDescriptionKey("NSScreenNumber")
		guard let id = screen.deviceDescription[key] as? CGDirectDisplayID else { return nil }
		let bounds = CGDisplayBounds(id)
		let scale = screen.backingScaleFactor
		return [
			"display": Int(id), "name": screen.localizedName, "width": Int(bounds.width * scale),
			"height": Int(bounds.height * scale), "main": CGDisplayIsMain(id) != 0,
		]
	}
}

/// The `view` request: starts the stream with the request's own id.
func startView(_ id: UInt32, _ request: Request) throws -> Fields {
	try needScreenRecording()
	if screenLocked() { throw Failure("locked", "The screen is locked. Someone at this Mac has to unlock it.") }
	let asked = (request.codecs ?? []).filter { codecs[$0] != nil }
	guard let name = asked.first(where: { hasEncoder(codecs[$0]!.type) }), let codec = codecs[name] else {
		throw Failure("bad_request", "this Mac's hardware encodes none of these codecs: \(asked.joined(separator: ", "))")
	}
	let (filter, area) = try source(request)
	let view = View(id, filter, area, codec.format, codec.type) { try source(request).0 }
	setView(id, view)
	do {
		try view.start(width: request.width ?? 0, height: request.height ?? 0)
	} catch {
		setView(id, nil)
		throw error
	}
	return ["codec": name, "width": view.width, "height": view.height, "displays": displays()]
}

/// Whether this Mac's hardware encodes video of `type`.
private func hasEncoder(_ type: CMVideoCodecType) -> Bool {
	newEncoder(type, width: 640, height: 360).map { VTCompressionSessionInvalidate($0) } != nil
}

/// A hardware encoder. Intel Macs' know no low latency mode: theirs are fast enough without.
private func newEncoder(_ type: CMVideoCodecType, width: Int, height: Int) -> VTCompressionSession? {
	for lowLatency in [true, false] {
		var made: VTCompressionSession?
		var specification: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
		if lowLatency { specification[kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = true }
		let status = VTCompressionSessionCreate(
			allocator: nil, width: Int32(width), height: Int32(height), codecType: type,
			encoderSpecification: specification as CFDictionary, imageBufferAttributes: nil, compressedDataAllocator: nil,
			outputCallback: nil, refcon: nil, compressionSessionOut: &made)
		if status == noErr, let made { return made }
	}
	return nil
}

/// The `unview` request.
func stopView(_ request: Request) -> Fields {
	if let id = request.stream, let view = view(id) {
		view.stop()
		setView(id, nil)
	}
	return [:]
}

/// What a request wants to see, and where that is on the screen, in points.
private func source(_ request: Request) throws -> (SCContentFilter, CGRect) {
	if request.app != nil {
		let window = try target(request).window
		return (SCContentFilter(desktopIndependentWindow: try capturable(window)), window.frame)
	}
	let content = try waitFor {
		try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
	}
	let wanted = request.display.map(CGDirectDisplayID.init) ?? CGMainDisplayID()
	guard let display = content.displays.first(where: { $0.displayID == wanted }) else {
		throw Failure("no_display", "this Mac has no such display now", ["displays": displays()])
	}
	return (SCContentFilter(display: display, excludingWindows: []), CGDisplayBounds(wanted))
}

/// Pictures sent and not drawn yet, before a viewer counts as behind.
private let ahead: UInt32 = 3
/// How long a rectangle is quiet before it is sent sharp.
private let quiet: TimeInterval = 0.25
/// The bit rate: where it starts, and between what it moves with the link.
private let startRate = 12_000_000
private let rates = 600_000...40_000_000

final class View: NSObject, SCStreamOutput, SCStreamDelegate {
	/// Where the picture is on the screen, in points.
	let area: CGRect
	let hands: Hands
	private(set) var width = 0
	private(set) var height = 0
	private let id: UInt32
	private var filter: SCContentFilter
	/// Finds what is captured anew, for a stream that starts over.
	private let findAgain: () throws -> SCContentFilter
	private let format: Format
	private let type: CMVideoCodecType
	private var stream: SCStream?
	private var encoder: VTCompressionSession?
	/// Everything below is touched on this queue only.
	private let queue: DispatchQueue
	private var latest: (picture: CVPixelBuffer, captured: UInt64)?
	/// What changed since the last video picture, and since each place was last sent sharp.
	private var changed: [CGRect] = []
	private var soft = SoftPlaces()
	private var wantsKey = true
	private var sent: UInt32 = 0
	private var drawn: UInt32 = 0
	private var stillsSent: UInt32 = 0
	private var stillsDrawn: UInt32 = 0
	private var sentAt: [UInt32: Date] = [:]
	private var rate = startRate
	private var fastest: TimeInterval = 1
	private var rateChanged = Date()
	private var locked = false
	private var stillTimer: DispatchSourceTimer?
	private var stopped = false

	fileprivate init(
		_ id: UInt32, _ filter: SCContentFilter, _ area: CGRect, _ format: Format, _ type: CMVideoCodecType,
		findAgain: @escaping () throws -> SCContentFilter
	) {
		self.findAgain = findAgain
		self.id = id
		self.filter = filter
		self.area = area
		hands = Hands(over: area)
		self.format = format
		self.type = type
		queue = DispatchQueue(label: "view \(id)", qos: .userInteractive)
		super.init()
	}

	func start(width: Int, height: Int) throws {
		size(width, height)
		try makeEncoder()
		try capture()
		let timer = DispatchSource.makeTimerSource(queue: queue)
		timer.schedule(deadline: .now() + 0.05, repeating: 0.05)
		var turn = 0
		timer.setEventHandler { [weak self] in
			self?.sharpen()
			turn += 1
			if turn % 20 == 0 { self?.watchLock() }
		}
		timer.resume()
		stillTimer = timer
	}

	private func capture() throws {
		let stream = SCStream(filter: filter, configuration: configuration(), delegate: self)
		try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
		try waitFor { try await stream.startCapture() }
		self.stream = stream
	}

	func stop() {
		hands.release()
		stream?.stopCapture { _ in }
		queue.async { [self] in
			stopped = true
			stillTimer?.cancel()
			if let encoder { VTCompressionSessionInvalidate(encoder) }
			encoder = nil
			latest = nil
		}
	}

	/// Tells the viewer when the screen is locked or unlocked. Nothing is done to a locked screen.
	private func watchLock() {
		let now = screenLocked()
		guard now != locked else { return }
		locked = now
		hands.allowed = !now
		output.send(.event, id, ["locked": now])
	}

	/// Takes the size for a viewer of `width` by `height` pixels: an eighth of the full size or more of them.
	private func size(_ width: Int, _ height: Int) {
		let scale = CGFloat(filter.pointPixelScale)
		let full = CGSize(width: area.width * scale, height: area.height * scale)
		let fits = width > 0 && height > 0 ? min(CGFloat(width) / full.width, CGFloat(height) / full.height) : 1
		let part = min(max((fits * 8).rounded(.up) / 8, 0.25), 1)
		// Video wants even sizes.
		self.width = Int(full.width * part) & ~1
		self.height = Int(full.height * part) & ~1
	}

	private func configuration() -> SCStreamConfiguration {
		let configuration = SCStreamConfiguration()
		configuration.width = width
		configuration.height = height
		configuration.pixelFormat = kCVPixelFormatType_32BGRA
		configuration.colorSpaceName = CGColorSpace.sRGB
		configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
		configuration.queueDepth = 6
		configuration.showsCursor = true
		configuration.scalesToFit = true
		configuration.ignoreShadowsSingleWindow = true
		return configuration
	}

	private func makeEncoder() throws {
		if let encoder { VTCompressionSessionInvalidate(encoder) }
		guard let made = newEncoder(type, width: width, height: height) else {
			throw Failure("failed", "this Mac has no hardware encoder for the video")
		}
		let properties: [CFString: Any] = [
			kVTCompressionPropertyKey_RealTime: true,
			kVTCompressionPropertyKey_AllowFrameReordering: false,
			kVTCompressionPropertyKey_ProfileLevel: format == .hevc
				? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel,
			kVTCompressionPropertyKey_ExpectedFrameRate: 60,
			// Key frames come when they are asked for.
			kVTCompressionPropertyKey_MaxKeyFrameInterval: 1_000_000,
			kVTCompressionPropertyKey_AverageBitRate: rate,
			// Stills are sRGB: the video has to say the same, or the two differ in colour where they meet.
			kVTCompressionPropertyKey_ColorPrimaries: kCVImageBufferColorPrimaries_ITU_R_709_2,
			kVTCompressionPropertyKey_TransferFunction: kCVImageBufferTransferFunction_sRGB,
			kVTCompressionPropertyKey_YCbCrMatrix: kCVImageBufferYCbCrMatrix_ITU_R_709_2,
		]
		for (key, value) in properties { VTSessionSetProperty(made, key: key, value: value as CFTypeRef) }
		VTCompressionSessionPrepareToEncodeFrames(made)
		encoder = made
		wantsKey = true
	}

	// MARK: Pictures in

	func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of kind: SCStreamOutputType) {
		guard !stopped, let picture = sample.imageBuffer,
			let about = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
				as? [[SCStreamFrameInfo: Any]])?.first,
			about[.status] as? Int == SCFrameStatus.complete.rawValue,
			// One of the size before a change of it.
			CVPixelBufferGetWidth(picture) == width, CVPixelBufferGetHeight(picture) == height
		else { return }
		let whole = CGRect(x: 0, y: 0, width: width, height: height)
		let rectangles = (about[.dirtyRects] as? [Fields])?.compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
		var dirty = joined((rectangles ?? [whole]).map { $0.integral.intersection(whole) }.filter { !$0.isEmpty })
		if let before = latest { dirty = differing(picture, before.picture, in: dirty) }
		latest = (picture, machMicroseconds(about[.displayTime] as? UInt64))
		changed = joined(changed + dirty)
		encode()
	}

	/// macOS ends the captures of every driver when one of them ends, as they share a name, and sometimes one by itself:
	/// the stream starts over. One that a person stopped in macOS's own menu does not.
	func stream(_ stream: SCStream, didStopWithError error: Error) {
		if (error as? SCStreamError)?.code == .userStopped {
			output.send(.event, id, ["stopped": error.localizedDescription, "byPerson": true])
			return stop()
		}
		DispatchQueue.global(qos: .userInitiated).async { [self] in startOver(error) }
	}

	private func startOver(_ why: Error) {
		for turn in 1...3 {
			usleep(useconds_t(turn) * 300_000)
			if queue.sync(execute: { stopped }) { return }
			do {
				let found = try findAgain()
				queue.sync {
					filter = found
					latest = nil
					wantsKey = true
				}
				return try capture()
			} catch { continue }
		}
		output.send(.event, id, ["stopped": why.localizedDescription])
		// macOS answers a new process where it no longer answers this one: the plugin starts one at the next use.
		usleep(200_000)
		end()
	}

	/// Sends the newest picture as video, unless the viewer is behind or has it already.
	private func encode() {
		guard let encoder, let (picture, captured) = latest, wantsKey || !changed.isEmpty, sent - drawn < ahead else {
			return
		}
		let key = wantsKey
		let rectangles = key ? [CGRect(x: 0, y: 0, width: width, height: height)] : changed
		wantsKey = false
		changed = []
		soft.add(rectangles)
		sent += 1
		let number = sent
		sentAt[number] = Date()
		let options = key ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
		let time = CMTime(value: CMTimeValue(captured), timescale: 1_000_000)
		let status = VTCompressionSessionEncodeFrame(
			encoder, imageBuffer: picture, presentationTimeStamp: time, duration: .invalid, frameProperties: options,
			infoFlagsOut: nil
		) { [weak self, format, id, width, height] status, info, sample in
			guard status == noErr, let sample, let data = annexB(sample, hevc: format == .hevc) else {
				let left = status == noErr && info.contains(.frameDropped) ? rectangles : nil
				self?.queue.async { self?.lost(number, left) }
				return
			}
			let header = pictureHeader(number, captured, width, height, format.rawValue, key: key, rectangles)
			output.send(.video, id, header + data)
		}
		if status != noErr { lost(number, nil) }
	}

	/// A picture the encoder did not give. One it left out to keep its bit rate is made up for by the next, which has
	/// `left` to show too; after a failure the next stands on its own.
	private func lost(_ number: UInt32, _ left: [CGRect]?) {
		drawn = max(drawn, number)
		if let left {
			changed = joined(changed + left)
		} else {
			wantsKey = true
		}
	}

	/// Sends the places sharp that have been quiet for a moment, once the stills before are drawn.
	private func sharpen() {
		encode()
		guard changed.isEmpty, stillsSent == stillsDrawn, let (picture, captured) = latest else { return }
		for rectangle in soft.quiet(for: quiet) {
			guard let data = png(picture, rectangle) else { continue }
			stillsSent += 1
			let header = pictureHeader(
				stillsSent, captured, width, height, Format.png.rawValue, key: true, [rectangle])
			output.send(.still, id, header + data)
		}
	}

	// MARK: What the viewer says

	/// Takes a viewer's feedback: what it drew, what it wants, how large it shows the picture.
	func feedback(_ body: Data) {
		guard body.count >= 18 else { return }
		let video = body.number(0, as: UInt32.self)
		let still = body.number(4, as: UInt32.self)
		let flags = body[body.startIndex + 8]
		let viewer = (Int(body.number(10, as: UInt16.self)), Int(body.number(12, as: UInt16.self)))
		let most = Int(body.number(14, as: UInt32.self)) * 1000
		queue.async { [self] in
			guard !stopped else { return }
			if let at = sentAt[video] { pace(Date().timeIntervalSince(at), most) }
			sentAt = sentAt.filter { $0.key > video }
			drawn = min(sent, max(drawn, video))
			stillsDrawn = min(stillsSent, max(stillsDrawn, still))
			if flags & 1 != 0 {
				wantsKey = true
				// Whatever was on its way is lost to this viewer.
				drawn = sent
				stillsDrawn = stillsSent
			}
			if flags & 2 != 0 { soft.add([CGRect(x: 0, y: 0, width: width, height: height)]) }
			resize(viewer)
			encode()
		}
	}

	private func resize(_ viewer: (width: Int, height: Int)) {
		let before = (width, height)
		size(viewer.width, viewer.height)
		guard before != (width, height) else { return }
		latest = nil
		changed = []
		soft.clear()
		stream?.updateConfiguration(configuration()) { _ in }
		if (try? makeEncoder()) == nil { output.send(.event, id, ["stopped": "the video encoder failed"]) }
	}

	/// Follows the link: a picture that took much longer than the fastest means a queue somewhere, so fewer bits.
	private func pace(_ took: TimeInterval, _ most: Int) {
		fastest = min(fastest * 1.01, took)
		let since = Date().timeIntervalSince(rateChanged)
		var next = rate
		if took > fastest * 1.5 + 0.08, since > 0.4 {
			next = rate * 7 / 10
		} else if took < fastest * 1.3 + 0.03, since > 1 {
			next = rate * 12 / 10
		}
		if most > 0 { next = min(next, most) }
		next = min(max(next, rates.lowerBound), rates.upperBound)
		guard next != rate, let encoder else { return }
		rate = next
		rateChanged = Date()
		VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AverageBitRate, value: rate as CFTypeRef)
	}
}

/// A picture's header: its number, when it was captured, the whole picture's size, its format, and where it is new.
private func pictureHeader(
	_ number: UInt32, _ captured: UInt64, _ width: Int, _ height: Int, _ format: UInt8, key: Bool, _ rectangles: [CGRect]
) -> Data {
	var data = Data(capacity: 20 + rectangles.count * 8)
	append(number, to: &data)
	append(captured, to: &data)
	append(UInt16(width), to: &data)
	append(UInt16(height), to: &data)
	data.append(format)
	data.append(key ? 1 : 0)
	append(UInt16(rectangles.count), to: &data)
	for rectangle in rectangles {
		for side in [rectangle.minX, rectangle.minY, rectangle.width, rectangle.height] { append(UInt16(side), to: &data) }
	}
	return data
}

/// The microseconds of `ticks` of the Mac's clock; now without them.
private func machMicroseconds(_ ticks: UInt64?) -> UInt64 {
	var base = mach_timebase_info_data_t()
	mach_timebase_info(&base)
	return (ticks ?? mach_absolute_time()) * UInt64(base.numer) / UInt64(base.denom) / 1000
}

/// An encoded picture with start codes in place of lengths, a key frame's parameter sets before it.
private func annexB(_ sample: CMSampleBuffer, hevc: Bool) -> Data? {
	guard let block = sample.dataBuffer, let description = sample.formatDescription else { return nil }
	let startCode: [UInt8] = [0, 0, 0, 1]
	var data = Data()
	let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
	let isKey = attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true
	if isKey {
		let get = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex : CMVideoFormatDescriptionGetH264ParameterSetAtIndex
		var count = 0
		_ = get(description, 0, nil, nil, &count, nil)
		for index in 0..<count {
			var bytes: UnsafePointer<UInt8>?
			var size = 0
			guard get(description, index, &bytes, &size, nil, nil) == noErr, let bytes else { return nil }
			data.append(contentsOf: startCode)
			data.append(bytes, count: size)
		}
	}
	guard let units = try? block.dataBytes() else { return nil }
	var at = 0
	while at + 4 <= units.count {
		let size = Int(UInt32(bigEndian: units.number(at, as: UInt32.self, swapped: false)))
		guard at + 4 + size <= units.count else { return nil }
		data.append(contentsOf: startCode)
		data.append(units.subdata(in: units.startIndex + at + 4..<units.startIndex + at + 4 + size))
		at += 4 + size
	}
	return data
}

extension Data {
	/// The number at `offset`, little endian.
	func number<T: FixedWidthInteger>(_ offset: Int, as type: T.Type, swapped: Bool = true) -> T {
		let raw = withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: T.self) }
		return swapped ? T(littleEndian: raw) : raw
	}
}

/// A part of a picture, lossless.
private func png(_ picture: CVPixelBuffer, _ part: CGRect) -> Data? {
	CVPixelBufferLockBaseAddress(picture, .readOnly)
	defer { CVPixelBufferUnlockBaseAddress(picture, .readOnly) }
	guard let base = CVPixelBufferGetBaseAddress(picture) else { return nil }
	let stride = CVPixelBufferGetBytesPerRow(picture)
	let (left, top, width, height) = (Int(part.minX), Int(part.minY), Int(part.width), Int(part.height))
	// Row by row: an image over the picture's own memory would reach past its end at the last row.
	var pixels = Data(capacity: width * height * 4)
	for row in top..<top + height {
		pixels.append((base + row * stride + left * 4).assumingMemoryBound(to: UInt8.self), count: width * 4)
	}
	let info = CGBitmapInfo(rawValue: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue)
	guard let space = CGColorSpace(name: CGColorSpace.sRGB), let source = CGDataProvider(data: pixels as CFData),
		let image = CGImage(
			width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: space,
			bitmapInfo: info, provider: source, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
	else { return nil }
	return try? png(image)
}
