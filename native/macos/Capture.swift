import AppKit
import CoreImage
import CoreMedia
import ScreenCaptureKit

/// One exact window, kept capturing so that reading it does not start a stream.
/// The system reports unchanged frames too, so a window that did not change
/// answers at once instead of waiting for a frame that will never come.
final class WindowCapture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let pid: pid_t
    let windowID: CGWindowID
    /// Size in points when capture started. A resized window needs a new capture.
    let size: CGSize
    /// Image pixels per point.
    let scale: CGFloat
    private let queue = DispatchQueue(label: "com.opcodehq.cu.capture")
    private let lock = NSLock()
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var watchdog: DispatchSourceTimer?
    private var latest: CGImage?
    /// Host-clock seconds of the last frame or "unchanged" report.
    private var reported = 0.0
    private var failure: String?
    private var touched = Date()
    private var stopped = false

    static func now() -> Double { CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) }
    /// The largest image the window needs: never more than two pixels per point.
    static func scale(for size: CGSize, maxEdge: Int) -> CGFloat {
        // Never ask for more pixels than the least dense display draws, or the
        // window would fill only part of the image and points would not line up.
        let native = NSScreen.screens.map(\.backingScaleFactor).min() ?? 1
        return min(native, CGFloat(maxEdge) / max(1, max(size.width, size.height)))
    }

    init(window: SCWindow, size: CGSize, maxEdge: Int) {
        pid = window.owningApplication?.processID ?? 0
        windowID = window.windowID
        self.size = size
        scale = Self.scale(for: size, maxEdge: maxEdge)
        super.init()
    }
    var active: Bool { lock.lock(); defer { lock.unlock() }; return !stopped && failure == nil }
    func matches(pid: pid_t, windowID: CGWindowID, size: CGSize, maxEdge: Int) -> Bool {
        self.pid == pid && self.windowID == windowID && self.size == size && scale == Self.scale(for: size, maxEdge: maxEdge)
    }
    func start(window: SCWindow) async throws {
        let configuration = SCStreamConfiguration()
        configuration.width = max(1, Int((size.width * scale).rounded()))
        configuration.height = max(1, Int((size.height * scale).rounded()))
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        configuration.queueDepth = 3
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        configuration.ignoreGlobalClipSingleWindow = true
        let capture = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: configuration, delegate: self)
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        stream = capture
        try await capture.startCapture()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 2, repeating: 2)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock(); let idle = Date().timeIntervalSince(self.touched) > 20; self.lock.unlock()
            if idle { self.stop() }
        }
        watchdog = timer
        timer.resume()
    }
    /// The window as of `after` (host-clock seconds), or the newest frame once
    /// `timeout` passes. `current` says which.
    func image(after: Double, timeout: Double) async throws -> (image: CGImage, current: Bool) {
        let deadline = Self.now() + timeout
        while true {
            try Task.checkCancellation()
            let (frame, seen, failure, stopped) = read()
            if let failure { throw DriverFailure(code: "CaptureFailed", message: failure) }
            if stopped { throw DriverFailure(code: "CaptureFailed", message: "Capture stopped.") }
            if let frame, seen >= after { return (frame, true) }
            if Self.now() >= deadline {
                if let frame { return (frame, false) }
                throw DriverFailure(code: "CaptureFailed", message: "The exact window produced no frame.")
            }
            try await Task.sleep(nanoseconds: 8_000_000)
        }
    }
    private func read() -> (CGImage?, Double, String?, Bool) {
        lock.lock(); defer { lock.unlock() }
        touched = Date()
        return (latest, reported, failure, stopped)
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
        let status = (attachments?.first?[.status] as? Int).flatMap(SCFrameStatus.init(rawValue:))
        let time = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
        let stamp = time.isFinite && time > 0 ? time : Self.now()
        if status == .idle {
            lock.lock(); if latest != nil { reported = max(reported, stamp) }; lock.unlock()
            return
        }
        guard status == nil || status == .complete || status == .started,
              let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let image = CIImage(cvPixelBuffer: buffer)
        guard let cg = context.createCGImage(image, from: image.extent) else { return }
        lock.lock(); defer { lock.unlock() }
        guard !stopped else { return }
        latest = cg
        reported = max(reported, stamp)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock(); failure = error.localizedDescription; lock.unlock()
    }
    func stop() {
        lock.lock()
        guard !stopped else { lock.unlock(); return }
        stopped = true; latest = nil; lock.unlock()
        watchdog?.cancel(); watchdog = nil
        stream?.stopCapture(completionHandler: { _ in })
        stream = nil
    }
    deinit { stop() }
}

