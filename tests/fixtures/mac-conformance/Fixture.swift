import AppKit
import Foundation

// Target app for scripts/mac-conformance.ts. Every effect a person could see is
// appended to a log as one JSON line carrying the whole state after it, so the
// runner checks what really happened without asking the driver.
//
// Build: xcrun swiftc -swift-version 5 -parse-as-library -framework AppKit Fixture.swift -o fixture
// Run:   fixture --log <path> [--background] [--stdin] [--selftest] [--overlay] [--title <text>]
// The log path may also come from CU_FIXTURE_LOG.
//
// A regular app's window cannot open on another app's full-screen Space. With
// --overlay the fixture runs as an accessory app whose window joins every Space,
// so it is on the one being looked at even then. It has no Dock icon in that mode.
//
// Reset: SIGUSR1, or the line "reset" on stdin when started with --stdin.
// Other stdin lines: "activate", "background", "quit". SIGUSR2 also activates.
// With --stdin the app quits when stdin closes, so it never outlives its runner.

/// Top-left origin, so positions here read the same as positions in a screenshot.
final class FlippedView: NSView {
    var onMiss: ((NSPoint) -> Void)?
    override var isFlipped: Bool { true }
    override func mouseDown(with event: NSEvent) { onMiss?(convert(event.locationInWindow, from: nil)) }
}

/// A standard button that also reports the raw mouse events it was sent.
final class ObservedButton: NSButton {
    var onMouse: ((String, Int) -> Void)?
    private var tracking: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(area); tracking = area
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { onMouse?("mouseDown", event.clickCount); super.mouseDown(with: event) }
    override func rightMouseDown(with event: NSEvent) { onMouse?("rightMouseDown", event.clickCount) }
    override func mouseEntered(with event: NSEvent) { onMouse?("hover", 0) }
    override func mouseMoved(with event: NSEvent) { onMouse?("hover", 0) }
}

/// Dragged by following the mouse inside the window, the way most custom
/// interfaces do it. This is not a system drag session with a pasteboard.
final class DragSource: NSView {
    var onStart: (() -> Void)?
    var onEnd: ((NSPoint) -> Void)?
    private var offset = NSSize.zero
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .image }
    override func accessibilityLabel() -> String? { "Drag Source" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemOrange.setFill()
        NSBezierPath(roundedRect: bounds.offsetBy(dx: offset.width, dy: offset.height).insetBy(dx: 2, dy: 2), xRadius: 6, yRadius: 6).fill()
        ("Drag me" as NSString).draw(at: NSPoint(x: 14, y: 20), withAttributes: [.foregroundColor: NSColor.black])
    }
    private var start = NSPoint.zero
    override func mouseDown(with event: NSEvent) { start = event.locationInWindow; onStart?() }
    override func mouseDragged(with event: NSEvent) {
        offset = NSSize(width: event.locationInWindow.x - start.x, height: start.y - event.locationInWindow.y)
        needsDisplay = true
    }
    override func mouseUp(with event: NSEvent) {
        offset = .zero; needsDisplay = true
        guard let parent = superview else { return }
        onEnd?(parent.convert(event.locationInWindow, from: nil))
    }
}

final class DropTarget: NSView {
    var filled = false { didSet { needsDisplay = true } }
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Drop Target" }
    override func draw(_ dirtyRect: NSRect) {
        (filled ? NSColor.systemGreen : NSColor.quaternaryLabelColor).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 6, yRadius: 6).fill()
        ("Drop here" as NSString).draw(at: NSPoint(x: 10, y: 20), withAttributes: [.foregroundColor: NSColor.labelColor])
    }
}

/// Stands in for apps that draw everything themselves and expose no accessibility.
/// Three coloured rectangles act as buttons; the grey area takes typing through keyDown.
final class Canvas: NSView {
    static let buttons: [(name: String, rect: NSRect, color: NSColor)] = [
        ("red", NSRect(x: 20, y: 20, width: 100, height: 50), .systemRed),
        ("green", NSRect(x: 140, y: 20, width: 100, height: 50), .systemGreen),
        ("blue", NSRect(x: 260, y: 20, width: 100, height: 50), .systemBlue),
    ]
    static let textArea = NSRect(x: 20, y: 100, width: 360, height: 160)
    var clicks: [String: Int] = ["red": 0, "green": 0, "blue": 0]
    var clickCount = 0, rightClicks = 0, enters = 0, misses = 0
    var text = ""
    var selectedAll = false
    var onEvent: ((String, Any?, [String: Any]) -> Void)?

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    // A click on an inactive window acts at once instead of only raising it,
    // so the table measures delivery rather than the first-click rule.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func accessibilityChildren() -> [Any]? { [] }
    override func accessibilityHitTest(_ point: NSPoint) -> Any? { nil }
    override func becomeFirstResponder() -> Bool { needsDisplay = true; return true }
    override func resignFirstResponder() -> Bool { needsDisplay = true; return true }

