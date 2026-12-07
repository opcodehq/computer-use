import AppKit
import CoreImage
import CoreMedia
import ScreenCaptureKit

/// One exact-window capture, independent of accessibility snapshots and input.
/// Holds one encoded frame. A reader that disappears cannot leave capture running.
final class WindowPreview: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let pid: pid_t
    let windowID: CGWindowID
    private let queue = DispatchQueue(label: "com.opcodehq.cu.preview")
    private let lock = NSLock()
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var watchdog: DispatchSourceTimer?
    private var latest: [String: Any]?
    private var sequence = 0
    private var failure: String?
    private var touched = Date()
    private var stopped = false

    init(window: SCWindow) {
        pid = window.owningApplication!.processID
        windowID = window.windowID
        super.init()
    }
    var active: Bool { lock.lock(); defer { lock.unlock() }; return !stopped }
    func start(window: SCWindow) async throws {
        let ratio = min(1, 960 / max(window.frame.width, window.frame.height))
        let configuration = SCStreamConfiguration()
        configuration.width = max(1, Int(window.frame.width * ratio))
        configuration.height = max(1, Int(window.frame.height * ratio))
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 15)
        configuration.queueDepth = 2
        configuration.showsCursor = false
        let capture = SCStream(filter: SCContentFilter(desktopIndependentWindow: window),
                               configuration: configuration, delegate: self)
        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        stream = capture
        try await capture.startCapture()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock(); let idle = Date().timeIntervalSince(self.touched) > 3; self.lock.unlock()
            if idle { self.stop() }
        }
        watchdog = timer
        timer.resume()
    }
    private func read() -> ([String: Any]?, String?, Bool) {
        lock.lock(); defer { lock.unlock() }
        touched = Date()
        return (latest, failure, stopped)
    }
    func next(after: Int) async throws -> [String: Any] {
        for attempt in 0..<150 {
            try Task.checkCancellation()
            let (frame, failure, stopped) = read()
            if let failure { throw DriverFailure(code: "CaptureFailed", message: failure) }
            if stopped { throw DriverFailure(code: "PreviewStopped", message: "Preview subscription expired; subscribe again.") }
            if let frame, ((frame["sequence"] as? Int ?? 0) > after || attempt >= 50) { return frame }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        throw DriverFailure(code: "CaptureFailed", message: "The exact window produced no fresh preview frame.")
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid,
              let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let image = CIImage(cvPixelBuffer: buffer)
        guard let cg = context.createCGImage(image, from: image.extent),
              let data = NSBitmapImageRep(cgImage: cg).representation(using: .jpeg,
                properties: [.compressionFactor: 0.7]), data.count <= 2_000_000 else { return }
        lock.lock(); defer { lock.unlock() }
        guard !stopped else { return }
        sequence += 1
        latest = ["sequence": sequence, "windowId": Int(windowID), "pid": Int(pid),
                  "capturedAt": ISO8601DateFormatter().string(from: Date()),
                  "frame": ["data": data.base64EncodedString(), "mimeType": "image/jpeg",
                            "width": cg.width, "height": cg.height]]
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
