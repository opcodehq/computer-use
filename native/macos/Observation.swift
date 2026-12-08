import ApplicationServices
import Foundation

/// How one observation reads the accessibility tree.
struct ScanOptions {
    /// One request for many attributes instead of one each. Every strategy must agree.
    var batched = true
    /// Elements read at once.
    var readers = 4
    /// How far past the element being assembled to read.
    var lookahead = 64
    /// Leave out unnamed, inert layout elements. Their children are still read.
    var collapse = false
    var nodeLimit = 1000
    var textLimit = 2000
    var nanoseconds: UInt64 = 6_000_000_000

    /// "serial" and "batched" exist to check and time the default against.
    init(_ request: [String: Any] = [:]) {
        let strategy = request["strategy"] as? String
        batched = strategy != "serial"
        readers = strategy == "serial" || strategy == "batched" ? 1 : min(8, max(1, request["readers"] as? Int ?? 4))
        collapse = request["collapse"] as? Bool ?? false
        nodeLimit = min(2500, max(100, request["nodeLimit"] as? Int ?? 1000))
        textLimit = min(20_000, max(2000, request["textLimit"] as? Int ?? 2000))
    }
    var strategy: String { !batched ? "serial" : readers > 1 ? "concurrent" : "batched" }
    /// Elements read, including those left out.
    var visitLimit: Int { collapse ? nodeLimit * 4 : nodeLimit }
    var depthLimit: Int { collapse ? 120 : 40 }
}

enum Attributes {
    static let titles = ["AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue"]
    /// Fetched first: what an element is, and whether it is only layout. AXValue
    /// is deliberately absent: it is read once the element is known not to be a
    /// secure field.
    static let identity = ["AXRole", "AXSubrole"] + titles + ["AXFocused", "AXChildren"]
    /// Fetched second, for elements that will be shown.
    static let details = ["AXIdentifier", "AXEnabled", "AXPosition", "AXSize"]

    enum Slot {
        case value(CFTypeRef)
        /// The element does not have this attribute.
        case absent
        /// The attribute could not be read, so the observation is partial.
        case failed
    }
    /// A batch reports each attribute's error in that attribute's place.
    static func slot(_ raw: CFTypeRef) -> Slot {
        if CFGetTypeID(raw) == CFNullGetTypeID() { return .absent }
        guard CFGetTypeID(raw) == AXValueGetTypeID(), AXValueGetType(raw as! AXValue) == .axError else { return .value(raw) }
        var status = AXError.failure
        guard AXValueGetValue(raw as! AXValue, .axError, &status) else { return .failed }
        return missing(status) ? .absent : .failed
    }
    static func missing(_ status: AXError) -> Bool { status == .attributeUnsupported || status == .noValue }

    static func text(_ raw: CFTypeRef?) -> String {
        if let text = raw as? String { return text }
        if let number = raw as? NSNumber { return number.stringValue }
        return ""
    }
    static func rect(_ position: CFTypeRef?, _ size: CFTypeRef?) -> CGRect? {
        guard let position, let size,
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero; var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
        return CGRect(origin: point, size: dimensions)
    }
}

enum Sensitivity {
    private static let entry: Set<String> = ["", "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
    /// A field that could not say what it is may be a password field, so it counts as one.
    static func secure(role: String, subrole: String, classified: Bool) -> Bool {
        role == "AXSecureTextField" || subrole == "AXSecureTextField" || (!classified && entry.contains(role))
    }
}

enum Layout {
    private static let roles: Set<String> = ["", "AXGroup", "AXUnknown", "AXLayoutArea", "AXLayoutItem", "AXSplitGroup"]
    private static let inert: Set<String> = ["AXShowMenu", "AXScrollToVisible"]
    /// Whether an element could be pure layout, before asking what it can do.
    static func candidate(role: String, subrole: String, title: String, focused: Bool) -> Bool {
        roles.contains(role) && title.isEmpty && !focused && !subrole.contains("Dialog") && !subrole.contains("Alert")
    }
    static func inert(_ actions: [String]) -> Bool { actions.allSatisfy(inert.contains) }
}

enum Probes {
    private static let unwritable: Set<String> = ["AXButton", "AXImage", "AXLink", "AXMenuBarItem", "AXMenuButton", "AXMenuItem"]
    private static let textless: Set<String> = unwritable.union(["AXCheckBox", "AXDisclosureTriangle", "AXPopUpButton", "AXRadioButton"])
    /// Whether to ask if an attribute can be set. Asking costs a round trip, and
    /// nobody types into a button. Roles not listed are always asked.
    static func worthwhile(_ attribute: String, role: String) -> Bool {
        switch attribute {
        case "AXValue": return !unwritable.contains(role)
        case "AXSelectedText": return !textless.contains(role)
        default: return true
        }
    }
}

/// The tree in reading order, whatever order it was read in.
final class ObservedElement {
    var node: [String: Any]?
    var children: [ObservedElement] = []
    func flattened(into nodes: inout [[String: Any]]) {
        if let node { nodes.append(node) }
        for child in children { child.flattened(into: &nodes) }
    }
}
