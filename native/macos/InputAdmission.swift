import AppKit
import ApplicationServices

/// The event-tap callback runs independently of the main actor, so physical
/// Escape can revoke a long native dispatch before its next input event.
final class InputAdmission: @unchecked Sendable {
    static let shared = InputAdmission()
    private let lock = NSLock()
    private var paused = false
    /// A pause outlives this process: replacing or restarting the helper must not
    /// resume input the user interrupted. Lives in the helper's private directory.
    private let pauseMarker = "/tmp/opcode-cu-\(getuid())/input-paused"
    private var monitoring = false
    private var starting = false
    private var tap: CFMachPort?
    private var observers: [NSObjectProtocol] = []
    private let marker: Int64 = 0x4f50434f4445

    private init() {
        var marker = stat()
        paused = lstat(pauseMarker, &marker) == 0
        for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            observers.append(NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in self?.pause() })
        }
        observers.append(DistributedNotificationCenter.default().addObserver(forName: NSNotification.Name("com.apple.screenIsLocked"), object: nil, queue: nil) { [weak self] _ in self?.pause() })
        ensureMonitoring()
    }
    /// Permission can be granted after this helper starts. Status checks may
    /// start the listener once, without granting access or resuming input.
    private func ensureMonitoring() {
        guard CGPreflightListenEventAccess() else { return }
        lock.lock()
        guard tap == nil && !starting else { lock.unlock(); return }
        starting = true
        lock.unlock()
        Thread.detachNewThread { [self] in
            defer { lock.lock(); starting = false; lock.unlock() }
            let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
            let callback: CGEventTapCallBack = { _, type, event, opaque in
                guard let opaque else { return Unmanaged.passUnretained(event) }
                let gate = Unmanaged<InputAdmission>.fromOpaque(opaque).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                    gate.pause()
                    gate.lock.lock(); gate.monitoring = false; gate.lock.unlock()
                    return Unmanaged.passUnretained(event)
                }
                if event.getIntegerValueField(.keyboardEventKeycode) == 53,
                   event.getIntegerValueField(.eventSourceUserData) != gate.marker,
                   event.getIntegerValueField(.eventSourceUnixProcessID) == 0 {
                    gate.pause()
                }
                return Unmanaged.passUnretained(event)
            }
            guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                options: .listenOnly, eventsOfInterest: mask, callback: callback,
                userInfo: Unmanaged.passUnretained(self).toOpaque()),
                let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else { return }
            lock.lock(); tap = port; monitoring = true; lock.unlock()
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
            CGEvent.tapEnable(tap: port, enable: true)
            CFRunLoopRun()
        }
    }
    var status: [String: Bool] {
        ensureMonitoring()
        lock.lock(); defer { lock.unlock() }
        return ["inputMonitoring": monitoring, "inputPaused": paused]
    }
    func pause() {
        lock.lock(); defer { lock.unlock() }
        guard !paused else { return }
        paused = true
        let file = Darwin.open(pauseMarker, O_CREAT | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if file >= 0 { Darwin.close(file) }
    }
    func resume() throws {
        lock.lock(); defer { lock.unlock() }
        guard monitoring else {
            throw DriverFailure(code: "InputMonitoringRequired", message: "Enable Input Monitoring for Opcode and restart the helper before resuming.")
        }
        unlink(pauseMarker)
        paused = false
    }
    func check() throws {
        lock.lock(); defer { lock.unlock() }
        guard monitoring else {
            throw DriverFailure(code: "InputMonitoringRequired", message: "Enable Input Monitoring for Opcode and restart the helper. No input sent.")
        }
        guard !paused else {
            throw DriverFailure(code: "InputPaused", message: "Desktop input was interrupted. Resume explicitly and observe fresh state.")
        }
    }
    func tag(_ event: CGEvent) { event.setIntegerValueField(.eventSourceUserData, value: marker) }
}
