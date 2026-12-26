import Foundation
import Darwin
import AppKit
import ApplicationServices
import ScreenCaptureKit

struct DriverFailure: Error {
    let code: String
    let message: String
    var delivery = "notDispatched"
}

struct SavedElement {
    let element: AXUIElement
    let role: String
    let name: String
}

@MainActor final class Driver {
    var windowPreview: WindowPreview?
    func closePreview() { windowPreview?.stop(); windowPreview = nil }
    var changeWatch: ChangeWatch?
    func closeChangeWatch() { changeWatch?.stop(); changeWatch = nil }
    /// When this connection last sent input, so a read right after it lets the app settle.
    var lastInput: Date?
    /// The same moment on the capture clock: an image taken after input must not predate it.
    var lastInputHost: Double?
    var windowCapture: WindowCapture?
    /// The app and pointer position a takeover displaced, to give back afterwards.
    var displaced: (NSRunningApplication, CGPoint)?
    /// A batch keeps its refs across steps; each step still revalidates its element.
    var holdRefs = false
    func invalidate() {
        guard !holdRefs else { return }
        generation = ""; refs.removeAll(); captureFrame = nil
    }
    /// Whether a request may bring the target forward when no background route exists.
    static let defaultPolicy = ProcessInfo.processInfo.environment["CU_INPUT_POLICY"] == "takeover" ? "takeover" : "background"
    func takeover(_ request: [String: Any]) -> Bool { (request["policy"] as? String ?? Self.defaultPolicy) == "takeover" }
    let backgroundInput = BackgroundInput()
    let visualDetector = VisualDetector()
    var visualRegions: [String: (region: VisualRegion, digest: String)] = [:]
    var visualCapturedAt: Date?
    var lastCaptureImage: CGImage?
    var virtualCursor: CGPoint?
    var desktopHeldModifiers: CGEventFlags = []
    // Each persistent helper connection owns its own Driver and file descriptor.
    // Keep the inode stable: kernel flock releases on disconnect/crash, without
    // PID reuse checks or racing stale socket/file deletion.
    private var desktopBrokerLock: Int32 = -1
    deinit {
        if desktopBrokerLock >= 0 { Darwin.close(desktopBrokerLock) }
    }
    func acquireDesktopBrokerLock() throws -> [String: Any] {
        if desktopBrokerLock >= 0 { return ["locked": true] }
        let directory = "/tmp/opcode-cu-\(getuid())"
        do {
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        } catch { /* Validate an existing private directory below. */ }
        var directoryInfo = stat()
        guard lstat(directory, &directoryInfo) == 0, directoryInfo.st_uid == getuid(),
              (directoryInfo.st_mode & S_IFMT) == S_IFDIR, (directoryInfo.st_mode & 0o077) == 0 else {
            throw DriverFailure(code: "permission_denied", message: "Unsafe desktop lock directory.")
        }
        let fd = Darwin.open(directory + "/desktop-broker.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw DriverFailure(code: "permission_denied", message: "Cannot open desktop broker lock.") }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), (info.st_mode & S_IFMT) == S_IFREG,
              (info.st_mode & 0o077) == 0, info.st_nlink == 1 else {
            Darwin.close(fd)
            throw DriverFailure(code: "permission_denied", message: "Unsafe desktop broker lock file.")
        }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            Darwin.close(fd)
            throw DriverFailure(code: "lease_conflict", message: "A broker already owns this display. Reuse its endpoint.")
        }
        desktopBrokerLock = fd
        return ["locked": true]
    }
    let desktopKeyCodes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"9":25,"7":26,"8":28,"0":29,"o":31,"u":32,"i":34,"p":35,"l":37,"j":38,"k":40,"n":45,"m":46,"Enter":36,"Tab":48,"Space":49,"Backspace":51,"Escape":53,"Meta":55,"Shift":56,"Alt":58,"Control":59,"Home":115,"PageUp":116,"Delete":117,"End":119,"PageDown":121,"ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,"ArrowUp":126,"F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111]
    let foregroundAllowed = ProcessInfo.processInfo.environment["JEV_INTERACTION_MODE"] == "foreground"
    var activatedRenderers = Set<String>()
    var observationErrors = 0
    var trackingObservation = false
    var refs: [String: SavedElement] = [:]
    var generation = ""
    var targetPID: pid_t = 0
    var targetLaunch: Date?
    var targetWindow: AXUIElement?
    var captureFrame: CGRect?
    var captureGeneration = ""

    func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var result: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, name as CFString, &result)
        if trackingObservation && status != .success && status != .attributeUnsupported && status != .noValue { observationErrors += 1 }
        return status == .success ? result : nil
    }

    func string(_ element: AXUIElement, _ name: String) -> String {
        String(Attributes.text(value(element, name)).prefix(2000))
    }

    func name(_ element: AXUIElement) -> String {
        for attribute in Attributes.titles + ["AXIdentifier"] {
            let text = string(element, attribute)
            if !text.isEmpty { return text }
        }
        return ""
    }

    func actions(_ element: AXUIElement) -> [String] {
        var result: CFArray?
        AXUIElementCopyActionNames(element, &result)
        return result as? [String] ?? []
    }

    func requireAX() throws {
        if !AXIsProcessTrusted() { throw DriverFailure(code: "AccessibilityDenied", message: "Enable Accessibility for the app launching the driver in System Settings.") }
    }

    func snapshot(_ pid: pid_t, windowID: CGWindowID? = nil, options: ScanOptions = ScanOptions()) async throws -> [String: Any] {
        let started = DispatchTime.now().uptimeNanoseconds
        try requireAX()
        observationErrors = 0; trackingObservation = true
        defer { trackingObservation = false }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
            throw DriverFailure(code: "AppClosed", message: "The selected application is no longer running.")
        }
        refs.removeAll(); visualRegions.removeAll(); visualCapturedAt = nil; lastCaptureImage = nil; captureFrame = nil; captureGeneration = ""
        // Every ref repeats this, so keep it short. Unique, never reused or guessed.
        generation = String(UInt64.random(in: (1 << 60)...UInt64.max), radix: 36); targetPID = pid; targetLaunch = app.launchDate
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 1.5)
        // Chromium/Electron can expose only window chrome until accessibility is enabled.
        // Use the modern renderer opt-in; only legacy Electron gets the older fallback.
        let rendererIdentity = "\(pid):\(app.launchDate?.timeIntervalSince1970 ?? 0)"
        if !activatedRenderers.contains(rendererIdentity), (value(application, "AXManualAccessibility") as? Bool) != true {
            activatedRenderers.insert(rendererIdentity)
            let enabled = AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            if enabled == .success {
                try await Task.sleep(nanoseconds: 250_000_000)
            } else if enabled == .attributeUnsupported,
                      let bundleURL = app.bundleURL,
                      FileManager.default.fileExists(atPath: bundleURL.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path) {
                if AXUIElementSetAttributeValue(application, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) == .success {
                    try await Task.sleep(nanoseconds: 250_000_000)
                }
            }
        }
        func validWindow(_ raw: CFTypeRef?) -> AXUIElement? {
            guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            let element = raw as! AXUIElement
            var owner: pid_t = 0
            guard AXUIElementGetPid(element, &owner) == .success, owner == pid,
                  string(element, "AXRole") == "AXWindow" else { return nil }
            return element
        }
        var windowValue: CFTypeRef?
        var windowStatus = AXError.cannotComplete
        for attempt in 0..<8 {
            windowStatus = AXUIElementCopyAttributeValue(application, "AXWindows" as CFString, &windowValue)
            if windowStatus == .success {
                if !(windowValue as? [AXUIElement] ?? []).isEmpty { break }
                if validWindow(value(application, "AXFocusedWindow")) != nil || validWindow(value(application, "AXMainWindow")) != nil { break }
                // Renderer activation can temporarily remove its windows while rebuilding AX.
                if attempt == 7 { break }
            } else if windowStatus != .cannotComplete || attempt >= 1 { break }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        guard windowStatus == .success else {
            throw DriverFailure(code: "ObservationFailed", message: "Cannot read AXWindows (AX error \(windowStatus.rawValue)). Check the app is responsive and Accessibility is enabled for this launch identity.")
        }
        let windows = windowValue as? [AXUIElement] ?? []
        // Some Electron apps expose a real focused window but an empty AXWindows array.
        let focused = validWindow(value(application, "AXFocusedWindow"))
        let main = validWindow(value(application, "AXMainWindow"))
        let childWindow = (value(application, "AXChildren") as? [AXUIElement] ?? []).first { string($0, "AXRole") == "AXWindow" }
        let alternatives = [focused, main, childWindow].compactMap { $0 } + windows
        let selected = windowID.flatMap { id in alternatives.first { backgroundInput.windowID($0) == id } }
        guard windowID == nil || selected != nil else { throw DriverFailure(code: "StaleTarget", message: "Requested window is no longer accessible. List windows again.") }
        guard let window = selected ?? focused ?? main ?? windows.first ?? childWindow else { throw DriverFailure(code: "UnsupportedSurface", message: "App returned no accessible windows. Open a window in the selected app first.") }
        targetWindow = window
        let scanned = try await scan(window, options)
        var result: [String: Any] = ["id": generation, "source": "ax", "pid": Int(pid),
                "title": string(window, "AXTitle"), "nodes": scanned.nodes, "truncated": scanned.truncated || observationErrors > 0, "observationErrors": observationErrors,
                "capturedAt": ISO8601DateFormatter().string(from: Date()),
                "windowListed": windows.contains { CFEqual($0, window) },
                "scan": ["strategy": options.strategy, "collapsed": options.collapse, "visited": scanned.visited,
                         "milliseconds": Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)] as [String: Any]]
        if let id = backgroundInput.windowID(window) {
            result["windowId"] = Int(id)
            if let onScreen = backgroundInput.isOnScreen(id) { result["windowOnScreen"] = onScreen }
        }
        return result
    }

    /// Safari may omit application AXFocusedUIElement while in the background.
    /// In that case require exactly one leaf of the window's live focused AX tree.
    func keyboardReceiver(_ element: AXUIElement, window: AXUIElement) -> Bool {
        let application = AXUIElementCreateApplication(targetPID)
        guard let focusedWindow = value(application, "AXFocusedWindow"), CFEqual(focusedWindow, window),
              backgroundInput.belongs(element, to: window) else { return false }
        if let focused = value(application, "AXFocusedUIElement"), CFGetTypeID(focused) == AXUIElementGetTypeID() {
            return CFEqual(focused, element)
        }
        var leaves: [AXUIElement] = []
        var visited: [CFHashCode: [AXUIElement]] = [:]
        var visitedCount = 0
        var valid = true
        let deadline = Date().addingTimeInterval(2)
        @discardableResult func walk(_ node: AXUIElement) -> Bool {
            if Date() > deadline || visitedCount > 2500 { valid = false; return false }
            let hash = CFHash(node)
            if visited[hash, default: []].contains(where: { CFEqual($0, node) }) { return false }
            visited[hash, default: []].append(node); visitedCount += 1
            var childrenValue: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(node, "AXChildren" as CFString, &childrenValue)
            if status != .success && status != .attributeUnsupported && status != .noValue { valid = false }
            var childFocused = false
            for child in childrenValue as? [AXUIElement] ?? [] { if walk(child) { childFocused = true } }
            let focused = (value(node, "AXFocused") as? Bool) == true
            if focused && !childFocused { leaves.append(node) }
            return focused || childFocused
        }
        walk(window)
        return valid && leaves.count == 1 && CFEqual(leaves[0], element)
    }

    func checkGeneration(_ request: [String: Any]) throws {
        guard let supplied = request["snapshotId"] as? String, !generation.isEmpty, supplied == generation,
              let app = NSRunningApplication(processIdentifier: targetPID), !app.isTerminated,
              app.launchDate == targetLaunch else {
            throw DriverFailure(code: "StaleTarget", message: "Observe the target again before acting.")
        }
    }

    func target(_ action: [String: Any]) throws -> AXUIElement {
        guard let ref = action["ref"] as? String, let saved = refs[ref],
              string(saved.element, "AXRole") == saved.role,
              name(saved.element) == saved.name else {
            throw DriverFailure(code: "StaleTarget", message: "The referenced control changed or disappeared.")
        }
        guard (value(saved.element, "AXEnabled") as? Bool) != false else {
            throw DriverFailure(code: "NotActionable", message: "The control is disabled.")
        }
        return saved.element
    }

    // Visual feedback is optional and does not replace semantic AX dispatch.
    func indicate(_ element: AXUIElement) {
        guard let frame = windowFrame(element), !frame.isEmpty,
              frame.minX.isFinite, frame.minY.isFinite,
              let start = CGEvent(source: nil)?.location,
              let primary = NSScreen.screens.first else { return }
        let destination = CGPoint(x: frame.midX, y: frame.midY)
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let steps = reduced ? 1 : 18
        for step in 1...steps {
            let t = Double(step) / Double(steps)
            let eased = t * t * (3 - 2 * t)
            CGWarpMouseCursorPosition(CGPoint(x: start.x + (destination.x - start.x) * eased,
                                             y: start.y + (destination.y - start.y) * eased))
            if !reduced { Thread.sleep(forTimeInterval: 0.012) }
        }
        let panel = NSPanel(contentRect: NSRect(x: destination.x - 22, y: primary.frame.maxY - destination.y - 22, width: 44, height: 44),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.animationBehavior = .none
        panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = false
        panel.ignoresMouseEvents = true; panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 44, height: 44))
        view.wantsLayer = true; view.layer?.cornerRadius = 22
        view.layer?.borderWidth = 3; view.layer?.borderColor = NSColor.systemGreen.cgColor
        view.layer?.backgroundColor = NSColor.systemGreen.withAlphaComponent(0.15).cgColor
        panel.isReleasedWhenClosed = false
        defer { panel.orderOut(nil); panel.close() }
        panel.contentView = view; panel.orderFrontRegardless()
        RunLoop.current.run(until: Date().addingTimeInterval(0.18))
        panel.orderOut(nil)
        RunLoop.current.run(until: Date().addingTimeInterval(0.03))
    }

    func execute(_ request: [String: Any]) throws -> [String: Any] {
        try requireAX(); try checkGeneration(request)
        try InputAdmission.shared.check()
        guard let action = request["action"] as? [String: Any], let kind = action["kind"] as? String else {
            throw DriverFailure(code: "InvalidRequest", message: "Missing action.")
        }
        guard foregroundAllowed || !["key", "click", "clickElement"].contains(kind) else {
            throw DriverFailure(code: "BackgroundOnly", message: "Physical input is disabled in background mode. Use semantic actions or an isolated desktop.")
        }
        if !foregroundAllowed && !takeover(request) && NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID {
            throw DriverFailure(code: "UserActiveInTarget", message: "The target app is currently foreground. Background automation yields to your work; retry after you leave this app, or allow takeover.")
        }
        if ["selectText", "scroll", "paste", "menu"].contains(kind) {
            defer { invalidate() }
            return try edit(action)
        }
        let result: AXError
        switch kind {
        case "press":
            let element = try target(action)
            guard actions(element).contains("AXPress") else { throw DriverFailure(code: "UnsupportedAction", message: "Control does not advertise AXPress.") }
            if foregroundAllowed && request["animate"] as? Bool == true { indicate(element) }
            // Traversal sets 150 ms on this very AX object. Actions need their own budget.
            // Web lists often put the working press on the row's content, not the row itself.
            var pressed = element
            if string(element, "AXRole") == "AXRow", let children = value(element, "AXChildren") as? [AXUIElement],
               let inner = children.first(where: { actions($0).contains("AXPress") }) { pressed = inner }
            AXUIElementSetMessagingTimeout(pressed, 3)
            result = AXUIElementPerformAction(pressed, "AXPress" as CFString)
        case "focus":
            let element = try target(action)
            var writable = DarwinBoolean(false)
            guard let window = targetWindow, backgroundInput.belongs(element, to: window),
                  string(element, "AXRole") != "AXSecureTextField", string(element, "AXSubrole") != "AXSecureTextField",
                  AXUIElementIsAttributeSettable(element, "AXFocused" as CFString, &writable) == .success, writable.boolValue else {
                throw DriverFailure(code: "UnsupportedAction", message: "Control does not expose writable focus in this window.")
            }
            result = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
        case "setValue", "insertText":
            let element = try target(action)
            guard let text = action["text"] as? String, text.utf8.count <= 16000,
                  string(element, "AXRole") != "AXSecureTextField", string(element, "AXSubrole") != "AXSecureTextField" else {
                throw DriverFailure(code: "InvalidRequest", message: "Invalid text or protected field.")
            }
            let attribute = kind == "setValue" ? "AXValue" : "AXSelectedText"
            var writable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(element, attribute as CFString, &writable) == .success && writable.boolValue else {
                throw DriverFailure(code: "UnsupportedAction", message: "Field does not support semantic text entry.")
            }
            if foregroundAllowed && request["animate"] as? Bool == true { indicate(element) }
            AXUIElementSetMessagingTimeout(element, 3)
            // Sliders, steppers and the like hold a number and refuse a string.
            if kind == "setValue", value(element, "AXValue") is NSNumber, !(value(element, "AXValue") is String), let number = Double(text.trimmingCharacters(in: .whitespaces)) {
                result = AXUIElementSetAttributeValue(element, attribute as CFString, NSNumber(value: number))
            } else {
                result = AXUIElementSetAttributeValue(element, attribute as CFString, text as CFString)
            }
        case "backgroundKey", "backgroundText":
            let element = try target(action)
            guard let window = targetWindow, let expectedID = backgroundInput.windowID(window),
                  backgroundInput.belongs(element, to: window),
                  (kind == "backgroundKey" || ["AXTextField", "AXTextArea", "AXComboBox"].contains(string(element, "AXRole"))),
                  string(element, "AXSubrole") != "AXSecureTextField" else {
                throw DriverFailure(code: "BackgroundUnavailable", message: "Background keyboard requires an exact non-protected editable control and window.")
            }
            guard keyboardReceiver(element, window: window) else {
                throw DriverFailure(code: "BackgroundUnavailable", message: "The exact keyboard receiver is ambiguous or no longer focused. Observe before retrying.")
            }
            guard let text = action["text"] as? String else { throw DriverFailure(code: "InvalidRequest", message: "Missing keyboard payload.") }
            // Keys sent to a window on another desktop are dropped without a trace. An empty field can take the text directly.
            if kind == "backgroundText", backgroundInput.isOnScreen(expectedID) == false,
               (value(element, "AXValue") as? String ?? "x").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                var writable = DarwinBoolean(false)
                if AXUIElementIsAttributeSettable(element, "AXValue" as CFString, &writable) == .success, writable.boolValue {
                    AXUIElementSetMessagingTimeout(element, 3)
                    result = AXUIElementSetAttributeValue(element, "AXValue" as CFString, text as CFString)
                    break
                }
            }
            try backgroundInput.keyboard(pid: targetPID, windowID: expectedID, key: kind == "backgroundKey" ? text : nil, text: kind == "backgroundText" ? text : nil)
            result = .success
        case "doubleClick", "rightClick", "hover", "drag":
            let element = try target(action)
            guard let window = targetWindow, let windowID = backgroundInput.windowID(window),
                  let bounds = windowFrame(window), let frame = windowFrame(element), !frame.isEmpty,
                  backgroundInput.belongs(element, to: window),
                  string(element, "AXRole") != "AXSecureTextField", string(element, "AXSubrole") != "AXSecureTextField" else {
                throw DriverFailure(code: "BackgroundUnavailable", message: "Gesture requires a fresh non-protected element inside the exact window.")
            }
            let point = CGPoint(x: frame.midX, y: frame.midY)
            var end = point
            if kind == "drag" {
                guard let targetRef = action["targetRef"] as? String else { throw DriverFailure(code: "InvalidRequest", message: "Drag requires targetRef.") }
                let destination = try target(["ref": targetRef])
                guard backgroundInput.belongs(destination, to: window), let targetFrame = windowFrame(destination), !targetFrame.isEmpty,
                      string(destination, "AXRole") != "AXSecureTextField", string(destination, "AXSubrole") != "AXSecureTextField" else {
                    throw DriverFailure(code: "BackgroundUnavailable", message: "Drag destination does not belong to the observed window.")
                }
                end = CGPoint(x: targetFrame.midX, y: targetFrame.midY)
            }
            try backgroundInput.gesture(pid: targetPID, windowID: windowID, frame: bounds, point: point, end: end, kind: kind)
            virtualCursor = end
            result = .success
        case "backgroundClick":
            let element = try target(action)
            guard let window = targetWindow, let windowID = backgroundInput.windowID(window),
                  let bounds = windowFrame(window), let frame = windowFrame(element), !frame.isEmpty,
                  backgroundInput.belongs(element, to: window),
                  string(element, "AXRole") != "AXSecureTextField", string(element, "AXSubrole") != "AXSecureTextField" else {
                throw DriverFailure(code: "BackgroundUnavailable", message: "Background click requires an exact window and non-protected control bounds.")
            }
            let point = CGPoint(x: frame.midX, y: frame.midY)
            if string(element, "AXRole") == "AXRow", try selectRow(containing: element) { result = .success; break }
            let bundle = NSRunningApplication(processIdentifier: targetPID)?.bundleURL
            let chromium = bundle.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path) } ?? false
            try backgroundInput.click(pid: targetPID, windowID: windowID, frame: bounds, point: point, chromium: chromium)
            virtualCursor = point
            result = .success
        case "clickElement":
            let element = try target(action)
            guard let frame = windowFrame(element), !frame.isEmpty,
                  let window = targetWindow, let bounds = windowFrame(window),
                  frame.midX.isFinite, frame.midY.isFinite,
                  bounds.contains(CGPoint(x: frame.midX, y: frame.midY)) else {
                throw DriverFailure(code: "NotActionable", message: "Control has no visible bounds inside the observed window.")
            }
            NSRunningApplication(processIdentifier: targetPID)?.activate(options: [])
            AXUIElementPerformAction(window, "AXRaise" as CFString)
            Thread.sleep(forTimeInterval: 0.15)
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID else {
                throw DriverFailure(code: "NotActionable", message: "Target app is not foreground.")
            }
            let point = CGPoint(x: frame.midX, y: frame.midY)
            var hit: AXUIElement?
            let status = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit)
            var matches = false
            if status == .success, var current = hit {
                for _ in 0..<50 {
                    var owner: pid_t = 0
                    AXUIElementGetPid(current, &owner)
                    let sameControl = owner == targetPID && string(current, "AXRole") == string(element, "AXRole") && name(current) == name(element) && windowFrame(current) == frame
                    if CFEqual(current, element) || sameControl { matches = true; break }
                    guard let parent = value(current, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
                    current = parent as! AXUIElement
                }
            }
            guard matches else { throw DriverFailure(code: "NotActionable", message: "Control center is occluded or hit testing does not match its ref (hit role: \(hit.map { string($0, "AXRole") } ?? "none"), AX status: \(status.rawValue)).") }
            if foregroundAllowed && request["animate"] as? Bool == true { indicate(element) }
            guard windowFrame(element) == frame,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID else {
                throw DriverFailure(code: "StaleTarget", message: "Target moved before pointer dispatch.")
            }
            guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
                  let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
                throw DriverFailure(code: "UnsupportedAction", message: "Could not create pointer events.")
            }
            down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
            result = .success
        case "key":
            let keys: [String: CGKeyCode] = ["Escape": 53, "Tab": 48, "Shift+Tab": 48,
                "Enter": 36, "Space": 49, "ArrowLeft": 123, "ArrowRight": 124,
                "ArrowDown": 125, "ArrowUp": 126, "Backspace": 51,
                "Home": 115, "End": 119, "PageUp": 116, "PageDown": 121, "Meta+A": 0]
            guard let key = action["text"] as? String, let code = keys[key], let window = targetWindow else {
                throw DriverFailure(code: "UnsupportedAction", message: "Unsupported named key or missing window.")
            }
            let application = AXUIElementCreateApplication(targetPID)
            if let raw = value(application, "AXFocusedUIElement"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
                let focused = raw as! AXUIElement
                guard string(focused, "AXRole") != "AXSecureTextField", string(focused, "AXSubrole") != "AXSecureTextField" else {
                    throw DriverFailure(code: "NotActionable", message: "Keyboard input is disabled in protected fields.")
                }
            }
            NSRunningApplication(processIdentifier: targetPID)?.activate(options: [])
            AXUIElementPerformAction(window, "AXRaise" as CFString)
            Thread.sleep(forTimeInterval: 0.15)
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID,
                  let focusedWindow = value(application, "AXFocusedWindow"), CFEqual(focusedWindow, window) else {
                throw DriverFailure(code: "StaleTarget", message: "The observed window is not focused. Observe again.")
            }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
                throw DriverFailure(code: "UnsupportedAction", message: "Could not create keyboard events.")
            }
            let flags: CGEventFlags = key == "Meta+A" ? .maskCommand : key == "Shift+Tab" ? .maskShift : []
            down.flags = flags; up.flags = flags
            down.postToPid(targetPID); up.postToPid(targetPID)
            result = .success
        case "click":
            guard request["foregroundApproved"] as? Bool == true,
                  captureGeneration == generation, let frame = captureFrame,
                  let x = action["x"] as? Double, let y = action["y"] as? Double,
                  x.isFinite, y.isFinite, x >= 0, y >= 0, x < frame.width, y < frame.height else {
                throw DriverFailure(code: "NotActionable", message: "A fresh screenshot and foreground approval are required for a pixel click.")
            }
            guard let window = targetWindow, windowFrame(window) == frame else {
                throw DriverFailure(code: "StaleTarget", message: "Window moved since capture.")
            }
            NSRunningApplication(processIdentifier: targetPID)?.activate(options: [])
            Thread.sleep(forTimeInterval: 0.15)
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID else {
                throw DriverFailure(code: "NotActionable", message: "Target app did not become foreground.")
            }
            let point = CGPoint(x: frame.minX + x, y: frame.minY + y)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            result = .success
        default:
            throw DriverFailure(code: "UnsupportedAction", message: "This driver supports press, setValue, insertText, named keys, and approved visual click.")
        }
        invalidate()
        if result != .success {
            throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the action (AX error \(result.rawValue)). It may have been delivered; inspect fresh state before retrying.", delivery: "dispatchedUnverified")
        }
        let route = ["press", "focus", "setValue", "insertText"].contains(kind) ? "ax" : ["clickElement", "key", "click"].contains(kind) ? "foreground" : "background"
        return ["delivery": "dispatchedUnverified", "route": route, "message": "Action dispatched. Verify with a new observation."]
    }

    func windowFrame(_ element: AXUIElement) -> CGRect? {
        Attributes.rect(value(element, "AXPosition"), value(element, "AXSize"))
    }

    func screenshot(_ request: [String: Any]) async throws -> [String: Any] {
        try checkGeneration(request)
        guard CGPreflightScreenCaptureAccess() else {
            throw DriverFailure(code: "ScreenRecordingDenied", message: "Visual fallback is optional. Enable Screen Recording to use it.")
        }
        if #available(macOS 14.0, *) {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let axWindow = targetWindow, let frame = windowFrame(axWindow) else { throw DriverFailure(code: "UnsupportedSurface", message: "Window geometry unavailable.") }
            let title = string(axWindow, "AXTitle")
            let expectedID = backgroundInput.windowID(axWindow)
            let matches = content.windows.filter { candidate in
                guard candidate.owningApplication?.processID == targetPID else { return false }
                if let expectedID { return candidate.windowID == expectedID }
                return candidate.title == title && abs(candidate.frame.width - frame.width) < 2 && abs(candidate.frame.height - frame.height) < 2
            }
            guard matches.count == 1, let window = matches.first else {
                throw DriverFailure(code: "AmbiguousTarget", message: "Could not bind capture to exactly one accessible window.")
            }
            let config = SCStreamConfiguration()
            config.width = max(1, Int(frame.width)); config.height = max(1, Int(frame.height))
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            config.ignoreGlobalClipSingleWindow = true
            var image: CGImage
            do {
                image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: window), configuration: config)
            } catch {
                // The one-shot capture fails for some windows that a stream reads fine.
                let streamed = try await capture(pid: targetPID, windowID: window.windowID, size: frame.size, maxEdge: Int(max(frame.width, frame.height)), after: lastInputHost).image
                guard let context = CGContext(data: nil, width: config.width, height: config.height, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw error }
                context.interpolationQuality = .high
                context.draw(streamed, in: CGRect(x: 0, y: 0, width: config.width, height: config.height))
                guard let scaled = context.makeImage() else { throw error }
                image = scaled
            }
            guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), data.count <= 6_000_000 else {
                throw DriverFailure(code: "CaptureFailed", message: "Screenshot encoding failed or image exceeds limit.")
            }
            lastCaptureImage = image
            captureFrame = frame; captureGeneration = generation
            return ["base64": data.base64EncodedString(), "width": config.width, "height": config.height, "origin": ["x": frame.minX, "y": frame.minY]]
        }
        throw DriverFailure(code: "UnsupportedPlatform", message: "Visual fallback requires macOS 14 or later.")
    }

    func detect(_ request: [String: Any], fromFile: Bool = false) async throws -> [String: Any] {
        let started = Date()
        let image: CGImage
        if fromFile {
            guard let path = request["imagePath"] as? String,
                  let attributes = try? FileManager.default.attributesOfItem(atPath: path),
                  let bytes = attributes[.size] as? Int, bytes <= 30_000_000,
                  let loaded = NSImage(contentsOfFile: path), let cg = loaded.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                throw DriverFailure(code: "InvalidImage", message: "Provide a readable image file under 30 MB.")
            }
            image = cg
        } else {
            _ = try await screenshot(request)
            guard let captured = lastCaptureImage else { throw DriverFailure(code: "CaptureFailed", message: "No image captured.") }
            image = captured
        }
        let threshold = request["threshold"] as? Double ?? 0.35
        guard threshold.isFinite && threshold >= 0.1 && threshold <= 1 else { throw DriverFailure(code: "InvalidRequest", message: "Detection threshold must be 0.1–1.") }
        let output = try await visualDetector.analyze(image, modelPath: request["modelPath"] as? String, threshold: Float(threshold))
        let prefix = fromFile ? "image-\(UUID().uuidString)" : generation
        let captureID = UUID().uuidString
        var regions: [[String: Any]] = []
        if !fromFile { visualRegions.removeAll(); visualCapturedAt = Date() }
        for (index, region) in output.regions.enumerated() {
            let ref = "\(prefix):visual:\(captureID):\(index)"
            if !fromFile, let digest = VisualDetector.patchDigest(image, bounds: region.bounds) { visualRegions[ref] = (region, digest) }
            regions.append(region.json(ref: ref))
        }
        var result: [String: Any] = ["snapshotId": fromFile ? prefix : generation,
            "width": image.width, "height": image.height, "regions": regions,
            "model": output.model, "actionable": !fromFile, "durationMs": Int(Date().timeIntervalSince(started) * 1000)]
        if let frame = captureFrame, !fromFile { result["origin"] = ["x": frame.minX, "y": frame.minY]; result["pointSize"] = ["width": frame.width, "height": frame.height] }
        if let warning = output.warning { result["warning"] = warning }
        if request["overlay"] as? Bool == true { result["overlay"] = VisualDetector.overlay(image, regions: output.regions) }
        else { result["image"] = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.base64EncodedString() }
        if let imageData = result["overlay"] as? String, imageData.utf8.count > 7_500_000 { result.removeValue(forKey: "overlay"); result["warning"] = "Overlay exceeds preview size limit; detections remain available." }
        if let imageData = result["image"] as? String, imageData.utf8.count > 7_500_000 { result.removeValue(forKey: "image"); result["warning"] = "Image exceeds preview size limit; detections remain available." }
        return result
    }

    func executeVisual(_ request: [String: Any]) async throws -> [String: Any] {
        try requireAX(); try checkGeneration(request)
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != targetPID else {
            throw DriverFailure(code: "UserActiveInTarget", message: "Visual background input yields while you use the target app.")
        }
        guard let action = request["action"] as? [String: Any], let ref = action["ref"] as? String,
              let saved = visualRegions[ref], let capturedAt = visualCapturedAt, Date().timeIntervalSince(capturedAt) < 15,
              captureGeneration == generation, let capturedFrame = captureFrame,
              let window = targetWindow, windowFrame(window) == capturedFrame,
              let windowID = backgroundInput.windowID(window) else {
            throw DriverFailure(code: "StaleTarget", message: "Visual target is missing, expired, or moved. Observe with visual detection again.")
        }
        guard let capturedImage = lastCaptureImage else { throw DriverFailure(code: "StaleTarget", message: "Capture is no longer available.") }
        let scaleX = capturedFrame.width / CGFloat(capturedImage.width)
        let scaleY = capturedFrame.height / CGFloat(capturedImage.height)
        let targetBounds = CGRect(x: capturedFrame.minX + saved.region.bounds.minX * scaleX, y: capturedFrame.minY + saved.region.bounds.minY * scaleY, width: saved.region.bounds.width * scaleX, height: saved.region.bounds.height * scaleY)
        for savedElement in refs.values {
            let element = savedElement.element
            let protected = savedElement.role == "AXSecureTextField" || string(element, "AXSubrole") == "AXSecureTextField"
            if protected, let bounds = windowFrame(element), bounds.intersects(targetBounds) {
                throw DriverFailure(code: "ProtectedTarget", message: "Visual input cannot target a protected field.")
            }
        }
        // Recheck pixels immediately before input; detections never authorize blind coordinates.
        _ = try await screenshot(["snapshotId": generation])
        guard let current = lastCaptureImage,
              VisualDetector.patchDigest(current, bounds: saved.region.bounds) == saved.digest,
              windowFrame(window) == capturedFrame else {
            throw DriverFailure(code: "VisualTargetChanged", message: "Pixels changed at the detected target. Re-observe before selecting it again.")
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != targetPID else {
            throw DriverFailure(code: "UserActiveInTarget", message: "You started using the target app during verification. No click sent.")
        }
        let point = CGPoint(x: targetBounds.midX, y: targetBounds.midY)
        try backgroundInput.click(pid: targetPID, windowID: windowID, frame: capturedFrame, point: point)
        invalidate(); visualRegions.removeAll(); lastCaptureImage = nil
        return ["delivery": "dispatchedUnverified", "route": "background", "message": "Visual region clicked in the background. Read fresh state to verify."]
    }

    /// Running apps with enough identity to tell same-named processes apart and
    /// to recognize a browser without knowing its brand.
    /// `brief` leaves out what only choosing a browser needs, which reads every app's bundle.
    func runningApps(brief: Bool = false) -> [[String: Any]] {
        let browser = brief ? nil : URL(string: "https://example.com").flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }?.standardizedFileURL
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        return Discovery.appOrder(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited }.map { app in
            var item: [String: Any] = ["pid": Int(app.processIdentifier), "name": app.localizedName ?? "Unknown",
                                       "kind": app.activationPolicy == .regular ? "regular" : "accessory"]
            if let id = app.bundleIdentifier { item["bundleId"] = id }
            if app.processIdentifier == front { item["frontmost"] = true }
            if !brief, let url = app.bundleURL {
                if Discovery.opensWebLinks(Bundle(url: url)?.infoDictionary ?? [:]) { item["opensWebLinks"] = true }
                if url.standardizedFileURL == browser { item["defaultBrowser"] = true }
            }
            return item
        })
    }

    func installedApps() -> [(id: String, name: String, url: URL)] {
        let roots = ["/Applications", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"]
        var found: [String: (id: String, name: String, url: URL)] = [:]
        for root in roots {
            guard let urls = try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: root), includingPropertiesForKeys: nil) else { continue }
            for url in urls where url.pathExtension == "app" {
                guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier else { continue }
                found[id] = (id, url.deletingPathExtension().lastPathComponent, url)
            }
        }
        return found.values.sorted { $0.name < $1.name }
    }

    // Remote desktop operations stay in this permission-owning helper. The broker
    // serializes physical input; participant cursors are overlays, not HID devices.
    func desktopWindows(onScreenOnly: Bool = true) throws -> [[String: Any]] {
        guard CGPreflightScreenCaptureAccess() else { throw DriverFailure(code: "permission_denied", message: "Grant Screen Recording to Opcode.") }
        let entries = CGWindowListCopyWindowInfo(onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return entries.compactMap { item in
            guard let id = item[kCGWindowNumber as String] as? Int,
                  let pid = item[kCGWindowOwnerPID as String] as? Int, pid > 0,
                  let bounds = item[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 0, rect.height > 0,
                  (item[kCGWindowLayer as String] as? Int) == 0 else { return nil }
            let frame = rect.integral
            return ["id": id, "pid": pid, "title": item[kCGWindowName as String] as? String ?? "",
                    "x": Double(frame.minX), "y": Double(frame.minY), "width": Int(frame.width), "height": Int(frame.height)]
        }
    }

    func desktopGeometry(_ request: [String: Any]) throws -> [String: Any] {
        guard let target = request["target"] as? [String: Any], let kind = target["kind"] as? String else {
            throw DriverFailure(code: "InvalidRequest", message: "Desktop target required.")
        }
        if kind == "display" {
            let id = CGMainDisplayID(), frame = CGDisplayBounds(id).integral
            return ["id": Int(id), "x": Double(frame.minX), "y": Double(frame.minY), "width": Int(frame.width), "height": Int(frame.height)]
        }
        guard kind == "window", let id = target["id"] as? Int,
              let window = try desktopWindows().first(where: { $0["id"] as? Int == id }) else {
            throw DriverFailure(code: "stale_observation", message: "Window is no longer visible.")
        }
        return window
    }

    func desktopState() -> [String: Any] {
        let cursor = CGEvent(source: nil)?.location ?? .zero
        var focus = 0
        if let app = NSWorkspace.shared.frontmostApplication {
            let ax = AXUIElementCreateApplication(app.processIdentifier)
            if let raw = value(ax, "AXFocusedWindow"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
                focus = Int(backgroundInput.windowID(raw as! AXUIElement) ?? 0)
            }
        }
        return ["focus": focus, "x": cursor.x, "y": cursor.y]
    }

    func desktopCapture(_ request: [String: Any]) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { throw DriverFailure(code: "permission_denied", message: "Grant Screen Recording to Opcode.") }
        guard #available(macOS 14.0, *) else { throw DriverFailure(code: "unsupported", message: "Remote desktop requires macOS 14 or later.") }
        let geometry = try desktopGeometry(request)
        let width = geometry["width"] as! Int, height = geometry["height"] as! Int
        guard width > 0, height > 0, width <= 8192, height <= 8192 else {
            throw DriverFailure(code: "unsupported", message: "Desktop dimensions exceed the capture limit.")
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let filter: SCContentFilter
        if (request["target"] as? [String: Any])?["kind"] as? String == "window" {
            guard let window = content.windows.first(where: { Int($0.windowID) == geometry["id"] as? Int }) else {
                throw DriverFailure(code: "stale_observation", message: "Window disappeared before capture.")
            }
            filter = SCContentFilter(desktopIndependentWindow: window)
        } else {
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
                throw DriverFailure(code: "display_unavailable", message: "Primary display is unavailable.")
            }
            filter = SCContentFilter(display: display, excludingWindows: [])
        }
        let config = SCStreamConfiguration()
        config.width = width; config.height = height; config.showsCursor = false
        config.ignoreShadowsSingleWindow = true; config.ignoreGlobalClipSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard NSDictionary(dictionary: geometry).isEqual(to: try desktopGeometry(request)),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), png.count <= 12_000_000 else {
            throw DriverFailure(code: "stale_observation", message: "Display changed during capture or image exceeds limit.")
        }
        var sample = [UInt8](repeating: 0, count: 64 * 48 * 4)
        let sampled = sample.withUnsafeMutableBytes { bytes -> Bool in
            guard let context = CGContext(data: bytes.baseAddress, width: 64, height: 48, bitsPerComponent: 8, bytesPerRow: 64 * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 64, height: 48)); return true
        }
        guard sampled else { throw DriverFailure(code: "CaptureFailed", message: "Could not sample desktop frame.") }
        return ["geometry": geometry, "base64": png.base64EncodedString(), "sample": Data(sample).base64EncodedString()]
    }

    func desktopInput(_ request: [String: Any]) throws -> [String: Any] {
        try requireAX()
        guard request["foregroundApproved"] as? Bool == true,
              let action = request["action"] as? [String: Any], let kind = action["kind"] as? String else {
            throw DriverFailure(code: "permission_denied", message: "Desktop input requires explicit foreground approval.")
        }
        let releasing = kind == "keyUp" || kind == "buttonUp"
        let geometry = try desktopGeometry(request)
        if !releasing {
            try InputAdmission.shared.check()
            guard let expected = request["expectedGeometry"] as? [String: Any], NSDictionary(dictionary: expected).isEqual(to: geometry) else {
                throw DriverFailure(code: "stale_observation", message: "Desktop geometry changed before input.")
            }
            if (request["target"] as? [String: Any])?["kind"] as? String == "window", kind != "focus" {
                guard desktopState()["focus"] as? Int == geometry["id"] as? Int else {
                    throw DriverFailure(code: "stale_observation", message: "Focus the target window and observe again before physical input.")
                }
            }
            if let app = NSWorkspace.shared.frontmostApplication {
                let ax = AXUIElementCreateApplication(app.processIdentifier)
                if let raw = value(ax, "AXFocusedUIElement"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
                    let field = raw as! AXUIElement
                    guard string(field, "AXRole") != "AXSecureTextField", string(field, "AXSubrole") != "AXSecureTextField" else {
                        throw DriverFailure(code: "permission_denied", message: "Remote input is disabled in protected fields.")
                    }
                }
            }
        }
        guard let originX = geometry["x"] as? Double, let originY = geometry["y"] as? Double else {
            throw DriverFailure(code: "stale_observation", message: "Desktop coordinate origin is unavailable.")
        }
        let origin = CGPoint(x: originX, y: originY)
        let width = geometry["width"] as! Int, height = geometry["height"] as! Int
        if (request["target"] as? [String: Any])?["kind"] as? String == "window", ["scroll", "buttonDown"].contains(kind) {
            let bounds = CGRect(x: origin.x, y: origin.y, width: Double(width), height: Double(height))
            guard let cursor = CGEvent(source: nil)?.location, bounds.contains(cursor) else {
                throw DriverFailure(code: "stale_observation", message: "Hover inside the target window and observe again before scrolling or holding a button.")
            }
        }
        func point(_ x: String, _ y: String) throws -> CGPoint {
            guard let px = action[x] as? Double, let py = action[y] as? Double,
                  px.isFinite, py.isFinite, px >= 0, py >= 0, px < Double(width), py < Double(height) else {
                throw DriverFailure(code: "invalid_coordinates", message: "Input must be inside the observed image.")
            }
            return CGPoint(x: origin.x + px, y: origin.y + py)
        }
        func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, count: Int64 = 1) throws {
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button) else {
                throw DriverFailure(code: "unsupported", message: "Could not allocate mouse event.", delivery: "unknown")
            }
            event.flags = desktopHeldModifiers
            event.setIntegerValueField(.mouseEventClickState, value: count); event.post(tap: .cghidEventTap)
        }
        func code(_ key: String) -> CGKeyCode? { desktopKeyCodes[key] ?? (key.count == 1 ? desktopKeyCodes[key.lowercased()] : nil) }
        func keyboard(_ key: String, _ down: Bool, _ flags: CGEventFlags = []) throws {
            guard let c = code(key), let event = CGEvent(keyboardEventSource: nil, virtualKey: c, keyDown: down) else {
                throw DriverFailure(code: "unsupported", message: "Unsupported named key.")
            }
            event.flags = flags.union(desktopHeldModifiers); event.post(tap: .cghidEventTap)
        }
        switch kind {
        case "click", "doubleClick", "rightClick", "hover", "drag":
            let start = try point("x", "y")
            let end = kind == "drag" ? try point("toX", "toY") : start
            if kind == "hover" { try mouse(.mouseMoved, start) }
            else if kind == "rightClick" { try mouse(.rightMouseDown, start, .right); try mouse(.rightMouseUp, start, .right) }
            else {
                let count = kind == "doubleClick" ? 2 : 1
                for index in 1...count {
                    try mouse(.leftMouseDown, start, count: Int64(index))
                    if kind == "drag" {
                        for step in 1...12 {
                            let f = Double(step) / 12
                            try mouse(.leftMouseDragged, CGPoint(x: start.x + (end.x - start.x) * f, y: start.y + (end.y - start.y) * f))
                            Thread.sleep(forTimeInterval: 0.01)
                        }
                    }
                    try mouse(.leftMouseUp, end, count: Int64(index))
                }
            }
        case "buttonDown", "buttonUp":
            guard let button = action["button"] as? Int, (1...3).contains(button) else { throw DriverFailure(code: "InvalidRequest", message: "Invalid button.") }
            let p = CGEvent(source: nil)?.location ?? .zero
            let down = kind == "buttonDown"
            try mouse(button == 1 ? (down ? .leftMouseDown : .leftMouseUp) : button == 3 ? (down ? .rightMouseDown : .rightMouseUp) : (down ? .otherMouseDown : .otherMouseUp), p, button == 1 ? .left : button == 3 ? .right : .center)
        case "key", "keyDown", "keyUp":
            guard let key = action["key"] as? String else { throw DriverFailure(code: "InvalidRequest", message: "Missing key.") }
            let parts = key.components(separatedBy: "+")
            guard !parts.isEmpty, parts.allSatisfy({ code($0) != nil }), kind == "key" || parts.count == 1 else {
                throw DriverFailure(code: "unsupported", message: "Unsupported key combination.")
            }
            let modifiers: [String: CGEventFlags] = ["Meta": .maskCommand, "Control": .maskControl, "Alt": .maskAlternate, "Shift": .maskShift]
            if kind == "key" {
                guard parts.dropLast().allSatisfy({ modifiers[$0] != nil }) else { throw DriverFailure(code: "unsupported", message: "Only modifiers may precede a key.") }
                let flags = parts.dropLast().reduce(CGEventFlags()) { $0.union(modifiers[$1] ?? []) }
                try keyboard(parts.last!, true, flags); try keyboard(parts.last!, false, flags)
            } else {
                if let modifier = modifiers[key] {
                    if kind == "keyDown" { desktopHeldModifiers.insert(modifier) } else { desktopHeldModifiers.remove(modifier) }
                }
                try keyboard(key, kind == "keyDown")
            }
        case "text":
            guard let text = action["text"] as? String, !text.isEmpty, text.utf16.count <= 16000, !text.contains("\0") else { throw DriverFailure(code: "InvalidRequest", message: "Invalid text.") }
            // Quartz limits Unicode payloads; chunk on Unicode scalar boundaries.
            var chunks: [[UInt16]] = [[]]
            for scalar in text.unicodeScalars {
                let units = Array(String(scalar).utf16)
                if chunks[chunks.count - 1].count + units.count > 20 { chunks.append([]) }
                chunks[chunks.count - 1].append(contentsOf: units)
            }
            for units in chunks {
                guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { throw DriverFailure(code: "unsupported", message: "Could not allocate text event.", delivery: "unknown") }
                units.withUnsafeBufferPointer { buffer in
                    down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!); up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!)
                }
                down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
            }
        case "scroll":
            guard let amount = action["amount"] as? Int, (-30...30).contains(amount), let axis = action["axis"] as? String, ["x", "y"].contains(axis),
                  let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: axis == "y" ? Int32(-amount) : 0, wheel2: axis == "x" ? Int32(-amount) : 0, wheel3: 0) else { throw DriverFailure(code: "InvalidRequest", message: "Invalid scroll.") }
            event.post(tap: .cghidEventTap)
        case "focus":
            guard let id = action["windowId"] as? Int, let item = try desktopWindows().first(where: { $0["id"] as? Int == id }), let pid = item["pid"] as? Int else { throw DriverFailure(code: "stale_observation", message: "Window disappeared.") }
            let ax = AXUIElementCreateApplication(pid_t(pid))
            guard let windows = value(ax, "AXWindows") as? [AXUIElement], let window = windows.first(where: { backgroundInput.windowID($0) == CGWindowID(id) }) else { throw DriverFailure(code: "unsupported", message: "Window is not accessible.") }
            NSRunningApplication(processIdentifier: pid_t(pid))?.activate(options: [])
            guard AXUIElementPerformAction(window, "AXRaise" as CFString) == .success else { throw DriverFailure(code: "ActionOutcomeUnknown", message: "Window focus unconfirmed.", delivery: "unknown") }
        default: throw DriverFailure(code: "unsupported", message: "Unsupported desktop action.")
        }
        return ["delivery": "dispatchedUnverified"]
    }

    func handle(_ request: [String: Any]) async throws -> Any {
        switch request["method"] as? String {
        case "resumeInput": try InputAdmission.shared.resume(); return ["resumed":true]
        case "requestInputMonitoring": return ["granted":CGRequestListenEventAccess()]
        case "desktopKeys": return desktopKeyCodes.keys.sorted()
        case "desktopLock": return try acquireDesktopBrokerLock()
        case "desktopGeometry": return try desktopGeometry(request)
        case "desktopWindows": return try desktopWindows()
        case "desktopState": return desktopState()
        case "desktopCapture": return try await desktopCapture(request)
        case "desktopInput": return try desktopInput(request)
        case "installedApps": return installedApps().map { ["id": $0.id, "name": $0.name] }
        case "launchApp":
            try InputAdmission.shared.check()
            guard let id = request["appId"] as? String, let target = installedApps().first(where: { $0.id == id }) else {
                throw DriverFailure(code: "UnknownApp", message: "Application is not in the installed catalog.")
            }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = foregroundAllowed
            // A Chromium app stops drawing and updating its controls while hidden or on another desktop,
            // so what is read there would be a step behind. These keep it current; other apps ignore them.
            if ["Electron Framework.framework", "Chromium Embedded Framework.framework", "Google Chrome Framework.framework", "Microsoft Edge Framework.framework", "Brave Browser Framework.framework"]
                .contains(where: { FileManager.default.fileExists(atPath: target.url.appendingPathComponent("Contents/Frameworks/\($0)").path) }) {
                configuration.arguments = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"]
            }
            let running = try await NSWorkspace.shared.openApplication(at: target.url, configuration: configuration)
            // NSWorkspace can return before the app has finished initializing.
            // Wait for readiness without bringing its window forward.
            for _ in 0..<30 {
                if running.isFinishedLaunching || running.isTerminated { break }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            for _ in 0..<(foregroundAllowed ? 10 : 0) {
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier { break }
                try await Task.sleep(nanoseconds: 100_000_000)
            }
            return ["pid": Int(running.processIdentifier), "ready": running.isFinishedLaunching && !running.isTerminated, "active": NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier]
        case "windows":
            try requireAX()
            guard let pid = request["pid"] as? Int, pid > 0, pid <= Int(Int32.max) else { throw DriverFailure(code: "InvalidRequest", message: "Select an application.") }
            let app = AXUIElementCreateApplication(pid_t(pid))
            AXUIElementSetMessagingTimeout(app, 1.5)
            var candidates = value(app, "AXWindows") as? [AXUIElement] ?? []
            for attribute in ["AXFocusedWindow", "AXMainWindow"] {
                if let raw = value(app, attribute), CFGetTypeID(raw) == AXUIElementGetTypeID() { candidates.append(raw as! AXUIElement) }
            }
            var ids = Set<CGWindowID>()
            let main = value(app, "AXMainWindow")
            return Discovery.windowOrder(candidates.compactMap { window -> [String: Any]? in
                guard let id = backgroundInput.windowID(window), ids.insert(id).inserted else { return nil }
                var item: [String: Any] = ["windowId": Int(id), "title": string(window, "AXTitle"), "minimized": (value(window, "AXMinimized") as? Bool) ?? false]
                if let onScreen = backgroundInput.isOnScreen(id) { item["onScreen"] = onScreen }
                if let main, CFEqual(main, window) { item["main"] = true }
                let subrole = string(window, "AXSubrole")
                if !subrole.isEmpty { item["subrole"] = subrole }
                if let frame = windowFrame(window) { item["width"] = Double(frame.width); item["height"] = Double(frame.height) }
                return item
            })
        case "inputState":
            let cursor = CGEvent(source: nil)?.location ?? .zero
            return ["foregroundPID": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
                    "cursor": ["x": cursor.x, "y": cursor.y],
                    "hardwareMouseMoves": CGEventSource.counterForEventType(.hidSystemState, eventType: .mouseMoved),
                    "backgroundPointerAvailable": backgroundInput.supportsPointer(),
                    "virtualCursor": virtualCursor.map { ["x": $0.x, "y": $0.y] } as Any? ?? NSNull()]
        case "status":
            _ = InputAdmission.shared
            return ["protocol": 2, "inputPolicy": Self.defaultPolicy, "inputMonitoring": CGPreflightListenEventAccess(), "inputListener": InputAdmission.shared.status["inputMonitoring"] ?? false, "inputPaused": InputAdmission.shared.status["inputPaused"] ?? false, "accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "platform": "macOS", "visual": ["ocr": true, "modelInstalled": FileManager.default.fileExists(atPath: VisualDetector.defaultModelPath), "modelPath": VisualDetector.defaultModelPath]]
        case "requestAccessibility":
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return ["granted": AXIsProcessTrustedWithOptions(options)]
        case "requestScreenRecording": return ["granted": CGRequestScreenCaptureAccess()]
        case "apps":
            return runningApps(brief: request["brief"] as? Bool ?? false)
        case "snapshot":
            guard let pid = request["pid"] as? Int, pid > 0, pid <= Int(Int32.max) else { throw DriverFailure(code: "InvalidRequest", message: "Select an application.") }
            // Right after input, give the app time to show its effect. Otherwise the
            // main thread was free while this request was awaited, so nothing is pending.
            if let lastInput, Date().timeIntervalSince(lastInput) < 1 { try await Task.sleep(nanoseconds: 100_000_000) }
            let requestedID: CGWindowID?
            if let id = request["windowId"] as? Int {
                guard id > 0, let exact = CGWindowID(exactly: id) else { throw DriverFailure(code: "InvalidRequest", message: "Invalid window ID.") }
                requestedID = exact
            } else { requestedID = nil }
            return try await snapshot(pid_t(pid), windowID: requestedID, options: ScanOptions(request))
        case "observe":
            guard let pid = request["pid"] as? Int, pid > 0, pid <= Int(Int32.max) else { throw DriverFailure(code: "InvalidRequest", message: "Select an application.") }
            let requestedID: CGWindowID?
            if let id = request["windowId"] as? Int {
                guard id > 0, let exact = CGWindowID(exactly: id) else { throw DriverFailure(code: "InvalidRequest", message: "Invalid window ID.") }
                requestedID = exact
            } else { requestedID = nil }
            await settle(pid_t(pid))
            var result = try await snapshot(pid_t(pid), windowID: requestedID, options: ScanOptions(request))
            if request["image"] as? Bool ?? true { await attachImage(to: &result, maxEdge: Self.maxEdge(request)) }
            return result
        case "captureWindow":
            // Pixels only: needs Screen Recording, reads no accessibility and changes no refs.
            guard let pid = request["pid"] as? Int, pid > 0, let id = request["windowId"] as? Int, id > 0,
                  let window = try desktopWindows(onScreenOnly: false).first(where: { $0["id"] as? Int == id && $0["pid"] as? Int == pid }),
                  let width = window["width"] as? Int, let height = window["height"] as? Int else {
                throw DriverFailure(code: "StaleTarget", message: "Capture requires an exact PID and one of its windows.")
            }
            let started = WindowCapture.now()
            let captured = try await capture(pid: pid_t(pid), windowID: CGWindowID(id), size: CGSize(width: width, height: height), maxEdge: Self.maxEdge(request),
                                             after: (request["fresh"] as? Bool ?? false) ? started : nil)
            guard let data = Self.jpeg(captured.image), data.count <= 4_000_000 else { throw DriverFailure(code: "CaptureFailed", message: "Image encoding failed or exceeds the limit.") }
            return ["image": ["data": data.base64EncodedString(), "mimeType": "image/jpeg", "width": captured.image.width, "height": captured.image.height, "current": captured.current],
                    "frame": ["x": window["x"] as? Double ?? 0, "y": window["y"] as? Double ?? 0, "width": width, "height": height],
                    "imageScale": Double(captured.image.width) / Double(width)]
        case "batch": return try await batch(request)
        case "changes":
            if request["stop"] as? Bool == true { closeChangeWatch(); return ["stopped": true] }
            try requireAX()
            guard let pid = request["pid"] as? Int, pid > 0, pid <= Int(Int32.max) else { throw DriverFailure(code: "InvalidRequest", message: "Select an application.") }
            if changeWatch?.pid != pid_t(pid) { closeChangeWatch(); changeWatch = ChangeWatch(pid: pid_t(pid)) }
            guard let watch = changeWatch else { throw DriverFailure(code: "ObservationFailed", message: "Cannot watch this app.") }
            // Short turns: the connection answers nothing else meanwhile.
            if let seen = request["after"] as? Int {
                await watch.next(after: seen, milliseconds: min(1000, max(0, request["timeoutMs"] as? Int ?? 0)))
            }
            return ["count": watch.count, "watching": watch.watching]
        case "detect": return try await detect(request)
        case "detectImage": return try await detect(request, fromFile: true)
        case "execute":
            let seen = watchChanges()
            let result = try await perform(request)
            await settle(after: seen, milliseconds: 150)
            return result
        case "screenshot": return try await screenshot(request)
        case "previewFrame":
            guard CGPreflightScreenCaptureAccess() else {
                throw DriverFailure(code: "ScreenRecordingDenied", message: "Enable Screen Recording for Opcode to watch this window.")
            }
            guard let pid = request["pid"] as? Int, pid > 0,
                  let id = request["windowId"] as? Int, id > 0 else {
                throw DriverFailure(code: "InvalidRequest", message: "Preview requires an exact PID and window ID.")
            }
            var after = request["after"] as? Int ?? 0
            if windowPreview?.active != true || windowPreview?.pid != pid_t(pid) || windowPreview?.windowID != CGWindowID(id) {
                closePreview()
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == CGWindowID(id) && $0.owningApplication?.processID == pid_t(pid) }) else {
                    throw DriverFailure(code: "StaleTarget", message: "The watched window no longer belongs to this app.")
                }
                let preview = WindowPreview(window: window)
                try await preview.start(window: window)
                windowPreview = preview; after = 0
            }
            return try await windowPreview!.next(after: after)
        case "previewStop": closePreview(); return ["stopped": true]
        case "cancel": holdRefs = false; invalidate(); return ["cancelled": true]
        default: throw DriverFailure(code: "InvalidRequest", message: "Unknown method.")
        }
    }
}

#if !CU_HELPER
@main struct Main {
    @MainActor static func main() async {
        let driver = Driver()
        // Do not block the main actor on stdin: AppKit/NSWorkspace must process
        // application lifecycle notifications between protocol requests.
        while let line = await Task.detached(priority: .userInitiated, operation: { readLine() }).value {
            var id = ""
            var envelope: [String: Any]
            do {
                guard line.utf8.count <= 128_000, let data = line.data(using: .utf8),
                      let request = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let requestID = request["id"] as? String else { throw DriverFailure(code: "InvalidRequest", message: "Invalid request envelope.") }
                id = requestID
                envelope = ["id": id, "ok": true, "data": try await driver.handle(request)]
            } catch let failure as DriverFailure {
                envelope = ["id": id, "ok": false, "error": ["code": failure.code, "message": failure.message, "delivery": failure.delivery]]
            } catch {
                envelope = ["id": id, "ok": false, "error": ["code": "DriverError", "message": error.localizedDescription, "delivery": "notDispatched"]]
            }
            if let data = try? JSONSerialization.data(withJSONObject: envelope, options: [.sortedKeys]), let output = String(data: data, encoding: .utf8) {
                print(output); fflush(stdout)
            }
        }
    }
}

#endif
