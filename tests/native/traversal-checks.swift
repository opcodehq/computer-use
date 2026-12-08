// Scans a scripted app, so order, limits and round trips need no accessibility permission.
import ApplicationServices
import Foundation

struct Fake {
    var attributes: [String: Any] = [:]
    var children: [Int] = []
    var actions: [String] = []
    var settable: Set<String> = []
    /// Attributes that answer with an error.
    var failing: Set<String> = []
    var refusesBatch = false
}

/// Round trips are recorded, and can take time so that they overlap.
final class FakeApp: ElementReader, @unchecked Sendable {
    let elements: [Int: Fake]
    var pause: (Int) -> UInt32 = { _ in 0 }
    var onCall: (Int) -> Void = { _ in }
    private let lock = NSLock()
    private(set) var calls: [(element: Int, what: String)] = []
    private var inside: Set<Int> = []
    private(set) var most = 0
    private(set) var collided = false
    init(_ elements: [Int: Fake]) { self.elements = elements }

    private func trip<T>(_ element: Int, _ what: String, _ body: () -> T) -> T {
        lock.lock()
        calls.append((element, what))
        if !inside.insert(element).inserted { collided = true }
        most = max(most, inside.count)
        lock.unlock()
        onCall(element)
        usleep(pause(element))
        let result = body()
        lock.lock(); inside.remove(element); lock.unlock()
        return result
    }
    private func slot(_ element: Int, _ name: String) -> Attributes.Slot {
        let fake = elements[element]!
        if fake.failing.contains(name) { return .failed }
        if name == "AXChildren" { return .value(fake.children as CFArray) }
        return fake.attributes[name].map { .value($0 as CFTypeRef) } ?? .absent
    }
    func batch(_ element: Int, _ attributes: [String]) -> [String: Attributes.Slot]? {
        trip(element, "batch " + attributes.joined(separator: " ")) {
            elements[element]!.refusesBatch ? nil : Dictionary(uniqueKeysWithValues: attributes.map { ($0, slot(element, $0)) })
        }
    }
    func attribute(_ element: Int, _ name: String) -> Attributes.Slot { trip(element, "read " + name) { slot(element, name) } }
    func actions(_ element: Int) -> [String] { trip(element, "actions") { elements[element]!.actions } }
    func settable(_ element: Int, _ attribute: String) -> Bool { trip(element, "settable " + attribute) { elements[element]!.settable.contains(attribute) } }
    func elements(_ raw: CFTypeRef) -> [Int] { raw as? [Int] ?? [] }

    func asked(_ element: Int) -> [String] { calls.filter { $0.element == element }.map(\.what) }
    var reached: Set<Int> { Set(calls.map(\.element)) }
}

@main struct Checks {
    static func expect(_ condition: Bool, _ what: String) {
        if !condition { print("FAILED: \(what)"); exit(1) }
    }
    static func options(_ request: [String: Any]) -> ScanOptions { ScanOptions(request) }
    static let strategies: [[String: Any]] = [["strategy": "serial"], ["strategy": "batched"], [:], ["readers": 8]]
    static func scan(_ app: FakeApp, _ options: ScanOptions) -> Scanned<Int> { Traversal.run(app, from: 0, generation: "g", options) }
    static func shown(_ result: Scanned<Int>) -> String {
        let data = try! JSONSerialization.data(withJSONObject: ["nodes": result.nodes, "truncated": result.truncated, "visited": result.visited, "errors": result.errors,
            "saved": result.saved.map { "\($0.ref) \($0.element)" }] as [String: Any], options: [.sortedKeys])
        return String(data: data, encoding: .utf8)!
    }
    static func element(_ role: String, _ title: String = "", value: String? = nil, actions: [String] = [], children: [Int] = []) -> Fake {
        var fake = Fake(attributes: ["AXRole": role, "AXTitle": title], children: children, actions: actions)
        fake.attributes["AXValue"] = value
        return fake
    }
    static func flat(_ count: Int) -> [Int: Fake] {
        var tree = [0: element("AXWindow", "Window", children: Array(1...count))]
        for i in 1...count { tree[i] = element("AXButton", "B\(i)", actions: ["AXPress"]) }
        return tree
    }