    func reset() {
        clicks = ["red": 0, "green": 0, "blue": 0]
        clickCount = 0; rightClicks = 0; enters = 0; misses = 0; text = ""; selectedAll = false
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.windowBackgroundColor.setFill(); bounds.fill()
        NSColor.separatorColor.setStroke(); NSBezierPath(rect: bounds.insetBy(dx: 0.5, dy: 0.5)).stroke()
        for button in Canvas.buttons { button.color.setFill(); button.rect.fill() }
        NSColor(white: selectedAll ? 0.75 : 0.9, alpha: 1).setFill(); Canvas.textArea.fill()
        if window?.firstResponder === self {
            NSColor.keyboardFocusIndicatorColor.setStroke()
            let ring = NSBezierPath(rect: Canvas.textArea.insetBy(dx: 1, dy: 1)); ring.lineWidth = 2; ring.stroke()
        }
        (text as NSString).draw(in: Canvas.textArea.insetBy(dx: 6, dy: 6),
                                withAttributes: [.foregroundColor: NSColor.black, .font: NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)])
    }
    private func position(_ event: NSEvent) -> [String: Any] {
        let point = convert(event.locationInWindow, from: nil)
        return ["x": Int(point.x.rounded()), "y": Int(point.y.rounded())]
    }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if let hit = Canvas.buttons.first(where: { $0.rect.contains(point) }) {
            clicks[hit.name, default: 0] += 1
            clickCount = max(clickCount, event.clickCount)
            onEvent?("click", hit.name, position(event).merging(["button": "left", "count": event.clickCount]) { $1 })
        } else if Canvas.textArea.contains(point) {
            window?.makeFirstResponder(self)
            onEvent?("focus", nil, position(event))
        } else {
            misses += 1
            onEvent?("miss", nil, position(event))
        }
        needsDisplay = true
    }
    override func rightMouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let hit = Canvas.buttons.first(where: { $0.rect.contains(point) }) else {
            misses += 1
            onEvent?("miss", nil, position(event).merging(["button": "right"]) { $1 }); return
        }
        rightClicks += 1
        onEvent?("click", hit.name, position(event).merging(["button": "right", "count": event.clickCount]) { $1 })
    }
    override func selectAll(_ sender: Any?) {
        selectedAll = true; needsDisplay = true
        onEvent?("selectAll", nil, [:])
    }
    override func keyDown(with event: NSEvent) {
        defer { needsDisplay = true }
        if event.modifierFlags.contains(.command) {
            if event.charactersIgnoringModifiers?.lowercased() == "a" { selectAll(nil) }
            return
        }
        switch event.keyCode {
        case 36, 76:
            enters += 1
            onEvent?("key", "Enter", [:])
        case 51:
            if selectedAll { text = ""; selectedAll = false } else if !text.isEmpty { text.removeLast() }
            onEvent?("key", "Backspace", [:])
        default:
            // Arrow and function keys arrive as private-use characters.
            let typed = String(String.UnicodeScalarView((event.characters ?? "").unicodeScalars.filter {
                $0.value >= 0x20 && $0.value != 0x7F && !(0xF700...0xF8FF).contains($0.value)
            }))
            guard !typed.isEmpty else { onEvent?("key", "keyCode:\(event.keyCode)", [:]); return }
            if selectedAll { text = ""; selectedAll = false }
            text += typed
            onEvent?("text", text, [:])
        }
    }
}

@MainActor final class Fixture: NSObject, NSApplicationDelegate, NSTableViewDataSource {
    static let notesInitial = "Line one\nLine two"
    static let rows = 60
    static let startRow = 20
    static let sliderInitial = 25.0

    let logPath: String
    let title: String
    let background: Bool
    let selftest: Bool
    let commands: Bool
    let overlay: Bool

