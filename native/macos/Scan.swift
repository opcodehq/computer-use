import ApplicationServices
import Foundation

/// An element as a dictionary key. The API allows use from any thread.
struct AXElement: Hashable, @unchecked Sendable {
    let raw: AXUIElement
    static func == (a: AXElement, b: AXElement) -> Bool { CFEqual(a.raw, b.raw) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(raw)) }
}

struct AXReader: ElementReader {
    /// Requests that overlap may wait for each other inside the app.
    let patience: Float
    init(_ options: ScanOptions) { patience = options.readers > 1 ? 2 : 1 }

    func batch(_ element: AXElement, _ attributes: [String]) -> [String: Attributes.Slot]? {
        // A batch does several reads' work in one reply.
        AXUIElementSetMessagingTimeout(element.raw, 0.4 * patience)
        defer { AXUIElementSetMessagingTimeout(element.raw, 0.15 * patience) }
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element.raw, attributes as CFArray, AXCopyMultipleAttributeOptions(), &result) == .success,
              let values = result as [AnyObject]?, values.count == attributes.count else { return nil }
        return Dictionary(uniqueKeysWithValues: zip(attributes, values.map { Attributes.slot($0 as CFTypeRef) }))
    }
    func attribute(_ element: AXElement, _ name: String) -> Attributes.Slot {
        AXUIElementSetMessagingTimeout(element.raw, 0.15 * patience)
        var result: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element.raw, name as CFString, &result)
        guard status == .success else { return Attributes.missing(status) ? .absent : .failed }
        return result.map { .value($0) } ?? .absent
    }
    func actions(_ element: AXElement) -> [String] {
        var result: CFArray?
        AXUIElementCopyActionNames(element.raw, &result)
        return result as? [String] ?? []
    }
    func settable(_ element: AXElement, _ attribute: String) -> Bool {
        var writable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element.raw, attribute as CFString, &writable) == .success && writable.boolValue
    }
    func elements(_ raw: CFTypeRef) -> [AXElement] { (raw as? [AXUIElement] ?? []).map(AXElement.init) }
}

/// Set from any thread.
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.lock(); defer { lock.unlock() }; return value }
    func set() { lock.lock(); value = true; lock.unlock() }
}

extension Driver {
    /// Reads the window's tree, then publishes its refs. The main thread stays free
    /// throughout, so previews and other connections are served during a long scan.
    func scan(_ window: AXUIElement, _ options: ScanOptions) async throws -> Scanned<AXElement> {
        let cancelled = Flag(), root = AXElement(raw: window), generation = generation
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    continuation.resume(returning: Traversal.run(AXReader(options), from: root, generation: generation, options) { cancelled.isSet })
                }
            }
        } onCancel: { cancelled.set() }
        // Half a tree must not become something to act on.
        try Task.checkCancellation()
        for item in result.saved { refs[item.ref] = SavedElement(element: item.element.raw, role: item.role, name: item.name) }
        observationErrors += result.errors
        return result
    }
}

/// Counts an app's own announcements that its interface changed. Reads nothing and
/// sends nothing; not every app announces every change, so silence proves nothing.
@MainActor final class ChangeWatch {
    private static let names = ["AXValueChanged", "AXTitleChanged", "AXLayoutChanged", "AXCreated", "AXUIElementDestroyed",
                                "AXFocusedUIElementChanged", "AXFocusedWindowChanged", "AXWindowCreated", "AXSelectedChildrenChanged",
                                "AXSelectedRowsChanged", "AXRowCountChanged", "AXMenuOpened", "AXMenuClosed", "AXLoadComplete",
                                "AXLiveRegionChanged", "AXElementBusyChanged", "AXExpandedChanged"]
    /// Callbacks carry an ID rather than a pointer, so a late one finds nothing.
    private static var live: [Int: ChangeWatch] = [:]
    private static var nextID = 1

    let pid: pid_t
    private(set) var count = 0
    private(set) var watching = false
    private var id = 0
    private var observer: AXObserver?
    private var waiters: [Int: CheckedContinuation<Void, Never>] = [:]
    private var nextWaiter = 0

    init(pid: pid_t) {
        self.pid = pid
        let callback: AXObserverCallback = { _, _, _, context in
            let id = Int(bitPattern: context)
            MainActor.assumeIsolated { ChangeWatch.live[id]?.changed() }
        }
        var created: AXObserver?
        guard AXObserverCreate(pid, callback, &created) == .success, let created else { return }
        id = ChangeWatch.nextID; ChangeWatch.nextID += 1
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 0.15)
        let until = Date().addingTimeInterval(0.5)
        for name in ChangeWatch.names where Date() < until {
            if AXObserverAddNotification(created, application, name as CFString, UnsafeMutableRawPointer(bitPattern: id)) == .success { watching = true }
        }
        guard watching else { return }
        observer = created
        ChangeWatch.live[id] = self
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
    }
    private func changed() { count += 1; release() }
    private func release() {
        let waiting = waiters.values
        waiters.removeAll()
        for waiter in waiting { waiter.resume() }
    }
    /// Returns once something changed after `seen`, or the time is up.
    func next(after seen: Int, milliseconds: Int) async {
        guard count <= seen, milliseconds > 0 else { return }
        let waiter = nextWaiter; nextWaiter += 1
        await withCheckedContinuation { continuation in
            waiters[waiter] = continuation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(milliseconds) * 1_000_000)
                self?.waiters.removeValue(forKey: waiter)?.resume()
            }
        }
    }
    func stop() {
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        observer = nil
        ChangeWatch.live[id] = nil
        release()
    }
}