extension Driver {
    func closeCapture() { windowCapture?.stop(); windowCapture = nil }

    /// The exact window's current pixels. `after` is a host-clock time the image
    /// must not predate, such as the moment input was sent.
    func capture(pid: pid_t, windowID: CGWindowID, size: CGSize, maxEdge: Int, after: Double? = nil) async throws -> (image: CGImage, scale: CGFloat, current: Bool) {
        guard CGPreflightScreenCaptureAccess() else {
            throw DriverFailure(code: "ScreenRecordingDenied", message: "Enable Screen Recording for Opcode to read this window's pixels.")
        }
        guard #available(macOS 14.0, *) else { throw DriverFailure(code: "UnsupportedPlatform", message: "Capture requires macOS 14 or later.") }
        guard size.width >= 1, size.height >= 1, size.width <= 16384, size.height <= 16384 else {
            throw DriverFailure(code: "UnsupportedSurface", message: "Window geometry unavailable.")
        }
        var started = false
        if windowCapture?.active != true || windowCapture?.matches(pid: pid, windowID: windowID, size: size, maxEdge: maxEdge) != true {
            closeCapture()
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let window = content.windows.first(where: { $0.windowID == windowID && $0.owningApplication?.processID == pid }) else {
                throw DriverFailure(code: "StaleTarget", message: "The window no longer belongs to this app. List windows again.")
            }
            let capture = WindowCapture(window: window, size: size, maxEdge: maxEdge)
            try await capture.start(window: window)
            windowCapture = capture
            started = true
        }
        guard let capture = windowCapture else { throw DriverFailure(code: "CaptureFailed", message: "Capture unavailable.") }
        // A new stream's first frame is already current. Otherwise wait for the
        // system to say what the window shows now; it reports within a frame or two.
        let wanted = started ? 0 : (after ?? WindowCapture.now())
        let frame = try await capture.image(after: wanted, timeout: started ? 2 : 0.25)
        return (frame.image, capture.scale, frame.current)
    }

    static func jpeg(_ image: CGImage, quality: Double = 0.75) -> Data? {
        NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: quality])
    }

    /// Adds the observed window's pixels to an accessibility observation, in the
    /// same coordinate space point actions use. Never fails the observation.
    func attachImage(to result: inout [String: Any], maxEdge: Int) async {
        guard let window = targetWindow, let frame = windowFrame(window), let id = backgroundInput.windowID(window) else {
            result["imageError"] = ["code": "UnsupportedSurface", "message": "Window geometry unavailable."]
            return
        }
        do {
            let captured = try await capture(pid: targetPID, windowID: id, size: frame.size, maxEdge: maxEdge, after: lastInputHost)
            guard let data = Self.jpeg(captured.image), data.count <= 4_000_000 else {
                throw DriverFailure(code: "CaptureFailed", message: "Image encoding failed or exceeds the limit.")
            }
            lastCaptureImage = captured.image
            captureFrame = frame; captureGeneration = generation
            result["image"] = ["data": data.base64EncodedString(), "mimeType": "image/jpeg",
                               "width": captured.image.width, "height": captured.image.height, "current": captured.current]
            result["frame"] = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
            result["imageScale"] = Double(captured.image.width) / Double(frame.width)
        } catch let failure as DriverFailure {
            result["imageError"] = ["code": failure.code, "message": failure.message]
        } catch {
            result["imageError"] = ["code": "CaptureFailed", "message": error.localizedDescription]
        }
    }
}
