// Rules that need no accessibility permission. Compiled with native/macos/Observation.swift.
import ApplicationServices
import Foundation

@main struct Checks {
    static func expect(_ condition: Bool, _ what: String) {
        if !condition { print("FAILED: \(what)"); exit(1) }
    }
    static func slot(_ error: AXError) -> Attributes.Slot {
        var status = error
        return Attributes.slot(AXValueCreate(.axError, &status)!)
    }
    static func main() {
        // A batch reply mixes real values with per-attribute errors.
        if case .absent = slot(.attributeUnsupported) {} else { expect(false, "unsupported means absent") }
        if case .absent = slot(.noValue) {} else { expect(false, "no value means absent") }
        for error in [AXError.cannotComplete, .failure, .invalidUIElement, .apiDisabled] {
            if case .failed = slot(error) {} else { expect(false, "\(error.rawValue) makes the observation partial") }
        }
        if case .absent = Attributes.slot(kCFNull) {} else { expect(false, "null means absent") }
        if case .value(let raw) = Attributes.slot("Save" as CFString) { expect(Attributes.text(raw) == "Save", "text survives") } else { expect(false, "text is a value") }
        var point = CGPoint(x: 3, y: 4), size = CGSize(width: 5, height: 6)
        let position = AXValueCreate(.cgPoint, &point)!, extent = AXValueCreate(.cgSize, &size)!
        // Geometry uses the same container type as errors and must not read as one.
        if case .value(let raw) = Attributes.slot(position) {
            expect(Attributes.rect(raw, extent) == CGRect(x: 3, y: 4, width: 5, height: 6), "geometry survives")
        } else { expect(false, "geometry is a value") }
        expect(Attributes.rect(nil, extent) == nil && Attributes.rect("x" as CFString, extent) == nil, "bad geometry is no geometry")
        expect(Attributes.text(kCFBooleanTrue) == "1" && Attributes.text(nil) == "", "numbers and absence read as before")

        // Values of fields that may be secure are never fetched before that is known.
        expect(!(Attributes.identity + Attributes.details).contains("AXValue"), "batches leave values alone")

        func secure(_ role: String, _ subrole: String = "", classified: Bool = true) -> Bool { Sensitivity.secure(role: role, subrole: subrole, classified: classified) }
        expect(secure("AXSecureTextField") && secure("AXTextField", "AXSecureTextField"), "secure fields")
        expect(secure("AXTextField", classified: false) && secure("", classified: false), "unreadable fields count as secure")
        expect(!secure("AXTextField") && !secure("AXStaticText", classified: false) && !secure("AXGroup", classified: false), "nothing else does")

        func layout(_ role: String, subrole: String = "", title: String = "", focused: Bool = false) -> Bool {
            Layout.candidate(role: role, subrole: subrole, title: title, focused: focused)
        }
        expect(layout("AXGroup") && layout("AXUnknown"), "unnamed groups are layout")
        expect(!layout("AXGroup", title: "Filters"), "named groups stay")
        expect(!layout("AXGroup", focused: true), "the keyboard receiver stays")
        expect(!layout("AXGroup", subrole: "AXApplicationDialog"), "dialogs stay")
        for role in ["AXButton", "AXTextField", "AXSecureTextField", "AXStaticText", "AXWebArea", "AXWindow", "AXScrollArea"] {
            expect(!layout(role), "\(role) is never layout")
        }
        expect(Layout.inert([]) && Layout.inert(["AXShowMenu", "AXScrollToVisible"]), "context menus alone are inert")
        expect(!Layout.inert(["AXPress"]) && !Layout.inert(["AXShowMenu", "AXScrollDownByPage"]), "anything usable stays")

        // Read last, presented in place.
        let root = ObservedElement(), page = ObservedElement(), toolbar = ObservedElement(), collapsed = ObservedElement(), text = ObservedElement()
        root.node = ["n": "window"]; page.node = ["n": "page"]; toolbar.node = ["n": "toolbar"]; text.node = ["n": "text"]
        root.children = [page, toolbar]
        collapsed.children = [text]; page.children = [collapsed]
        var nodes: [[String: Any]] = []
        root.flattened(into: &nodes)
        expect(nodes.compactMap { $0["n"] as? String } == ["window", "page", "text", "toolbar"], "reading order")

        let plain = ScanOptions([:])
        expect(plain.strategy == "concurrent" && ScanOptions(["readers": 99]).readers == 8 && ScanOptions(["strategy": "batched"]).readers == 1, "strategies")
        expect(plain.batched && !plain.collapse && plain.nodeLimit == 1000 && plain.depthLimit == 40, "plain scans are complete")
        let bounded = ScanOptions(["nodeLimit": 9_999, "textLimit": 9_999_999, "collapse": true, "strategy": "serial"])
        expect(!bounded.batched && bounded.nodeLimit == 2500 && bounded.visitLimit == 10_000 && bounded.textLimit == 20_000, "limits hold")
        print("ok")
    }
}