    /// Parents, shared children and cycles at random; pages and secure fields among them.
    static func random(_ seed: UInt64) -> [Int: Fake] {
        var state = seed &* 0x9E3779B97F4A7C15 | 1
        func roll(_ n: Int) -> Int { state ^= state << 13; state ^= state >> 7; state ^= state << 17; return Int(state % UInt64(n)) }
        var tree = [0: element("AXWindow", "Window")]
        let count = 250 + roll(200)
        for i in 1...count {
            switch roll(12) {
            case 0: tree[i] = element("AXButton", "Button \(i)", actions: ["AXPress"])
            case 1: tree[i] = element("AXStaticText", value: "Text \(i)")
            case 2: tree[i] = element("AXTextField", "Field", value: "v\(i)"); tree[i]!.settable = ["AXValue", "AXFocused"]
            case 3: tree[i] = element("AXTextField", "Secret", value: "hidden"); tree[i]!.attributes["AXSubrole"] = "AXSecureTextField"
            case 4: tree[i] = element("AXWebArea", "Page \(i)")
            case 5: tree[i] = element("AXGroup", value: "Note \(i)")
            case 6: tree[i] = element("AXUnknown"); tree[i]!.failing = ["AXHelp"]
            default: tree[i] = element("AXGroup")
            }
            // Mostly recent parents, so chains run deep.
            let parent = roll(3) == 0 ? roll(i) : max(0, i - 1 - roll(6))
            tree[parent]!.children.append(i)
            if roll(20) == 0 { tree[roll(i)]!.children.append(i) }
            if roll(40) == 0 { tree[i]!.children.append(roll(i)) }
        }
        return tree
    }
    /// What any strategy must produce, worked out the plain way.
    static func expected(_ tree: [Int: Fake]) -> [Int] {
        var seen = Set<Int>(), order: [Int: [Int]] = [:], pages: [(Int, Int)] = [], late = false, root: [Int] = []
        func walk(_ id: Int, _ depth: Int, _ out: inout [Int]) {
            if depth > 120 || !seen.insert(id).inserted { return }
            let fake = tree[id]!, role = fake.attributes["AXRole"] as! String
            let layout = (role == "AXGroup" || role == "AXUnknown") && fake.attributes["AXValue"] == nil
            if !layout { out.append(id) }
            if fake.attributes["AXSubrole"] != nil { return }
            if role == "AXWebArea" && !late { pages.append((id, depth)); return }
            for child in fake.children { walk(child, depth + 1, &out) }
        }
        walk(0, 0, &root)
        late = true
        for (id, depth) in pages {
            var inside: [Int] = []
            for child in tree[id]!.children { walk(child, depth + 1, &inside) }
            order[id] = inside
        }
        return root.flatMap { [$0] + (order[$0] ?? []) }
    }

