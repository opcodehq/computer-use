import ApplicationServices
import Foundation

/// What a scan asks of an app, one round trip per call. Calls come from several
/// threads, but never two at once about the same element.
protocol ElementReader: Sendable {
    associatedtype Element: Hashable
    /// Nil when the element cannot answer a batch.
    func batch(_ element: Element, _ attributes: [String]) -> [String: Attributes.Slot]?
    func attribute(_ element: Element, _ name: String) -> Attributes.Slot
    func actions(_ element: Element) -> [String]
    func settable(_ element: Element, _ attribute: String) -> Bool
    func elements(_ raw: CFTypeRef) -> [Element]
}

/// Everything read about one element.
struct Reading<Element> {
    var role = "", subrole = "", label = "", value = ""
    var valueLength: Int?
    var actions: [String] = []
    var focused = false, enabled = true, secure = false
    /// Inert layout: only its children matter.
    var collapsed = false
    var frame: CGRect?
    /// Empty for a secure field: nothing inside one is read.
    var children: [Element] = []
    /// Attributes that could not be read, making the observation partial.
    var errors = 0
}

extension ElementReader {
    func read(_ element: Element, root: Bool, _ options: ScanOptions, expired: @escaping () -> Bool = { false }) -> Reading<Element> {
        var reading = Reading<Element>()
        var known: [String: Attributes.Slot] = [:]
        func fetch(_ attributes: [String]) {
            guard options.batched, !expired(), let slots = batch(element, attributes) else { return }
            known.merge(slots) { $1 }
        }
        func raw(_ name: String) -> CFTypeRef? {
            // Out of time counts as unreadable, so it can only hide things.
            switch known[name] ?? (expired() ? .failed : attribute(element, name)) {
            case .value(let value): return value
            case .absent: return nil
            case .failed: reading.errors += 1; return nil
            }
        }
        func text(_ name: String) -> String { String(Attributes.text(raw(name)).prefix(2000)) }

        fetch(Attributes.identity)
        reading.role = text("AXRole")
        reading.subrole = text("AXSubrole")
        let classified = reading.errors == 0
        let title = Attributes.titles.lazy.map(text).first { !$0.isEmpty } ?? ""
        reading.secure = Sensitivity.secure(role: reading.role, subrole: reading.subrole, classified: classified)
        reading.focused = (raw("AXFocused") as? Bool) ?? false

        var advertised: [String]?
        if options.collapse && !root && !reading.secure &&
            Layout.candidate(role: reading.role, subrole: reading.subrole, title: title, focused: reading.focused) {
            let actions = actions(element)
            advertised = actions
            if Layout.inert(actions) {
                let value = raw("AXValue")
                if Attributes.text(value).isEmpty {
                    reading.collapsed = true
                    reading.children = raw("AXChildren").map(elements) ?? []
                    return reading
                }
                known["AXValue"] = value.map { .value($0) }
            }
        }
        // Values only now: until here this could have been a password field.
        fetch(reading.secure || known["AXValue"] != nil ? Attributes.details : Attributes.details + ["AXValue"])
        reading.label = title.isEmpty ? text("AXIdentifier") : title
        if !reading.secure {
            var supported = advertised ?? actions(element)
            for (attribute, action) in [("AXValue", "setValue"), ("AXSelectedText", "insertText"), ("AXFocused", "focus")]
            where Probes.worthwhile(attribute, role: reading.role) && !expired() && settable(element, attribute) {
                supported.append(action)
            }
            reading.actions = supported
        }
        reading.enabled = (raw("AXEnabled") as? Bool) ?? true
        if reading.secure {
            reading.value = "[secure]"
        } else {
            let whole = Attributes.text(raw("AXValue"))
            let shown = whole.prefix(options.textLimit)
            reading.value = String(shown)
            if shown.endIndex < whole.endIndex { reading.valueLength = whole.utf16.count }
            reading.children = raw("AXChildren").map(elements) ?? []
        }
        reading.frame = Attributes.rect(raw("AXPosition"), raw("AXSize"))
        return reading
    }
}

