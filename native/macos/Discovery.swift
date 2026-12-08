import Foundation

/// What agents need to choose an app and window, from metadata the apps declare
/// about themselves. No product names, and nothing reads a profile or opens a URL.
enum Discovery {
    /// Declares both web schemes: how macOS itself recognizes a browser choice.
    static func opensWebLinks(_ info: [String: Any]) -> Bool {
        let types = info["CFBundleURLTypes"] as? [[String: Any]] ?? []
        let schemes = Set(types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }.map { $0.lowercased() })
        return schemes.isSuperset(of: ["http", "https"])
    }

    /// Apps with a Dock icon before menu bar and helper processes; otherwise unchanged.
    static func appOrder(_ apps: [[String: Any]]) -> [[String: Any]] {
        let regular: ([String: Any]) -> Bool = { $0["kind"] as? String == "regular" }
        return apps.filter(regular) + apps.filter { !regular($0) }
    }

    /// The main window, then ordinary windows, then strips and panels, largest first.
    /// Some apps list an invisible toolbar strip ahead of the window people see.
    static func windowOrder(_ windows: [[String: Any]]) -> [[String: Any]] {
        func rank(_ window: [String: Any]) -> (Int, Double) {
            let tier = window["main"] as? Bool == true ? 0 : window["subrole"] as? String == "AXStandardWindow" ? 1 : 2
            let width = window["width"] as? Double ?? 0, height = window["height"] as? Double ?? 0
            return (tier, -(width * height))
        }
        return windows.enumerated().sorted { a, b in
            let left = rank(a.element), right = rank(b.element)
            return left == right ? a.offset < b.offset : left < right
        }.map(\.element)
    }
}
