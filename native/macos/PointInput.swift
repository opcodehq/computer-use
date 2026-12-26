import AppKit
import Carbon
import ApplicationServices

/// A pointer gesture at a screen point.
enum Gesture {
    case click(count: Int, right: Bool)
    case hover
    case drag(to: CGPoint)
    case scroll(dx: Int, dy: Int)
}

/// Actions addressed by a point in the latest image, or by nothing but the
/// target window, for apps whose accessibility tree does not name what is on screen.
///
/// Each action takes the least intrusive route that can deliver it:
/// accessibility, then events sent to the app in the background, then, only
/// when the request allows takeover, real input with the app brought forward.
extension Driver {
    static let pointKinds: Set<String> = ["clickPoint", "dragPoint", "scrollPoint", "typeText", "pressKey"]
    static let routes: Set<String> = ["ax", "background", "foreground"]
    static func maxEdge(_ request: [String: Any]) -> Int { min(2560, max(480, request["maxEdge"] as? Int ?? 1280)) }

    /// Starts counting the target's announced changes. Nil when it announces none.
    func watchChanges() -> Int? {
        guard targetPID > 0 else { return nil }
        if changeWatch?.pid != targetPID { closeChangeWatch(); changeWatch = ChangeWatch(pid: targetPID) }
        guard let watch = changeWatch, watch.watching else { return nil }
        return watch.count
    }
    /// Waits for the app to show an action's effect: until its announced changes
    /// go quiet, and never longer than `milliseconds`. An app that announces
    /// nothing gets the whole wait.
    func settle(after seen: Int?, milliseconds: Int) async {
        let limit = UInt64(max(0, milliseconds)) * 1_000_000
        guard let watch = changeWatch, watch.watching, let seen else { try? await Task.sleep(nanoseconds: limit); return }
        let deadline = DispatchTime.now().uptimeNanoseconds + limit
        func left() -> Int { Int((deadline - min(deadline, DispatchTime.now().uptimeNanoseconds)) / 1_000_000) }
        try? await Task.sleep(nanoseconds: min(limit, 20_000_000))
        await watch.next(after: seen, milliseconds: left())
        var last = watch.count
        while left() > 0 {
            await watch.next(after: last, milliseconds: min(40, left()))
            if watch.count == last { break }
            last = watch.count
        }
    }
    /// Before reading: an app that announces nothing may still be drawing.
    func settle(_ pid: pid_t) async {
        guard let lastInput, Date().timeIntervalSince(lastInput) < 1 else { return }
        if changeWatch?.pid == pid, changeWatch?.watching == true { return }
        try? await Task.sleep(nanoseconds: 100_000_000)
    }

    /// One action, by whichever route. Never waits for its effect.
    func perform(_ request: [String: Any]) async throws -> [String: Any] {
        lastInput = Date(); lastInputHost = WindowCapture.now()
        guard let action = request["action"] as? [String: Any], let kind = action["kind"] as? String else {
            throw DriverFailure(code: "InvalidRequest", message: "Missing action.")
        }
        if let route = request["route"] as? String, !Self.routes.contains(route) {
            throw DriverFailure(code: "InvalidRequest", message: "route must be ax, background or foreground.")
        }
        defer { if request["restore"] as? Bool == true, !holdRefs { restoreFocus() } }
        if kind == "visualClick" { return try await executeVisual(request) }
        if Self.pointKinds.contains(kind) {
            try requireAX(); try checkGeneration(request); try InputAdmission.shared.check()
            defer { invalidate() }
            return try await pointAction(kind, action, request)
        }
        do { return try execute(request) }
        catch let failure as DriverFailure where failure.code == "WindowOffScreen" && failure.delivery == "notDispatched" && takeover(request) {
            // Nothing was sent, and the refs are still held: the same element by real input.
            defer { invalidate() }
            return try await foregroundElement(kind, action, request)
        }
    }