/// Reads elements ahead of the assembly that consumes them. Each round trip is
/// mostly waiting, so overlapping a few hides most of it.
///
/// Discovered elements wait in reading order. Helpers read whichever comes first,
/// and never look further ahead than `lookahead`, so little is wasted when a scan
/// stops early. Assembly reads anything it needs that nobody has started, so it
/// decides everything and needs no helpers.
final class ReadAhead<Reader: ElementReader>: @unchecked Sendable {
    typealias Element = Reader.Element
    private enum State { case waiting, reading, read, taken }
    private final class Slot {
        let element: Element?
        let depth: Int
        var state = State.waiting
        var reading: Reading<Element>?
        var next: Slot?
        /// Never dangles: the list holds every slot that another points back to.
        unowned(unsafe) var previous: Slot?
        var queued = false
        init(_ element: Element?, _ depth: Int) { self.element = element; self.depth = depth }
    }
    private let reader: Reader
    private let options: ScanOptions
    private let expired: () -> Bool
    private let lock = NSCondition()
    /// Both ends of the list of queued slots, which is a ring.
    private let first = Slot(nil, 0)
    private(set) var queued = 0
    private var slots: [Element: Slot] = [:]
    private var awaited: Slot?
    private var idle = 0
    private var budget: Int
    private var deferPages = true
    private var stopped = false
    private let helpers = DispatchGroup()
    private static var queue: DispatchQueue { DispatchQueue.global(qos: .userInitiated) }

    init(_ reader: Reader, _ options: ScanOptions, expired: @escaping () -> Bool) {
        self.reader = reader; self.options = options; self.expired = expired
        budget = options.nodeLimit
        first.next = first; first.previous = first
        for _ in 1..<max(1, options.readers) { Self.queue.async(group: helpers) { self.help() } }
    }
    /// Returns once no helper is still reading. They hold on to this until then.
    func finish() {
        lock.lock(); stopped = true; lock.broadcast(); lock.unlock()
        helpers.wait()
        // Unlink by hand: releasing a long list would recurse.
        while let slot = first.next, slot !== first { remove(slot) }
        first.next = nil
        slots.removeAll()
    }

    /// The element's reading, or nil if it was taken before.
    func take(_ element: Element, depth: Int, remaining: Int) -> Reading<Element>? {
        lock.lock()
        budget = remaining
        let slot = slots[element] ?? Slot(element, depth)
        slots[element] = slot
        switch slot.state {
        case .taken:
            lock.unlock()
            return nil
        case .waiting:
            perform(slot)
        case .reading:
            // Somebody else has it: read something further on meanwhile.
            while slot.state == .reading {
                if let other = nextWaiting() { perform(other) } else { awaited = slot; lock.wait(); awaited = nil }
            }
        case .read: break
        }
        let reading = slot.reading
        slot.state = .taken; slot.reading = nil
        remove(slot)
        if idle > 0 { lock.broadcast() }
        lock.unlock()
        return reading
    }
    /// Pages come after everything around them, in reading order.
    func readPages(_ pages: [(children: [Element], depth: Int)]) {
        lock.lock()
        deferPages = false
        for page in pages.reversed() { queue(page.children, page.depth, after: first) }
        lock.unlock()
    }