    var window: NSWindow!
    var content: FlippedView!
    var button: ObservedButton!
    var checkbox: NSButton!
    var popup: NSPopUpButton!
    var field: NSTextField!
    var slider: NSSlider!
    var notes: NSTextView!
    var notesScroll: NSScrollView!
    var table: NSTableView!
    var listScroll: NSScrollView!
    var dragSource: DragSource!
    var dropTarget: DropTarget!
    var canvas: Canvas!

    var log: FileHandle!
    var sequence = 0
    var lastState: [String: Any] = [:]
    var resets = 0
    var buttonPresses = 0, buttonClickCount = 0, buttonRightClicks = 0, buttonHovers = 0
    var fieldSubmits = 0, dragStarts = 0, drops = 0, misses = 0
    var previousApp: NSRunningApplication?
    var signals: [DispatchSourceSignal] = []

    init(logPath: String, title: String, background: Bool, selftest: Bool, commands: Bool, overlay: Bool) {
        self.logPath = logPath; self.title = title; self.background = background
        self.selftest = selftest; self.commands = commands; self.overlay = overlay
    }

    // MARK: Window

    func applicationDidFinishLaunching(_ notification: Notification) {
        FileManager.default.createFile(atPath: logPath, contents: nil)
        guard let handle = FileHandle(forWritingAtPath: logPath) else {
            fputs("Cannot open the fixture log at \(logPath).\n", stderr); exit(1)
        }
        log = handle; log.seekToEndOfFile()
        previousApp = NSWorkspace.shared.frontmostApplication
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(appActivated(_:)),
                                                          name: NSWorkspace.didActivateApplicationNotification, object: nil)
        buildMenu()
        buildWindow()
        if background || selftest { window.orderFrontRegardless() } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        // After showing: a window gives its first text field the focus when it appears.
        restore()
        // Common modes, so changes made while a menu is open are still recorded.
        let timer = Timer(timeInterval: 0.025, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.flush() }
        }
        RunLoop.main.add(timer, forMode: .common)
        listen()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.ready() }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    @objc func appActivated(_ notification: Notification) {
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        previousApp = app
    }

    /// Without an Edit menu, Command-A and friends reach nothing.
    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Conformance Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSResponder.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        NSApp.mainMenu = main
    }

    func buildWindow() {
        let size = NSSize(width: 760, height: 590)
        let visible = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        window = NSWindow(contentRect: NSRect(x: visible.minX + 60, y: visible.maxY - size.height - 80, width: size.width, height: size.height),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        if overlay { window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary] }
        content = FlippedView(frame: NSRect(origin: .zero, size: size))
        content.onMiss = { [weak self] point in
            self?.misses += 1
            self?.emit("window", "miss", extra: ["x": Int(point.x.rounded()), "y": Int(point.y.rounded())])
        }
        window.contentView = content

        button = ObservedButton(frame: NSRect(x: 20, y: 20, width: 180, height: 32))
        button.title = "Conformance Button"; button.bezelStyle = .rounded
        button.target = self; button.action = #selector(buttonPressed)
        button.onMouse = { [weak self] kind, count in self?.buttonMouse(kind, count) }

        checkbox = NSButton(checkboxWithTitle: "Conformance Checkbox", target: self, action: #selector(checkboxPressed))
        checkbox.frame = NSRect(x: 220, y: 24, width: 200, height: 24)

        popup = NSPopUpButton(frame: NSRect(x: 440, y: 20, width: 160, height: 30), pullsDown: false)
        popup.addItems(withTitles: ["Alpha", "Beta", "Gamma"])
        popup.target = self; popup.action = #selector(popupChanged)
        popup.setAccessibilityLabel("Conformance Popup")

        field = NSTextField(frame: NSRect(x: 20, y: 70, width: 300, height: 24))
        field.placeholderString = "Conformance Field"
        field.target = self; field.action = #selector(fieldSubmitted)
        field.cell?.sendsActionOnEndEditing = false
        field.isAutomaticTextCompletionEnabled = false

        slider = NSSlider(value: Fixture.sliderInitial, minValue: 0, maxValue: 100, target: self, action: #selector(sliderMoved))
        slider.frame = NSRect(x: 340, y: 70, width: 300, height: 24)
        slider.setAccessibilityLabel("Conformance Slider")

        // The list sits in the left column: its scrolled-out rows still report frames
        // above and below it, and those must not fall inside the canvas.
        notesScroll = NSScrollView(frame: NSRect(x: 340, y: 110, width: 300, height: 140))
        notesScroll.hasVerticalScroller = true; notesScroll.borderType = .bezelBorder
        notes = NSTextView(frame: NSRect(origin: .zero, size: notesScroll.contentSize))
        notes.isRichText = false; notes.autoresizingMask = [.width]
        notes.isVerticallyResizable = true
        notes.font = NSFont.systemFont(ofSize: 13)
        // Typed text must arrive exactly as sent.
        notes.isAutomaticQuoteSubstitutionEnabled = false; notes.isAutomaticDashSubstitutionEnabled = false
        notes.isAutomaticTextReplacementEnabled = false; notes.isAutomaticSpellingCorrectionEnabled = false
        notes.isAutomaticTextCompletionEnabled = false; notes.isContinuousSpellCheckingEnabled = false
        notes.setAccessibilityLabel("Conformance Notes")
        notesScroll.documentView = notes

        listScroll = NSScrollView(frame: NSRect(x: 20, y: 110, width: 300, height: 140))
        listScroll.hasVerticalScroller = true; listScroll.borderType = .bezelBorder
        table = NSTableView(frame: NSRect(origin: .zero, size: listScroll.contentSize))
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("row"))
        column.width = 270; column.isEditable = false
        table.addTableColumn(column)
        table.headerView = nil; table.rowHeight = 20
        table.dataSource = self
        table.setAccessibilityLabel("Conformance List")
        listScroll.documentView = table

        dragSource = DragSource(frame: NSRect(x: 20, y: 270, width: 90, height: 60))
        dropTarget = DropTarget(frame: NSRect(x: 230, y: 270, width: 90, height: 60))
        dragSource.onStart = { [weak self] in self?.dragStarts += 1; self?.emit("drag", "start") }
        dragSource.onEnd = { [weak self] point in
            guard let self else { return }
            if self.dropTarget.frame.contains(point) {
                self.drops += 1; self.dropTarget.filled = true
                self.emit("drag", "drop", value: self.drops)
            } else {
                self.emit("drag", "cancel", extra: ["x": Int(point.x.rounded()), "y": Int(point.y.rounded())])
            }
        }

        canvas = Canvas(frame: NSRect(x: 340, y: 270, width: 400, height: 300))
        canvas.setAccessibilityElement(false)
        canvas.onEvent = { [weak self] event, value, extra in self?.emit("canvas", event, value: value, extra: extra) }

        // The list goes last: its rows are most of the accessibility tree.
        for view in [button, checkbox, popup, field, slider, notesScroll, dragSource, dropTarget, canvas, listScroll] as [NSView] {
            content.addSubview(view)
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { Fixture.rows }
    func tableView(_ tableView: NSTableView, objectValueFor tableColumn: NSTableColumn?, row: Int) -> Any? { "Row \(row)" }

    // MARK: Effects

    @objc func buttonPressed() { buttonPresses += 1; emit("button", "press", value: buttonPresses) }
    func buttonMouse(_ kind: String, _ count: Int) {
        switch kind {
        case "mouseDown":
            buttonClickCount = max(buttonClickCount, count)
            emit("button", "mouseDown", value: count)
        case "rightMouseDown":
            buttonRightClicks += 1
            emit("button", "rightMouseDown", value: buttonRightClicks)
        default:
            // The real pointer crossing the button counts too. One line per reset is enough.
            buttonHovers += 1
            if buttonHovers == 1 { emit("button", "hover", value: 1) }
        }
    }
    @objc func checkboxPressed() { emit("checkbox", "press", value: checkbox.state == .on) }
    @objc func popupChanged() { emit("popup", "select", value: popup.titleOfSelectedItem ?? "") }
    @objc func fieldSubmitted() { fieldSubmits += 1; emit("field", "submit", value: fieldText()) }
    @objc func sliderMoved() { emit("slider", "move", value: rounded(slider.doubleValue)) }

    func fieldText() -> String { field.currentEditor()?.string ?? field.stringValue }
    func rounded(_ value: Double) -> Double { (value * 100).rounded() / 100 }
    func focusName() -> String {
        guard let responder = window.firstResponder, responder !== window else { return "none" }
        if responder === canvas { return "canvas" }
        if responder === notes { return "notes" }
        if responder === table { return "list" }
        if responder === field || field.currentEditor() === responder { return "field" }
        if responder === button { return "button" }
        return "other"
    }
    /// Window frame in screen points measured from the top left of the main display.
    func windowFrame() -> [String: Any] {
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let frame = window.frame
        return ["x": Int(frame.minX.rounded()), "y": Int((top - frame.maxY).rounded()),
                "width": Int(frame.width.rounded()), "height": Int(frame.height.rounded())]
    }
    func state() -> [String: Any] {
        let selection = notes.selectedRange()
        return [
            "active": NSApp.isActive, "key": window.isKeyWindow, "focus": focusName(), "window": windowFrame(),
            "onActiveSpace": window.isOnActiveSpace,
            "resets": resets, "misses": misses,
            "buttonPresses": buttonPresses, "buttonClickCount": buttonClickCount,
            "buttonRightClicks": buttonRightClicks, "buttonHovers": buttonHovers,
            "field": fieldText(), "fieldSubmits": fieldSubmits,
            "notes": notes.string, "notesSelection": [selection.location, selection.length],
            "checkbox": checkbox.state == .on, "popup": popup.titleOfSelectedItem ?? "",
            "slider": rounded(slider.doubleValue),
            "scrollY": Int(listScroll.contentView.bounds.origin.y.rounded()), "selectedRow": table.selectedRow,
            "dragStarts": dragStarts, "drops": drops,
            "canvasClicks": canvas.clicks, "canvasClickCount": canvas.clickCount, "canvasRightClicks": canvas.rightClicks,
            "canvasMisses": canvas.misses, "canvasText": canvas.text, "canvasEnters": canvas.enters,
            "canvasSelectedAll": canvas.selectedAll,
        ]
    }

    /// Values that can change without any handler here running, for example
    /// when the accessibility interface writes them directly.
    static let watched: [(key: String, control: String)] = [
        ("field", "field"), ("notes", "notes"), ("notesSelection", "notes"), ("checkbox", "checkbox"),
        ("popup", "popup"), ("slider", "slider"), ("scrollY", "list"), ("selectedRow", "list"),
        ("focus", "fixture"), ("active", "fixture"), ("key", "fixture"), ("window", "fixture"),
        ("onActiveSpace", "fixture"),
    ]
    func write(_ control: String, _ event: String, value: Any?, extra: [String: Any], state: [String: Any]) {
        sequence += 1
        var line: [String: Any] = ["seq": sequence, "t": Int((Date().timeIntervalSince1970 * 1000).rounded()),
                                   "control": control, "event": event, "state": state]
        if let value { line["value"] = value }
        line.merge(extra) { current, _ in current }
        guard var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        data.append(10)
        log.write(data)
    }
    /// Records every watched value that changed since the last line.
    func flush() {
        let current = state()
        for (key, control) in Fixture.watched {
            guard let now = current[key] as? NSObject, now != (lastState[key] as? NSObject) else { continue }
            write(control, "change", value: now, extra: ["key": key], state: current)
        }
        lastState = current
    }
    func emit(_ control: String, _ event: String, value: Any? = nil, extra: [String: Any] = [:]) {
        flush()
        write(control, event, value: value, extra: extra, state: lastState)
    }

    /// Puts every control back, without logging the changes that makes.
    func restore() {
        popup.menu?.cancelTrackingWithoutAnimation()
        window.makeFirstResponder(nil)
        buttonPresses = 0; buttonClickCount = 0; buttonRightClicks = 0; buttonHovers = 0
        fieldSubmits = 0; dragStarts = 0; drops = 0; misses = 0
        field.stringValue = ""
        notes.string = Fixture.notesInitial
        notes.setSelectedRange(NSRange(location: (Fixture.notesInitial as NSString).length, length: 0))
        notes.scroll(.zero)
        checkbox.state = .off
        popup.selectItem(at: 0)
        slider.doubleValue = Fixture.sliderInitial
        table.deselectAll(nil)
        // Start mid-list so a scroll in either direction shows.
        let step = table.rowHeight + table.intercellSpacing.height
        listScroll.contentView.scroll(to: NSPoint(x: 0, y: CGFloat(Fixture.startRow) * step))
        listScroll.reflectScrolledClipView(listScroll.contentView)
        dropTarget.filled = false
        canvas.reset()
        lastState = state()
    }
    func reset() {
        restore()
        resets += 1
        lastState = state()
        write("fixture", "reset", value: resets, extra: [:], state: lastState)
    }

    // MARK: Commands

    func activate() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        emit("fixture", "activate")
    }
    /// Hands the foreground back to whichever app had it before.
    func yield() {
        if NSApp.isActive {
            if let previous = previousApp, !previous.isTerminated {
                if #available(macOS 14.0, *) { NSApp.yieldActivation(to: previous) }
                previous.activate(options: [])
            } else { NSApp.deactivate() }
        }
        emit("fixture", "background")
    }
    func listen() {
        for (number, action) in [(SIGUSR1, { [weak self] in self?.reset() }), (SIGUSR2, { [weak self] in self?.activate() })] as [(Int32, () -> Void)] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { action() } }
            source.resume(); signals.append(source)
        }
        guard commands else { return }
        Thread.detachNewThread {
            while let line = readLine() {
                let command = line.trimmingCharacters(in: .whitespaces)
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard let fixture = NSApp.delegate as? Fixture else { return }
                        switch command {
                        case "reset": fixture.reset()
                        case "activate": fixture.activate()
                        case "background": fixture.yield()
                        case "quit": NSApp.terminate(nil)
                        default: fixture.emit("fixture", "unknownCommand", value: command)
                        }
                    }
                }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    // MARK: Ready

    /// A view's frame in window points measured from the window's top left corner,
    /// title bar included. That is where it sits in a screenshot of the window.
    func place(_ view: NSView, _ part: NSRect? = nil) -> [String: Any] {
        let rect = view.convert(part ?? view.bounds, to: nil)
        return ["x": Double(rect.minX), "y": Double(window.frame.height - rect.maxY),
                "width": Double(rect.width), "height": Double(rect.height)]
    }
    func layout() -> [String: Any] {
        var controls: [String: Any] = [
            "button": place(button), "checkbox": place(checkbox), "popup": place(popup), "field": place(field),
            "slider": place(slider), "notes": place(notesScroll), "list": place(listScroll),
            "dragSource": place(dragSource), "dropTarget": place(dropTarget), "canvas": place(canvas),
            "canvasText": place(canvas, Canvas.textArea),
        ]
        for item in Canvas.buttons { controls["canvas" + item.name.capitalized] = place(canvas, item.rect) }
        return controls
    }
    func ready() {
        restore()
        let manifest: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier), "windowNumber": window.windowNumber,
            "title": title, "log": logPath, "background": background, "overlay": overlay,
            "window": windowFrame(), "controls": layout(),
            "notesInitial": Fixture.notesInitial, "sliderInitial": Fixture.sliderInitial,
            "sliderRange": [slider.minValue, slider.maxValue],
        ]
        write("fixture", "ready", value: nil, extra: ["manifest": manifest], state: lastState)
        if let data = try? JSONSerialization.data(withJSONObject: manifest, options: [.sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
            print(text); fflush(stdout)
        }
        if selftest { runSelftest() }
    }

    // MARK: Self-test

    /// Drives every control through AppKit itself and checks the log agrees.
    /// Nothing here posts an event to the system.
    func runSelftest() {
        var failures: [String] = []
        var checks = 0
        func expect(_ key: String, _ wanted: NSObject, _ current: [String: Any]) {
            checks += 1
            if (current[key] as? NSObject) != wanted { failures.append("\(key): wanted \(wanted), found \(current[key] ?? "nothing")") }
        }
        func mouse(_ type: NSEvent.EventType, at point: NSPoint, clicks: Int = 1) -> NSEvent {
            NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                               windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks, pressure: 1)!
        }
        func key(_ characters: String, code: UInt16, flags: NSEvent.ModifierFlags = []) -> NSEvent {
            NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                             windowNumber: window.windowNumber, context: nil, characters: characters,
                             charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
        }
        func center(_ view: NSView, _ part: NSRect? = nil) -> NSPoint {
            let rect = view.convert(part ?? view.bounds, to: nil)
            return NSPoint(x: rect.midX, y: rect.midY)
        }
        let initial = state()

        button.performClick(nil)
        checkbox.performClick(nil)
        popup.selectItem(at: 1); popupChanged()
        window.makeFirstResponder(field)
        field.currentEditor()?.insertText("hello")
        flush()
        expect("focus", "field" as NSString, lastState)
        fieldSubmitted()
        window.makeFirstResponder(notes)
        notes.insertText("abc", replacementRange: notes.selectedRange())
        notes.setSelectedRange(NSRange(location: 0, length: 4))
        slider.doubleValue = 80; sliderMoved()
        table.scrollRowToVisible(50)
        table.selectRowIndexes(IndexSet(integer: 50), byExtendingSelection: false)
        dragSource.mouseDown(with: mouse(.leftMouseDown, at: center(dragSource)))
        dragSource.mouseDragged(with: mouse(.leftMouseDragged, at: center(dropTarget)))
        dragSource.mouseUp(with: mouse(.leftMouseUp, at: center(dropTarget)))
        canvas.mouseDown(with: mouse(.leftMouseDown, at: center(canvas, Canvas.buttons[1].rect)))
        canvas.mouseDown(with: mouse(.leftMouseDown, at: center(canvas, Canvas.buttons[2].rect), clicks: 2))
        canvas.rightMouseDown(with: mouse(.rightMouseDown, at: center(canvas, Canvas.buttons[0].rect)))
        canvas.mouseDown(with: mouse(.leftMouseDown, at: center(canvas, Canvas.textArea)))
        for (characters, code) in [("h", 4), ("i", 34), ("!", 18), ("\u{7F}", 51), ("\r", 36)] as [(String, UInt16)] {
            canvas.keyDown(with: key(characters, code: code))
        }
        flush()

        let after = lastState
        expect("buttonPresses", 1 as NSNumber, after)
        expect("checkbox", true as NSNumber, after)
        expect("popup", "Beta" as NSString, after)
        expect("field", "hello" as NSString, after)
        expect("fieldSubmits", 1 as NSNumber, after)
        expect("notes", (Fixture.notesInitial + "abc") as NSString, after)
        expect("notesSelection", [0, 4] as NSArray, after)
        expect("slider", 80 as NSNumber, after)
        expect("selectedRow", 50 as NSNumber, after)
        expect("dragStarts", 1 as NSNumber, after)
        expect("drops", 1 as NSNumber, after)
        expect("canvasClicks", ["red": 0, "green": 1, "blue": 1] as NSDictionary, after)
        expect("canvasClickCount", 2 as NSNumber, after)
        expect("canvasRightClicks", 1 as NSNumber, after)
        expect("canvasText", "hi" as NSString, after)
        expect("canvasEnters", 1 as NSNumber, after)
        expect("focus", "canvas" as NSString, after)
        checks += 1
        if (after["scrollY"] as? Int) == (initial["scrollY"] as? Int) { failures.append("scrollY did not change") }

        reset()
        for (key, value) in initial where !["resets", "active", "key", "window", "onActiveSpace"].contains(key) {
            if let value = value as? NSObject { expect(key, value, lastState) }
        }
        expect("resets", 1 as NSNumber, lastState)

        let summary: [String: Any] = ["selftest": failures.isEmpty ? "pass" : "fail", "checks": checks,
                                      "failures": failures, "logLines": sequence]
        if let data = try? JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) {
            print(text); fflush(stdout)
        }
        exit(failures.isEmpty ? 0 : 1)
    }
}

@main struct Main {
    @MainActor static func main() {
        var arguments = Array(CommandLine.arguments.dropFirst())
        func flag(_ name: String) -> Bool {
            guard let index = arguments.firstIndex(of: name) else { return false }
            arguments.remove(at: index); return true
        }
        func option(_ name: String) -> String? {
            guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
            let value = arguments[index + 1]
            arguments.removeSubrange(index...index + 1); return value
        }
        let background = flag("--background"), selftest = flag("--selftest"), commands = flag("--stdin")
        let overlay = flag("--overlay")
        let title = option("--title") ?? "CU Conformance Fixture"
        guard let logPath = option("--log") ?? ProcessInfo.processInfo.environment["CU_FIXTURE_LOG"], arguments.isEmpty else {
            fputs("Usage: fixture --log <path> [--background] [--stdin] [--selftest] [--overlay] [--title <text>]\n", stderr); exit(2)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(overlay ? .accessory : .regular)
        let fixture = Fixture(logPath: logPath, title: title, background: background, selftest: selftest, commands: commands, overlay: overlay)
        app.delegate = fixture
        withExtendedLifetime(fixture) { app.run() }
    }
}