    /// A ref-addressed pointer gesture that the background route refused.
    private func foregroundElement(_ kind: String, _ action: [String: Any], _ request: [String: Any]) async throws -> [String: Any] {
        let element = try target(action)
        guard let frame = windowFrame(element), !frame.isEmpty else {
            throw DriverFailure(code: "NotActionable", message: "Control has no bounds to point at.")
        }
        let point = CGPoint(x: frame.midX, y: frame.midY)
        let gesture: Gesture
        switch kind {
        case "backgroundClick": gesture = .click(count: 1, right: false)
        case "doubleClick": gesture = .click(count: 2, right: false)
        case "rightClick": gesture = .click(count: 1, right: true)
        case "hover": gesture = .hover
        case "drag":
            guard let ref = action["targetRef"] as? String, let end = windowFrame(try target(["ref": ref])), !end.isEmpty else {
                throw DriverFailure(code: "InvalidRequest", message: "Drag requires a targetRef with bounds.")
            }
            gesture = .drag(to: CGPoint(x: end.midX, y: end.midY))
        default: throw DriverFailure(code: "WindowOffScreen", message: "This action has no foreground route. No input sent.")
        }
        let route = try await pointer(gesture, at: point, request: ["policy": "takeover", "route": "foreground"])
        return ["delivery": "dispatchedUnverified", "route": route]
    }

    /// A point in the latest image, as a screen point.
    private func screenPoint(_ action: [String: Any], _ x: String, _ y: String) throws -> CGPoint {
        guard captureGeneration == generation, let frame = captureFrame, let image = lastCaptureImage,
              let px = action[x] as? Double, let py = action[y] as? Double, px.isFinite, py.isFinite,
              px >= 0, py >= 0, px < Double(image.width), py < Double(image.height) else {
            throw DriverFailure(code: "InvalidRequest", message: "Point actions need coordinates inside the image of the latest observation. Observe with an image first.")
        }
        guard let window = targetWindow, windowFrame(window) == frame else {
            throw DriverFailure(code: "StaleTarget", message: "The window moved or resized since it was observed. Observe again.")
        }
        return CGPoint(x: frame.minX + px * frame.width / CGFloat(image.width), y: frame.minY + py * frame.height / CGFloat(image.height))
    }

    private func pointAction(_ kind: String, _ action: [String: Any], _ request: [String: Any]) async throws -> [String: Any] {
        if !foregroundAllowed && !takeover(request) && NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID {
            throw DriverFailure(code: "UserActiveInTarget", message: "The target app is currently foreground. Background automation yields to your work; retry after you leave this app, or allow takeover.")
        }
        let route: String
        switch kind {
        case "clickPoint":
            let count = action["count"] as? Int ?? 1
            let button = action["button"] as? String ?? "left"
            guard (1...2).contains(count), ["left", "right"].contains(button), !(count == 2 && button == "right") else {
                throw DriverFailure(code: "InvalidRequest", message: "Click supports a left single or double click, or a right click.")
            }
            let point = try screenPoint(action, "x", "y")
            if action["hover"] as? Bool == true { route = try await pointer(.hover, at: point, request: request) }
            else { route = try await pointer(.click(count: count, right: button == "right"), at: point, request: request) }
        case "dragPoint":
            route = try await pointer(.drag(to: try screenPoint(action, "toX", "toY")), at: try screenPoint(action, "x", "y"), request: request)
        case "scrollPoint":
            guard let dx = action["dx"] as? Int ?? Optional(0), let dy = action["dy"] as? Int ?? Optional(0),
                  (-30...30).contains(dx), (-30...30).contains(dy), dx != 0 || dy != 0 else {
                throw DriverFailure(code: "InvalidRequest", message: "Scroll needs dx or dy between -30 and 30 lines.")
            }
            route = try await pointer(.scroll(dx: dx, dy: dy), at: try screenPoint(action, "x", "y"), request: request)
        case "typeText":
            guard let text = action["text"] as? String, !text.isEmpty, text.utf8.count <= 16000, !text.contains("\0") else {
                throw DriverFailure(code: "InvalidRequest", message: "Text must contain 1–16000 UTF-8 bytes.")
            }
            route = try await keyboard(strokes: [], text: text, request: request)
        case "pressKey":
            guard let key = action["key"] as? String else { throw DriverFailure(code: "InvalidRequest", message: "Missing key.") }
            route = try await keyboard(strokes: [try stroke(key)], text: nil, request: request)
        default: throw DriverFailure(code: "UnsupportedAction", message: "Unknown point action.")
        }
        return ["delivery": "dispatchedUnverified", "route": route]
    }