    private func help() {
        lock.lock()
        defer { lock.unlock() }
        while !stopped {
            if let slot = nextWaiting() { perform(slot) } else { idle += 1; lock.wait(); idle -= 1 }
        }
    }
    /// Called with the lock held; reads without it.
    private func perform(_ slot: Slot) {
        guard let element = slot.element else { return }
        slot.state = .reading
        lock.unlock()
        let reading = reader.read(element, root: slot.depth == 0, options, expired: expired)
        lock.lock()
        complete(slot, reading)
    }
    private func nextWaiting() -> Slot? {
        var slot = first.next
        for _ in 0..<min(options.lookahead, budget) {
            guard let current = slot, current !== first else { return nil }
            if current.state == .waiting { return current }
            slot = current.next
        }
        return nil
    }
    private func complete(_ slot: Slot, _ reading: Reading<Element>) {
        slot.reading = reading
        slot.state = .read
        // What assembly reads itself comes before everything still queued.
        if !(deferPages && slot.depth > 0 && reading.role == "AXWebArea") {
            queue(reading.children, slot.depth + 1, after: slot.queued ? slot : first)
        }
        if awaited === slot { lock.broadcast() }
    }
    private func queue(_ children: [Element], _ depth: Int, after start: Slot) {
        guard options.readers > 1, depth <= options.depthLimit, !stopped else { return }
        var last = start
        for child in children.prefix(options.visitLimit) where slots[child] == nil {
            let slot = Slot(child, depth)
            slots[child] = slot
            slot.next = last.next; slot.next?.previous = slot
            slot.previous = last; last.next = slot
            slot.queued = true
            queued += 1
            last = slot
        }
        // Everything before the end of the list is visited first, so past the
        // visit limit nothing can be reached.
        var end = first.previous
        while queued > options.visitLimit, let slot = end, slot !== first {
            end = slot.previous
            guard slot.state != .reading, let element = slot.element else { continue }
            slots[element] = nil
            remove(slot)
        }
        if last !== start && idle > 0 { lock.broadcast() }
    }
    private func remove(_ slot: Slot) {
        guard slot.queued else { return }
        slot.previous?.next = slot.next
        slot.next?.previous = slot.previous
        slot.next = nil; slot.queued = false
        queued -= 1
    }
}

struct Scanned<Element> {
    var nodes: [[String: Any]] = []
    var saved: [(ref: String, element: Element, role: String, name: String)] = []
    var truncated = false
    var visited = 0
    var errors = 0
}

/// One complete read of a window, in reading order. Blocks; run it off the main thread.
enum Traversal {
    static func run<Reader: ElementReader>(_ reader: Reader, from window: Reader.Element, generation: String, _ options: ScanOptions,
                                           cancelled: @escaping () -> Bool = { false }) -> Scanned<Reader.Element> {
        typealias Element = Reader.Element
        let deadline = DispatchTime.now().uptimeNanoseconds + options.nanoseconds
        let expired = { DispatchTime.now().uptimeNanoseconds > deadline || cancelled() }
        let ahead = ReadAhead(reader, options, expired: expired)
        defer { ahead.finish() }
        var result = Scanned<Element>()
        // Page content can exhaust any budget. Read everything around it first,
        // so a window's own tabs and toolbar are never what gets dropped.
        var pages: [(page: ObservedElement, children: [Element], depth: Int)] = []
        var readingPages = false
        var remaining: Int { min(options.nodeLimit - result.saved.count, options.visitLimit - result.visited) }
        var full: Bool { remaining <= 0 || expired() }

        func descend(_ children: [Element], _ depth: Int, into parent: ObservedElement) {
            for child in children {
                if full { result.truncated = true; break }
                walk(child, depth, into: parent)
            }
        }
        func walk(_ element: Element, _ depth: Int, into parent: ObservedElement) {
            if full || depth > options.depthLimit { result.truncated = true; return }
            guard let read = ahead.take(element, depth: depth, remaining: remaining) else { return }
            result.visited += 1
            result.errors += read.errors
            let item = ObservedElement()
            parent.children.append(item)
            if read.collapsed { return descend(read.children, depth + 1, into: item) }
            let ref = "\(generation):\(result.saved.count)"
            result.saved.append((ref, element, read.role, read.label))
            var node: [String: Any] = ["ref": ref, "role": read.role, "name": read.label, "focused": read.focused, "enabled": read.enabled,
                                       "actions": read.actions, "depth": depth, "value": read.value]
            if let length = read.valueLength { node["valueLength"] = length }
            if !read.subrole.isEmpty { node["subrole"] = read.subrole }
            if let frame = read.frame {
                node["frame"] = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
            }
            item.node = node
            if read.role == "AXWebArea" && depth > 0 && !readingPages {
                pages.append((item, read.children, depth + 1))
            } else {
                descend(read.children, depth + 1, into: item)
            }
        }
        let root = ObservedElement()
        walk(window, 0, into: root)
        readingPages = true
        ahead.readPages(pages.map { ($0.children, $0.depth) })
        for page in pages { descend(page.children, page.depth, into: page.page) }
        result.nodes.reserveCapacity(result.saved.count)
        root.flattened(into: &result.nodes)
        return result
    }
}
