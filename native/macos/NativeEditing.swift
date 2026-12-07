import AppKit
import ApplicationServices

extension Driver {
    /// These operations retain the same fresh snapshot/element boundary as press.
    /// A dispatched AX write never falls through to synthesized keyboard input.
    func edit(_ action: [String: Any]) throws -> [String: Any] {
        let element = try target(action)
        guard string(element, "AXRole") != "AXSecureTextField",
              string(element, "AXSubrole") != "AXSecureTextField",
              let window = targetWindow, backgroundInput.belongs(element, to: window) else {
            throw DriverFailure(code: "ProtectedTarget", message: "Editing requires a non-secure control in the observed window.")
        }
        AXUIElementSetMessagingTimeout(element, 3)
        let kind = action["kind"] as? String ?? ""
        if kind == "selectText" {
            guard let start = action["start"] as? Int, let length = action["length"] as? Int,
                  start >= 0, length >= 0, start <= Int.max - length,
                  start + length <= string(element, "AXValue").utf16.count else {
                throw DriverFailure(code: "InvalidRequest", message: "Selection must be an in-bounds UTF-16 range.")
            }
            var range = CFRange(location: start, length: length)
            guard let encoded = AXValueCreate(.cfRange, &range) else {
                throw DriverFailure(code: "UnsupportedAction", message: "The selection range could not be encoded.")
            }
            let result = AXUIElementSetAttributeValue(element, "AXSelectedTextRange" as CFString, encoded)
            guard result == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "Selection was submitted but not confirmed. Observe before another edit.", delivery: "dispatchedUnverified")
            }
            var readback = CFRange(location: 0, length: 0)
            if let observed = value(element, "AXSelectedTextRange"), CFGetTypeID(observed) == AXValueGetTypeID(),
               AXValueGetValue(observed as! AXValue, .cfRange, &readback),
               readback.location == start, readback.length == length {
                return ["delivery": "verified", "start": start, "length": length]
            }
            return ["delivery": "dispatchedUnverified"]
        }
        if kind == "scroll" {
            guard let direction = action["direction"] as? String,
                  let ax = ["up":"AXScrollUpByPage", "down":"AXScrollDownByPage",
                            "left":"AXScrollLeftByPage", "right":"AXScrollRightByPage"][direction],
                  actions(element).contains(ax) else {
                throw DriverFailure(code: "UnsupportedAction", message: "This exact control does not advertise the requested semantic scroll. No pixel fallback was sent.")
            }
            let status = AXUIElementPerformAction(element, ax as CFString)
            guard status == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "Scroll was submitted but its effect is uncertain. Observe before acting again.", delivery: "dispatchedUnverified")
            }
            return ["delivery": "dispatchedUnverified"]
        }
        if kind == "menu" {
            // Operate only the exact observed menu control. No app activation,
            // guessed global menu path, or cursor fallback is permitted here.
            let advertised = actions(element)
            let operation = advertised.contains("AXShowMenu") ? "AXShowMenu" : "AXPress"
            guard advertised.contains(operation), ["AXMenuButton", "AXPopUpButton", "AXMenuItem", "AXMenuBarItem"].contains(string(element, "AXRole")) else {
                throw DriverFailure(code: "UnsupportedAction", message: "Observe an actionable menu button or menu item first.")
            }
            let status = AXUIElementPerformAction(element, operation as CFString)
            guard status == .success else {
                throw DriverFailure(code: "ActionOutcomeUnknown", message: "Menu invocation is uncertain. Inspect its state before another action.", delivery: "dispatchedUnverified")
            }
            return ["delivery":"dispatchedUnverified"]
        }
        if kind == "paste" {
            guard keyboardReceiver(element, window: window),
                  ["AXTextField", "AXTextArea", "AXComboBox"].contains(string(element, "AXRole")),
                  let payload = action["payload"] as? [String: String], payload.count == 1 else {
                throw DriverFailure(code: "NotActionable", message: "Paste requires a fresh, focused editable control and exactly one payload.")
            }
            let board = NSPasteboard.general
            let originalCount = board.changeCount
            var bytes = 0
            let saved = try (board.pasteboardItems ?? []).map { item -> NSPasteboardItem in
                let copy = NSPasteboardItem()
                for type in item.types {
                    guard let data = item.data(forType: type) else {
                        throw DriverFailure(code: "ClipboardUnavailable", message: "The clipboard cannot be preserved. Nothing changed.")
                    }
                    bytes += data.count
                    guard bytes <= 8 * 1024 * 1024 else {
                        throw DriverFailure(code: "ClipboardUnavailable", message: "The clipboard is too large to preserve. Nothing changed.")
                    }
                    copy.setData(data, forType: type)
                }
                return copy
            }
            let replacement = NSPasteboardItem()
            if let text = payload["text"] { replacement.setString(text, forType: .string) }
            else if let path = payload["filePath"] { replacement.setString(URL(fileURLWithPath: path).absoluteString, forType: .fileURL) }
            else if let path = payload["imagePath"], let image = NSImage(contentsOfFile: path),
                    let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                    let png = bitmap.representation(using: .png, properties: [:]), png.count <= 8 * 1024 * 1024 {
                replacement.setData(png, forType: .png)
            } else { throw DriverFailure(code: "InvalidRequest", message: "Unsupported or oversized paste payload.") }
            guard board.changeCount == originalCount else {
                throw DriverFailure(code: "ClipboardChanged", message: "The clipboard changed. Nothing was pasted.")
            }
            board.clearContents()
            guard board.writeObjects([replacement]) else {
                board.clearContents(); board.writeObjects(saved)
                throw DriverFailure(code: "ClipboardUnavailable", message: "Could not install paste payload.")
            }
            let ownCount = board.changeCount
            var restored = false
            func restore() {
                guard board.changeCount == ownCount else { return }
                board.clearContents(); restored = saved.isEmpty || board.writeObjects(saved)
            }
            do {
                guard let id = backgroundInput.windowID(window) else {
                    throw DriverFailure(code: "StaleTarget", message: "Paste target window disappeared.")
                }
                try backgroundInput.keyboard(pid: targetPID, windowID: id, key: "Meta+V", text: nil)
                Thread.sleep(forTimeInterval: 0.3)
                restore()
            } catch { restore(); throw error }
            return ["delivery":"dispatchedUnverified", "clipboardRestored":restored]
        }
        throw DriverFailure(code: "UnsupportedAction", message: "Unknown native editing operation.")
    }
}