    /// "Meta+Shift+a" as a key code and its modifiers.
    func stroke(_ key: String) throws -> (CGKeyCode, CGEventFlags) {
        let modifiers: [String: CGEventFlags] = ["Meta": .maskCommand, "Control": .maskControl, "Alt": .maskAlternate, "Option": .maskAlternate, "Shift": .maskShift]
        let parts = key.components(separatedBy: "+")
        guard let last = parts.last, !last.isEmpty,
              let code = desktopKeyCodes[last] ?? (last.count == 1 ? desktopKeyCodes[last.lowercased()] : nil),
              parts.dropLast().allSatisfy({ modifiers[$0] != nil }) else {
            throw DriverFailure(code: "InvalidRequest", message: "Unsupported key. Use a named key or one character, with Meta, Control, Alt or Shift before it.")
        }
        return (code, parts.dropLast().reduce(CGEventFlags()) { $0.union(modifiers[$1] ?? []) })
    }

    private func hit(_ point: CGPoint) -> AXUIElement? {
        var element: AXUIElement?
        let application = AXUIElementCreateApplication(targetPID)
        AXUIElementSetMessagingTimeout(application, 0.5)
        guard AXUIElementCopyElementAtPosition(application, Float(point.x), Float(point.y), &element) == .success else { return nil }
        return element
    }
    private func secure(_ element: AXUIElement) -> Bool {
        let role = string(element, "AXRole")
        // A control that will not say what it is gets no input.
        return role.isEmpty || role == "AXSecureTextField" || string(element, "AXSubrole") == "AXSecureTextField"
    }
    /// The control holding the keyboard, checked for protection. An app that
    /// will not name it is trusted only when nothing points at a password field.
    private func refuseProtectedFocus(_ application: AXUIElement) throws -> AXUIElement? {
        let focused = value(application, "AXFocusedUIElement").flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
        let protected: Bool
        if let focused { protected = secure(focused) }
        else {
            protected = IsSecureEventInputEnabled() || refs.values.contains {
                $0.role == "AXSecureTextField" && (value($0.element, "AXFocused") as? Bool) != false
            }
        }
        if protected { throw DriverFailure(code: "ProtectedTarget", message: "Keyboard input is disabled in protected fields.") }
        return focused
    }
    /// Real input lands on whatever is on top. Refuse unless that is the target app.
    private func requireUncovered(_ point: CGPoint) throws {
        var count: UInt32 = 0
        guard CGGetDisplaysWithPoint(point, 0, nil, &count) == .success, count > 0 else {
            throw DriverFailure(code: "WindowOffScreen", message: "That point is outside every display. Move the window fully onto a display. No input sent.")
        }
        var owner: pid_t = 0
        var top: AXUIElement?
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.5)
        if AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &top) == .success, let top {
            AXUIElementGetPid(top, &owner)
        } else if let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            // Front to back; the first ordinary window under the point is what a click reaches.
            for window in windows where window[kCGWindowLayer as String] as? Int == 0 {
                guard let bounds = (window[kCGWindowBounds as String] as? NSDictionary).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }), bounds.contains(point) else { continue }
                owner = pid_t(window[kCGWindowOwnerPID as String] as? Int ?? 0); break
            }
        }
        guard owner == targetPID else {
            throw DriverFailure(code: "TargetCovered", message: "Something else is on top of that point, so real input would reach another app. No input sent.")
        }
    }

    /// A single left click on a control that says what a click does needs no pointer at all.
    private func semanticClick(_ point: CGPoint, window: AXUIElement) throws -> Bool {
        guard let element = hit(point), backgroundInput.belongs(element, to: window),
              (value(element, "AXEnabled") as? Bool) != false,
              let frame = windowFrame(element), frame.contains(point) else { return false }
        let role = string(element, "AXRole")
        if ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXDisclosureTriangle", "AXTab"].contains(role),
           actions(element).contains("AXPress") {
            AXUIElementSetMessagingTimeout(element, 3)
            guard AXUIElementPerformAction(element, "AXPress" as CFString) == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the press. It may have been delivered; observe before retrying.", delivery: "dispatchedUnverified")
            }
            return true
        }
        if try selectRow(containing: element) { return true }
        // A click in a single-line field only focuses it.
        if ["AXTextField", "AXComboBox", "AXSearchField"].contains(role) {
            var writable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(element, "AXFocused" as CFString, &writable) == .success, writable.boolValue else { return false }
            AXUIElementSetMessagingTimeout(element, 3)
            guard AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue) == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the focus change. Observe before retrying.", delivery: "dispatchedUnverified")
            }
            return true
        }
        // A background click does not hand a multi-line editor the keyboard, so focus it and still click to place the caret.
        if role == "AXTextArea" {
            var writable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(element, "AXFocused" as CFString, &writable) == .success, writable.boolValue {
                AXUIElementSetMessagingTimeout(element, 3)
                AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
            }
            return false
        }
        return false
    }

    /// A click on a list or table row selects it; a background click alone does not.
    func selectRow(containing element: AXUIElement) throws -> Bool {
        var row: AXUIElement? = element
        for _ in 0..<4 {
            guard let current = row, string(current, "AXRole") != "AXRow" else { break }
            row = value(current, "AXParent").flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
        }
        guard let row, string(row, "AXRole") == "AXRow" else { return false }
        var writable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(row, "AXSelected" as CFString, &writable) == .success, writable.boolValue else { return false }
        AXUIElementSetMessagingTimeout(row, 3)
        guard AXUIElementSetAttributeValue(row, "AXSelected" as CFString, kCFBooleanTrue) == .success else {
            throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the selection. Observe before retrying.", delivery: "dispatchedUnverified")
        }
        return true
    }
    /// A drag that starts on a slider sets the value its end point stands for.
    private func semanticSlide(from point: CGPoint, to end: CGPoint, window: AXUIElement) throws -> Bool {
        // The knob answers the hit test; the slider that owns it holds the value.
        guard var element = hit(point) else { return false }
        if string(element, "AXRole") != "AXSlider", let parent = value(element, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() { element = parent as! AXUIElement }
        guard string(element, "AXRole") == "AXSlider", backgroundInput.belongs(element, to: window),
              (value(element, "AXEnabled") as? Bool) != false, let frame = windowFrame(element), frame.width > 0, frame.height > 0,
              let low = (value(element, "AXMinValue") as? NSNumber)?.doubleValue, let high = (value(element, "AXMaxValue") as? NSNumber)?.doubleValue, high > low else { return false }
        var writable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, "AXValue" as CFString, &writable) == .success, writable.boolValue else { return false }
        let vertical = string(element, "AXOrientation") == "AXVerticalOrientation" || frame.height > frame.width
        // Screen y grows downward; a vertical slider grows upward.
        let part = vertical ? (frame.maxY - end.y) / frame.height : (end.x - frame.minX) / frame.width
        let wanted = low + (high - low) * Double(min(1, max(0, part)))
        AXUIElementSetMessagingTimeout(element, 3)
        guard AXUIElementSetAttributeValue(element, "AXValue" as CFString, NSNumber(value: wanted)) == .success else {
            throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the slider change. Observe before retrying.", delivery: "dispatchedUnverified")
        }
        return true
    }

    /// Delivers a gesture at a screen point and returns the route that carried it.
    func pointer(_ gesture: Gesture, at point: CGPoint, request: [String: Any]) async throws -> String {
        guard let window = targetWindow, let windowID = backgroundInput.windowID(window), let bounds = windowFrame(window),
              bounds.contains(point) else {
            throw DriverFailure(code: "StaleTarget", message: "The point is outside the observed window. Observe again.")
        }
        if let under = hit(point), secure(under) {
            throw DriverFailure(code: "ProtectedTarget", message: "Pointer input cannot target a protected field.")
        }
        let forced = request["route"] as? String
        if forced == nil || forced == "ax", case .click(1, false) = gesture, try semanticClick(point, window: window) { return "ax" }
        if forced == nil || forced == "ax", case .drag(let end) = gesture, try semanticSlide(from: point, to: end, window: window) { return "ax" }
        if forced == "ax" { throw DriverFailure(code: "UnsupportedAction", message: "Nothing at this point offers an accessibility action for this gesture. No input sent.") }

        var refusal = DriverFailure(code: "BackgroundUnavailable", message: "Background pointer transport is unavailable. No input sent.")
        if forced != "foreground" {
            if !backgroundInput.supportsPointer() { /* refusal stands */ }
            else if backgroundInput.isOnScreen(windowID) != true {
                refusal = DriverFailure(code: "WindowOffScreen", message: "This pointer route requires the window on the current desktop. No input sent. Allow takeover to bring it forward.")
            } else {
                switch gesture {
                case .click(1, false):
                    let bundle = NSRunningApplication(processIdentifier: targetPID)?.bundleURL
                    let chromium = bundle.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path) } ?? false
                    try backgroundInput.click(pid: targetPID, windowID: windowID, frame: bounds, point: point, chromium: chromium)
                case .click(let count, let right):
                    try backgroundInput.gesture(pid: targetPID, windowID: windowID, frame: bounds, point: point, end: point, kind: right ? "rightClick" : count == 2 ? "doubleClick" : "click")
                case .hover:
                    try backgroundInput.gesture(pid: targetPID, windowID: windowID, frame: bounds, point: point, end: point, kind: "hover")
                case .drag(let end):
                    try backgroundInput.gesture(pid: targetPID, windowID: windowID, frame: bounds, point: point, end: end, kind: "drag")
                case .scroll(let dx, let dy):
                    try backgroundInput.scroll(pid: targetPID, windowID: windowID, frame: bounds, point: point, dx: dx, dy: dy)
                }
                virtualCursor = point
                return "background"
            }
            if forced == "background" { throw refusal }
        }
        guard takeover(request) else {
            if forced == "foreground" { throw DriverFailure(code: "TakeoverRequired", message: "Real input needs the takeover policy. No input sent.") }
            throw refusal
        }
        try await bringForward(window)
        // Coming forward can move a window between displays. Keep the same spot inside it.
        guard let current = windowFrame(window), current.size == bounds.size else {
            throw DriverFailure(code: "StaleTarget", message: "The window changed size while coming forward. Observe again. No input sent.")
        }
        let shift = CGPoint(x: current.minX - bounds.minX, y: current.minY - bounds.minY)
        func moved(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x + shift.x, y: p.y + shift.y) }
        try requireUncovered(moved(point))
        if case .drag(let end) = gesture { try requireUncovered(moved(end)) }
        try await physicalPointer(gesture, at: moved(point), moved: moved)
        return "foreground"
    }

    private func physicalPointer(_ gesture: Gesture, at point: CGPoint, moved: (CGPoint) -> CGPoint) async throws {
        var sent = false
        var held: (CGEventType, CGMouseButton, CGPoint)?
        func post(_ type: CGEventType, _ at: CGPoint, button: CGMouseButton = .left, count: Int64 = 1) throws {
            let release = type == .leftMouseUp || type == .rightMouseUp
            // A release always goes out, even after the user interrupts.
            if !release { try InputAdmission.shared.check() }
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button) else {
                throw DriverFailure(code: "UnsupportedAction", message: "Could not create a pointer event.", delivery: sent ? "dispatchedUnverified" : "notDispatched")
            }
            event.setIntegerValueField(.mouseEventClickState, value: count)
            InputAdmission.shared.tag(event)
            event.post(tap: .cghidEventTap); sent = true
            if type == .leftMouseDown { held = (.leftMouseUp, .left, at) }
            else if type == .rightMouseDown { held = (.rightMouseUp, .right, at) }
            else if type == .leftMouseDragged { held = (.leftMouseUp, .left, at) }
            else if release { held = nil }
        }
        func letGo() {
            guard let (type, button, at) = held else { return }
            held = nil
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button) else { return }
            InputAdmission.shared.tag(event); event.post(tap: .cghidEventTap)
        }
        func pause(_ milliseconds: UInt64) async { try? await Task.sleep(nanoseconds: milliseconds * 1_000_000) }
        do {
            try post(.mouseMoved, point); await pause(30)
            switch gesture {
            case .hover: break
            case .click(let count, let right):
                for index in 1...count {
                    try post(right ? .rightMouseDown : .leftMouseDown, point, button: right ? .right : .left, count: Int64(index)); await pause(25)
                    try post(right ? .rightMouseUp : .leftMouseUp, point, button: right ? .right : .left, count: Int64(index)); await pause(40)
                }
            case .drag(let rawEnd):
                let end = moved(rawEnd)
                try post(.leftMouseDown, point); await pause(60)
                for step in 1...16 {
                    let t = Double(step) / 16
                    try post(.leftMouseDragged, CGPoint(x: point.x + (end.x - point.x) * t, y: point.y + (end.y - point.y) * t)); await pause(12)
                }
                await pause(60)
                try post(.leftMouseUp, end)
            case .scroll(let dx, let dy):
                try InputAdmission.shared.check()
                guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0) else {
                    throw DriverFailure(code: "UnsupportedAction", message: "Could not create a scroll event.")
                }
                InputAdmission.shared.tag(event)
                event.post(tap: .cghidEventTap); sent = true
            }
        } catch {
            // Never leave a button held.
            letGo()
            if sent, let failure = error as? DriverFailure, failure.delivery == "notDispatched" {
                throw DriverFailure(code: failure.code == "InputPaused" ? "InputInterrupted" : failure.code, message: "Input stopped part way: \(failure.message) Observe before another action.", delivery: "dispatchedUnverified")
            }
            throw error
        }
    }

    /// Keys or text for whatever has the keyboard in the target window.
    func keyboard(strokes: [(CGKeyCode, CGEventFlags)], text: String?, request: [String: Any]) async throws -> String {
        guard let window = targetWindow, let windowID = backgroundInput.windowID(window) else {
            throw DriverFailure(code: "StaleTarget", message: "The observed window is gone. Observe again.")
        }
        let application = AXUIElementCreateApplication(targetPID)
        AXUIElementSetMessagingTimeout(application, 1)
        let focused = try refuseProtectedFocus(application)
        let forced = request["route"] as? String
        if forced == "ax" {
            // Many web and custom editors accept this write without acting on it, so it is never chosen automatically.
            var writable = DarwinBoolean(false)
            guard let text, let focused, backgroundInput.belongs(focused, to: window),
                  AXUIElementIsAttributeSettable(focused, "AXSelectedText" as CFString, &writable) == .success, writable.boolValue else {
                throw DriverFailure(code: "UnsupportedAction", message: "The focused control does not accept accessibility text entry. No input sent.")
            }
            AXUIElementSetMessagingTimeout(focused, 3)
            guard AXUIElementSetAttributeValue(focused, "AXSelectedText" as CFString, text as CFString) == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "macOS did not confirm the text entry. Observe before retrying.", delivery: "dispatchedUnverified")
            }
            return "ax"
        }
        // A background window's field ignores the Select All shortcut, and accessibility can do the same thing exactly.
        if forced == nil, text == nil, strokes.count == 1, strokes[0].0 == desktopKeyCodes["a"], strokes[0].1 == .maskCommand,
           let focused, backgroundInput.belongs(focused, to: window), let length = value(focused, "AXNumberOfCharacters") as? Int {
            var writable = DarwinBoolean(false)
            var range = CFRange(location: 0, length: length)
            if AXUIElementIsAttributeSettable(focused, "AXSelectedTextRange" as CFString, &writable) == .success, writable.boolValue,
               let all = AXValueCreate(.cfRange, &range),
               AXUIElementSetAttributeValue(focused, "AXSelectedTextRange" as CFString, all) == .success { return "ax" }
        }
        var refusal = DriverFailure(code: "BackgroundUnavailable", message: "Background keyboard transport is unavailable. No input sent.")
        if forced != "foreground" {
            // The app decides which of its windows gets keys. Only send when it says this one, or says nothing.
            let key = value(application, "AXFocusedWindow")
            if let key, CFGetTypeID(key) == AXUIElementGetTypeID(), !CFEqual(key, window) {
                refusal = DriverFailure(code: "BackgroundUnavailable", message: "Another window of this app has the keyboard. Click in the target window first, or allow takeover. No input sent.")
            } else if backgroundInput.supportsKeyboard() {
                try await backgroundInput.type(pid: targetPID, windowID: windowID, strokes: strokes, text: text)
                return "background"
            }
            if forced == "background" { throw refusal }
        }
        guard takeover(request) else {
            if forced == "foreground" { throw DriverFailure(code: "TakeoverRequired", message: "Real input needs the takeover policy. No input sent.") }
            throw refusal
        }
        try await bringForward(window)
        guard let key = value(application, "AXFocusedWindow"), CFEqual(key, window) else {
            throw DriverFailure(code: "TakeoverFailed", message: "The target window did not take the keyboard. No input sent.")
        }
        _ = try refuseProtectedFocus(application)
        var sent = false
        func post(_ code: CGKeyCode, _ flags: CGEventFlags, _ units: [UInt16]?) throws {
            for down in [true, false] {
                if down { try InputAdmission.shared.check() }
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
                    throw DriverFailure(code: "UnsupportedAction", message: "Could not create a keyboard event.", delivery: sent ? "dispatchedUnverified" : "notDispatched")
                }
                event.flags = flags
                if let units { units.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress!) } }
                InputAdmission.shared.tag(event)
                event.post(tap: .cghidEventTap); sent = true
            }
        }
        do {
            for (code, flags) in strokes { try post(code, flags, nil); try? await Task.sleep(nanoseconds: 12_000_000) }
            for chunk in BackgroundInput.chunks(text ?? "") { try post(0, [], Array(chunk.utf16)); try? await Task.sleep(nanoseconds: 6_000_000) }
        } catch let failure as DriverFailure where sent && failure.delivery == "notDispatched" {
            throw DriverFailure(code: "InputInterrupted", message: "Typing stopped part way: \(failure.message) Observe before another action.", delivery: "dispatchedUnverified")
        }
        return "foreground"
    }

    /// Makes the target window frontmost and remembers what it displaced.
    func bringForward(_ window: AXUIElement) async throws {
        try InputAdmission.shared.check()
        guard let app = NSRunningApplication(processIdentifier: targetPID), !app.isTerminated,
              let windowID = backgroundInput.windowID(window) else {
            throw DriverFailure(code: "AppClosed", message: "The selected application is no longer running.")
        }
        let application = AXUIElementCreateApplication(targetPID)
        func ready() -> Bool {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID, backgroundInput.isOnScreen(windowID) == true,
                  let key = value(application, "AXFocusedWindow") ?? value(application, "AXMainWindow") else { return false }
            return CFEqual(key, window)
        }
        if ready() { return }
        let wasOnScreen = backgroundInput.isOnScreen(windowID) == true
        if displaced == nil, let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != targetPID {
            displaced = (front, CGEvent(source: nil)?.location ?? .zero)
        }
        app.activate(options: [])
        AXUIElementSetAttributeValue(application, "AXFrontmost" as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, "AXRaise" as CFString)
        AXUIElementSetAttributeValue(window, "AXMain" as CFString, kCFBooleanTrue)
        for _ in 0..<80 where !ready() { try await Task.sleep(nanoseconds: 25_000_000) }
        guard ready() else {
            // Nothing was done there, so give the user's app back.
            restoreFocus()
            throw DriverFailure(code: "TakeoverFailed", message: "The target window did not come forward. No input sent.")
        }
        // Changing desktops animates, and input sent meanwhile is dropped.
        try await Task.sleep(nanoseconds: wasOnScreen ? 80_000_000 : 700_000_000)
    }
    /// Gives the foreground and the pointer back to whatever a takeover displaced.
    func restoreFocus() {
        guard let (app, cursor) = displaced else { return }
        displaced = nil
        guard !app.isTerminated else { return }
        if !app.activate(options: []) || NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
            AXUIElementSetAttributeValue(AXUIElementCreateApplication(app.processIdentifier), "AXFrontmost" as CFString, kCFBooleanTrue)
        }
        CGWarpMouseCursorPosition(cursor)
    }

    /// Several declared actions in one request. Refs from the one observation
    /// stay usable, each revalidated when its step runs. Stops at the first step
    /// that is refused or uncertain, and never repeats one.
    func batch(_ request: [String: Any]) async throws -> [String: Any] {
        try requireAX(); try checkGeneration(request)
        guard let steps = request["steps"] as? [[String: Any]], (1...16).contains(steps.count),
              steps.allSatisfy({ $0["kind"] is String }) else {
            throw DriverFailure(code: "InvalidRequest", message: "A batch needs one to sixteen actions.")
        }
        let wait = min(2000, max(0, request["settleMs"] as? Int ?? 250))
        let pid = targetPID
        let windowID = targetWindow.flatMap { backgroundInput.windowID($0) }
        holdRefs = true
        var done: [[String: Any]] = []
        var stopped: [String: Any]?
        for (index, step) in steps.enumerated() {
            let started = DispatchTime.now().uptimeNanoseconds
            let seen = watchChanges()
            var entry: [String: Any] = ["index": index, "kind": step["kind"] as? String ?? ""]
            do {
                var one: [String: Any] = ["snapshotId": generation, "action": step]
                // The whole batch runs under one policy: it decided what else may act meanwhile.
                if let policy = request["policy"] { one["policy"] = policy }
                if let route = step["route"] ?? request["route"] { one["route"] = route }
                let result = try await perform(one)
                entry["route"] = result["route"] ?? "unknown"
                entry["delivery"] = result["delivery"] ?? "dispatchedUnverified"
                await settle(after: seen, milliseconds: min(2000, max(0, step["settleMs"] as? Int ?? wait)))
            } catch let failure as DriverFailure {
                entry["delivery"] = failure.delivery
                stopped = ["index": index, "code": failure.code, "message": failure.message, "delivery": failure.delivery]
            } catch {
                entry["delivery"] = "unknown"
                stopped = ["index": index, "code": "DriverError", "message": error.localizedDescription, "delivery": "unknown"]
            }
            entry["milliseconds"] = Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
            done.append(entry)
            if stopped != nil { break }
        }
        holdRefs = false; invalidate()
        if request["restore"] as? Bool == true { restoreFocus() }
        let completed = stopped == nil ? done.count : done.count - 1
        var result: [String: Any] = ["status": stopped == nil ? "completed" : "stopped", "completed": completed, "total": steps.count, "steps": done]
        if let stopped { result["error"] = stopped; result["next"] = stopped["delivery"] as? String == "notDispatched"
                ? "Step \(completed) was refused and sent nothing. Read the fresh state and continue from that step. Never replay the batch."
                : "Step \(completed) may or may not have taken effect. Read the fresh state to find out before sending it again. Never replay the batch." }
        do {
            var observed: [String: Any]
            do { observed = try await snapshot(pid, windowID: windowID, options: ScanOptions(request)) }
            // An action can close its own window.
            catch let failure as DriverFailure where failure.code == "StaleTarget" { observed = try await snapshot(pid, options: ScanOptions(request)) }
            if request["image"] as? Bool ?? true { await attachImage(to: &observed, maxEdge: Self.maxEdge(request)) }
            result["snapshot"] = observed
        } catch let failure as DriverFailure {
            result["observationError"] = ["code": failure.code, "message": failure.message]
        }
        return result
    }
}