    static func main() {
        // However reads overlap, the result is the same, and in reading order.
        for seed in 1...40 as ClosedRange<UInt64> {
            let tree = random(seed), want = expected(tree)
            for limit in [2500, 100] {
                var results: [String] = []
                for strategy in strategies {
                    let app = FakeApp(tree)
                    if strategy["strategy"] == nil { app.pause = { UInt32(($0 &* 7919 &+ Int(seed)) % 60) } }
                    let result = scan(app, options(strategy.merging(["collapse": true, "nodeLimit": limit]) { $1 }))
                    if limit == 2500 {
                        expect(!result.truncated, "seed \(seed) fits")
                        expect(Dictionary(uniqueKeysWithValues: result.saved.map { ($0.ref, $0.element) }).count == want.count
                            && result.nodes.map { node in result.saved.first { $0.ref == node["ref"] as! String }!.element } == want, "seed \(seed) \(strategy) reading order")
                    }
                    expect(!app.collided, "one element is never read twice at once")
                    expect(!shown(result).contains("hidden"), "no secret in any strategy")
                    results.append(shown(result))
                }
                expect(Set(results).count == 1, "seed \(seed) limit \(limit): strategies disagree")
            }
        }

        // Reads overlap, and only as far as allowed.
        do {
            let app = FakeApp(flat(200)); app.pause = { _ in 300 }
            expect(!scan(app, options([:])).truncated, "fits")
            expect(app.most == 4, "overlap \(app.most)")
            let alone = FakeApp(flat(200)); alone.pause = { _ in 50 }
            _ = scan(alone, options(["strategy": "batched"]))
            expect(alone.most == 1, "one reader at a time when asked")
        }
        // Two readers share the work; neither spends its time waiting for the other.
        do {
            func time(_ request: [String: Any]) -> UInt64 {
                let app = FakeApp(flat(60)); app.pause = { _ in 1000 }
                let began = DispatchTime.now().uptimeNanoseconds
                _ = scan(app, options(request))
                return DispatchTime.now().uptimeNanoseconds - began
            }
            let one = time(["readers": 1]), two = time(["readers": 2])
            expect(Double(two) < Double(one) * 0.75, "two readers took \(two) against \(one)")
        }
        // Stopping early must not have read the rest of the app.
        do {
            let app = FakeApp(flat(3000)); app.pause = { $0 == 1 ? 50_000 : 20 }
            let result = scan(app, options(["nodeLimit": 100]))
            expect(result.truncated && result.nodes.count == 100, "truncated at the limit")
            expect(app.reached.count <= 104, "read \(app.reached.count) elements for 100")
            // Nor may helpers race off while one element is slow.
            let slow = FakeApp(flat(1500))
            slow.pause = { $0 == 1 ? 50_000 : 0 }
            let until = DispatchTime.now().uptimeNanoseconds + 60_000_000
            _ = Traversal.run(slow, from: 0, generation: "g", options(["nodeLimit": 1500])) { DispatchTime.now().uptimeNanoseconds > until }
            let beyond = slow.reached.count
            expect(beyond > 20 && beyond <= 1 + 64 + 4, "looked \(beyond) elements ahead")
        }
        // Wide apps do not fill memory with elements past the limit.
        do {
            var tree = [0: element("AXWindow", "W", children: Array(1...90))]
            for i in 1...90 { tree[i] = element("AXGroup", children: (0..<500).map { i * 1000 + $0 }); for c in tree[i]!.children { tree[c] = element("AXStaticText", value: "\(c)") } }
            var choice = options(["nodeLimit": 100]); choice.lookahead = 1
            let ahead = ReadAhead(FakeApp(tree), choice) { false }
            var order = [0] + (1...90)
            for id in order { _ = ahead.take(id, depth: id == 0 ? 0 : 1, remaining: 1) }
            expect(ahead.queued <= 100, "queued \(ahead.queued)")
            order = Array(order.reversed())
            expect(order.allSatisfy { ahead.take($0, depth: 1, remaining: 1) == nil }, "and nothing is taken twice")
            ahead.finish()
        }
        // A window's own tabs survive a page that fills the limit.
        do {
            var tree = [0: element("AXWindow", "Window", children: [1, 3]), 1: element("AXWebArea", "Page", children: Array(10..<2000)),
                        3: element("AXGroup", children: [4]), 4: element("AXGroup", children: [5]), 5: element("AXGroup", children: [2]), 2: element("AXRadioButton", "Tab", actions: ["AXPress"])]
            for i in 10..<2000 { tree[i] = element("AXStaticText", value: "t") }
            let app = FakeApp(tree); app.pause = { $0 < 10 ? 2000 : 10 }
            let result = scan(app, options(["nodeLimit": 100, "collapse": true]))
            expect(result.truncated && result.nodes.last?["name"] as? String == "Tab", "tabs survive, last in reading order")
            let tab = app.calls.firstIndex { $0.element == 2 }!, text = app.calls.firstIndex { $0.element >= 10 }!
            expect(tab < text, "helpers leave the page for later too")
        }
        // Round trips: layout is cheap, and buttons are not asked whether they can be typed into.
        do {
            let tree = [0: element("AXWindow", "W", children: [1, 2, 3, 5, 6]), 1: element("AXGroup", children: [4]), 2: element("AXButton", "OK", actions: ["AXPress"]),
                        3: element("AXGroup"), 4: element("AXStaticText", value: "x"), 5: element("AXGroup", value: "Says something"), 6: element("AXTextArea", "Body", value: "y")]
            let app = FakeApp(tree)
            let result = scan(app, options(["collapse": true]))
            expect(app.asked(1).count == 3, "wrapper: \(app.asked(1))")
            expect(app.asked(3).count == 3, "spacer: \(app.asked(3))")
            expect(app.asked(2).count == 4 && !app.asked(2).contains("settable AXValue"), "button: \(app.asked(2))")
            expect(["AXValue", "AXSelectedText", "AXFocused"].allSatisfy { app.asked(6).contains("settable " + $0) }, "editors are asked everything")
            expect(result.nodes.map { $0["value"] as! String } == ["", "x", "", "Says something", "y"], "groups that say something stay")
            // A group's own value is not its children's to speak for.
            for strategy in strategies {
                let status = scan(FakeApp([0: element("AXWindow", "W", children: [1]), 1: element("AXGroup", value: "Live status: ready", children: [2]), 2: element("AXStaticText", value: "Child details")]),
                                  options(strategy.merging(["collapse": true]) { $1 }))
                expect(status.nodes.map { $0["value"] as! String } == ["", "Live status: ready", "Child details"], "\(strategy): a group with children keeps its value")
            }
            let full = scan(FakeApp(tree), options([:]))
            expect(full.nodes.count == 7, "full detail leaves nothing out")
        }
        // Secure fields: no value requested by any route, nothing inside read, unreadable types assumed secure.
        for strategy in strategies {
            for (name, change) in [("role", { $0.attributes["AXRole"] = "AXSecureTextField" }), ("subrole", { $0.attributes["AXSubrole"] = "AXSecureTextField" }),
                                   ("unreadable subrole", { $0.failing = ["AXSubrole"] }), ("unreadable role", { $0.failing = ["AXRole"] }),
                                   ("no batches", { $0.attributes["AXSubrole"] = "AXSecureTextField"; $0.refusesBatch = true })] as [(String, (inout Fake) -> Void)] {
                var field = element("AXTextField", "Passphrase", value: "hunter2", actions: ["AXConfirm"], children: [2]); field.settable = ["AXValue"]
                change(&field)
                let app = FakeApp([0: element("AXWindow", "W", children: [1, 3]), 1: field, 2: element("AXStaticText", value: "hunter2"), 3: element("AXStaticText", value: "after")])
                app.pause = { _ in 30 }
                let result = scan(app, options(strategy.merging(["collapse": true]) { $1 }))
                expect(!app.asked(1).contains { $0.contains("AXValue") }, "\(name) \(strategy): value requested: \(app.asked(1))")
                expect(app.asked(2).isEmpty, "\(name) \(strategy): read inside")
                expect(!shown(result).contains("hunter2") && result.nodes[1]["value"] as? String == "[secure]" && (result.nodes[1]["actions"] as! [String]).isEmpty, "\(name): masked")
                expect(result.nodes.last?["value"] as? String == "after", "\(name): the rest is still read")
            }
        }
        // Ordinary fields that cannot answer a batch are read one by one; failures are counted.
        do {
            var field = element("AXTextField", "Name", value: "Ada"); field.refusesBatch = true
            var broken = element("AXStaticText", value: "lost"); broken.failing = ["AXValue", "AXChildren"]
            let result = scan(FakeApp([0: element("AXWindow", "W", children: [1, 2]), 1: field, 2: broken]), options([:]))
            expect(result.nodes[1]["value"] as? String == "Ada" && result.errors == 2, "fallback and errors: \(result.errors)")
            expect(result.nodes[2]["value"] as? String == "", "unreadable is empty, not stale")
        }
        // Stopped and expired scans end at once, and nothing is read afterwards.
        for (name, stop) in [("cancelled", true), ("expired", false)] {
            let app = FakeApp(flat(2000)); app.pause = { _ in 2000 }
            let lock = NSLock(); var stopped = false
            app.onCall = { if stop && $0 == 40 { lock.lock(); stopped = true; lock.unlock() } }
            var choice = options(["nodeLimit": 2500])
            if !stop { choice.nanoseconds = 50_000_000 }
            let began = DispatchTime.now().uptimeNanoseconds
            let result = Traversal.run(app, from: 0, generation: "g", choice) { lock.lock(); defer { lock.unlock() }; return stopped }
            expect(DispatchTime.now().uptimeNanoseconds - began < 900_000_000, "\(name) ends promptly")
            expect(result.truncated && result.nodes.count < 2000, "\(name) is partial")
            let count = app.calls.count
            usleep(60_000)
            expect(app.calls.count == count, "\(name): helpers outlived the scan")
        }
        // Out of time, an element that could be a password field is not guessed about.
        do {
            let app = FakeApp([0: element("AXWindow", "W", value: "late", children: [1]), 1: element("AXTextField", "F", value: "late")])
            var spent = options([:]); spent.nanoseconds = 20_000_000
            app.pause = { $0 == 1 ? 40_000 : 0 }
            var field = app.elements[1]!; field.refusesBatch = true
            let slow = FakeApp([0: app.elements[0]!, 1: field]); slow.pause = app.pause
            let result = scan(slow, spent)
            expect(result.truncated || result.errors > 0, "late reads are partial")
            expect(!slow.asked(1).contains { $0.contains("AXValue") }, "and read no values")
        }
        print("ok")
    }
}
