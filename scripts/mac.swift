import AppKit
import ApplicationServices
import ImageIO
import UniformTypeIdentifiers

// Commands: permissions | open <app> [where] | quit <pid> | windows [pid] | tree <pid>
//           press <pid> <path> <name> | type <pid> <path> <name> (text on stdin) | key <pid> <combo>
//           swipe <pid> <direction> | cover <png> <x,y,w,h>...
// Prints JSON. An error is one line on stderr and exit code 2.

@_silgen_name("_AXUIElementGetWindow") func axWindowID(_ e: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(2)
}

// Sorted, because the driver compares two outputs to see whether the window still changes.
func printJson(_ value: Any) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: value, options: .sortedKeys))
}

let args = Array(CommandLine.arguments.dropFirst())
func arg(_ i: Int) -> String {
  if i >= args.count { fail("missing argument \(i) for \(args.first ?? "mac")") }
  return args[i]
}

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func element(_ v: AnyObject?) -> AXUIElement? {
  guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func children(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func actions(_ e: AXUIElement) -> [String] {
  var names: CFArray?
  AXUIElementCopyActionNames(e, &names)
  return (names as? [String]) ?? []
}
func rect(_ position: AnyObject?, _ size: AnyObject?) -> CGRect {
  var p = CGPoint.zero, s = CGSize.zero
  if let v = position, CFGetTypeID(v) == AXValueGetTypeID() { AXValueGetValue(v as! AXValue, .cgPoint, &p) }
  if let v = size, CFGetTypeID(v) == AXValueGetTypeID() { AXValueGetValue(v as! AXValue, .cgSize, &s) }
  return CGRect(origin: p, size: s)
}
func rect(_ e: AXUIElement) -> CGRect { rect(attr(e, kAXPositionAttribute), attr(e, kAXSizeAttribute)) }
func box(_ r: CGRect) -> [String: Any] { ["x": Double(r.minX), "y": Double(r.minY), "w": Double(r.width), "h": Double(r.height)] }

struct Node {
  let e: AXUIElement
  let role: String, subrole: String, id: String, value: String, names: [String]
  let frame: CGRect
  let enabled: Bool
  let children: [AXUIElement]
  var secure: Bool { subrole == kAXSecureTextFieldSubrole }
}

let wanted = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
              kAXValueAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute, kAXTitleUIElementAttribute,
              kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXChildrenAttribute]

func read(_ e: AXUIElement) -> Node {
  // One request for everything: a request per attribute makes a big window take seconds.
  var raw: CFArray?
  AXUIElementCopyMultipleAttributeValues(e, wanted as CFArray, AXCopyMultipleAttributeOptions(), &raw)
  let v = (raw as [AnyObject]?) ?? []
  func at(_ i: Int) -> AnyObject? { i < v.count ? v[i] : nil }
  func text(_ i: Int) -> String { (at(i) as? String) ?? "" }
  let role = text(0)
  let secure = text(1) == kAXSecureTextFieldSubrole
  let value = secure ? "" : (at(5) as? String) ?? (at(5) as? NSNumber)?.stringValue ?? ""
  var title = ""
  if let label = element(at(8)) { title = (attr(label, kAXValueAttribute) as? String) ?? (attr(label, kAXTitleAttribute) as? String) ?? "" }
  var names = [text(3), text(4), title, text(6), text(7)]
  if role == kAXStaticTextRole { names.insert(value, at: 0) }
  return Node(e: e, role: role, subrole: text(1), id: text(2), value: value, names: names.filter { !$0.isEmpty },
              frame: rect(at(9), at(10)), enabled: (at(11) as? Bool) ?? true, children: (at(12) as? [AXUIElement]) ?? [])
}

func runningApp() -> (NSRunningApplication, AXUIElement) {
  guard AXIsProcessTrusted() else { fail("no-accessibility") }
  guard let pid = Int32(arg(1)), let app = NSRunningApplication(processIdentifier: pid) else { fail("the app is not running any more") }
  let ax = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(ax, 3)
  return (app, ax)
}

func mainWindow(_ app: NSRunningApplication, _ ax: AXUIElement) -> AXUIElement {
  let windows = ((attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? []).filter { (attr($0, kAXMinimizedAttribute) as? Bool) != true }
  for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if var w = element(attr(ax, name)) {
      if (attr(w, kAXRoleAttribute) as? String) == kAXSheetRole, let parent = element(attr(w, kAXParentAttribute)) { w = parent }
      if windows.contains(where: { CFEqual($0, w) }) { return w }
    }
  }
  guard let first = windows.first else { fail("no-window") }
  return first
}

func isShown(_ r: CGRect, in window: CGRect) -> Bool {
  r.width > 1 && r.height > 1 && r.intersects(window)
}

let titleBar = [kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole, kAXFullScreenButtonSubrole]

func tree(_ app: NSRunningApplication, _ ax: AXUIElement) -> [String: Any] {
  let window = mainWindow(app, ax)
  // A sheet can be larger than its window, and screencapture takes both.
  let frame = children(window).filter { (attr($0, kAXRoleAttribute) as? String) == kAXSheetRole }.reduce(rect(window)) { $0.union(rect($1)) }
  var id: CGWindowID = 0
  _ = axWindowID(window, &id)
  var out: [[String: Any]] = []
  var visited = 0
  func walk(_ kids: [AXUIElement], _ path: String) {
    for (i, kid) in kids.enumerated() {
      visited += 1
      if visited > 4000 { return }
      let n = read(kid)
      if titleBar.contains(n.subrole) { continue }
      let here = path.isEmpty ? "\(i)" : "\(path).\(i)"
      // Containers without a size can still hold visible controls.
      if n.frame.width > 1, n.frame.height > 1, !isShown(n.frame, in: frame), n.role != kAXMenuRole { continue }
      if isShown(n.frame, in: frame) || n.role == kAXMenuItemRole {
        out.append(["path": here, "role": n.role, "id": n.id, "names": n.names, "value": n.value,
                    "secure": n.secure, "enabled": n.enabled, "box": box(n.frame)])
      }
      walk(n.children, here)
    }
  }
  walk(children(window), "")
  return ["id": Int(id), "title": (attr(window, kAXTitleAttribute) as? String) ?? "", "box": box(frame), "elements": out]
}

/// The element that `tree` printed. Refuses when the screen changed and another element is there now.
func locate(_ app: NSRunningApplication, _ ax: AXUIElement) -> Node {
  var e = mainWindow(app, ax)
  for part in arg(2).split(separator: ".") {
    let kids = children(e)
    guard let i = Int(part), i < kids.count else { fail("changed") }
    e = kids[i]
  }
  let n = read(e)
  if (n.names.first ?? "") != arg(3) { fail("changed") }
  return n
}

func wait(_ seconds: Double, until done: () -> Bool) -> Bool {
  let end = Date().addingTimeInterval(seconds)
  while !done() {
    if Date() > end { return false }
    usleep(20_000)
  }
  return true
}

/// Keys and clicks go to the front app only, so nothing is ever typed into another app.
func bringToFront(_ app: NSRunningApplication, _ ax: AXUIElement) {
  func front() -> Bool { (attr(ax, kAXFrontmostAttribute) as? Bool) == true }
  if front() { return }
  app.activate()
  AXUIElementSetAttributeValue(ax, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  if !wait(2, until: front) { fail("could not bring \(app.localizedName ?? "the app") to the front") }
}

func click(_ n: Node, _ app: NSRunningApplication, _ ax: AXUIElement) {
  bringToFront(app, ax)
  let point = CGPoint(x: n.frame.midX, y: n.frame.midY)
  var hit: AXUIElement?
  var pid: pid_t = 0
  AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit)
  if let hit { AXUIElementGetPid(hit, &pid) }
  if pid != app.processIdentifier { fail("another window covers it") }
  let before = CGEvent(source: nil)?.location
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(40_000)
  }
  if let before { CGWarpMouseCursorPosition(before) }
}

func press(_ n: Node, _ app: NSRunningApplication, _ ax: AXUIElement) {
  if !n.enabled { fail("disabled") }
  let can = actions(n.e)
  if let action = [kAXPressAction, kAXPickAction].first(where: can.contains) {
    let result = AXUIElementPerformAction(n.e, action as CFString)
    // cannotComplete: the press opened a dialog, and the app answers only after the dialog closes.
    if result == .success || result == .cannotComplete { return }
  }
  var up: AXUIElement? = n.e
  for _ in 0..<4 {
    guard let e = up else { break }
    if (attr(e, kAXRoleAttribute) as? String) == kAXRowRole,
       AXUIElementSetAttributeValue(e, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success { return }
    up = element(attr(e, kAXParentAttribute))
  }
  click(n, app, ax)
}

func openMenu(_ e: AXUIElement, _ depth: Int = 0) -> AXUIElement? {
  for kid in children(e) {
    if (attr(kid, kAXRoleAttribute) as? String) == kAXMenuRole { return kid }
    if depth < 12, let menu = openMenu(kid, depth + 1) { return menu }
  }
  return nil
}

let keyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
  "n": 45, "m": 46, ".": 47, "`": 50, "enter": 36, "return": 36, "tab": 48, "space": 49, "backspace": 51, "delete": 117,
  "escape": 53, "esc": 53, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
  "left": 123, "right": 124, "down": 125, "up": 126, "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]
let modifiers: [String: CGEventFlags] = [
  "cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand, "shift": .maskShift,
  "alt": .maskAlternate, "option": .maskAlternate, "ctrl": .maskControl, "control": .maskControl,
]

func send(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags = [], text: String? = nil) {
  for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { continue }
    event.flags = flags
    if let text {
      let units = Array(text.utf16)
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    }
    event.postToPid(pid)
  }
  usleep(4_000)
}

func find(_ name: String) -> URL? {
  if name.hasPrefix("/") { return FileManager.default.fileExists(atPath: name) ? URL(fileURLWithPath: name) : nil }
  if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) { return url }
  if let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name }), let url = app.bundleURL { return url }
  let folders = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities", NSHomeDirectory() + "/Applications"]
  return folders.map { "\($0)/\(name).app" }.first(where: FileManager.default.fileExists).map { URL(fileURLWithPath: $0) }
}

func openApp() {
  guard let url = find(arg(1)) else { fail("app \"\(arg(1))\" not found: use its name, its bundle id or the full path of the .app") }
  let path = url.resolvingSymlinksInPath().path
  func running() -> NSRunningApplication? {
    NSWorkspace.shared.runningApplications.first { $0.bundleURL?.resolvingSymlinksInPath().path == path }
  }
  let started = running() == nil
  let config = NSWorkspace.OpenConfiguration()
  config.addsToRecentItems = false
  let ready = DispatchSemaphore(value: 0)
  var app: NSRunningApplication?
  var problem: Error?
  let done: (NSRunningApplication?, Error?) -> Void = { app = $0; problem = $1; ready.signal() }
  if args.count > 2 {
    guard let target = arg(2).hasPrefix("/") ? URL(fileURLWithPath: arg(2)) : URL(string: arg(2)) else { fail("cannot open \"\(arg(2))\"") }
    NSWorkspace.shared.open([target], withApplicationAt: url, configuration: config, completionHandler: done)
  } else {
    NSWorkspace.shared.openApplication(at: url, configuration: config, completionHandler: done)
  }
  if ready.wait(timeout: .now() + 30) == .timedOut { fail("\(arg(1)) did not start in 30 seconds") }
  guard let app else { fail("cannot open \(arg(1)): \(problem?.localizedDescription ?? "unknown reason")") }
  printJson(["pid": Int(app.processIdentifier), "name": app.localizedName ?? arg(1), "started": started])
}

/// The app that macOS asks about: the terminal, not this helper.
func responsibleApp() -> String {
  typealias Lookup = @convention(c) (pid_t) -> pid_t
  guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else { return "" }
  return NSRunningApplication(processIdentifier: unsafeBitCast(symbol, to: Lookup.self)(getpid()))?.localizedName ?? ""
}

func cover(_ file: String, _ boxes: [CGRect]) {
  let url = URL(fileURLWithPath: file) as CFURL
  guard let source = CGImageSourceCreateWithURL(url, nil), let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
        let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { fail("cannot read the picture") }
  context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
  context.setFillColor(CGColor(red: 0.45, green: 0.47, blue: 0.5, alpha: 1))
  for b in boxes { context.fill(CGRect(x: b.minX, y: CGFloat(image.height) - b.maxY, width: b.width, height: b.height)) }
  guard let result = context.makeImage(), let out = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil)
  else { fail("cannot write the picture") }
  CGImageDestinationAddImage(out, result, nil)
  if !CGImageDestinationFinalize(out) { fail("cannot write the picture") }
}

switch args.first ?? "" {
case "permissions":
  printJson(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted(), "app": responsibleApp()])

case "open":
  openApp()

case "quit":
  guard let pid = Int32(arg(1)), let app = NSRunningApplication(processIdentifier: pid) else { break }
  app.terminate()
  // A "save changes?" dialog would keep the app open for ever.
  if !wait(3, until: { kill(pid, 0) != 0 }) { app.forceTerminate() }

case "windows":
  let all = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
  let pid = args.count > 1 ? Int(args[1]) : nil
  printJson(all.filter { ($0[kCGWindowLayer as String] as? Int) == 0 && (pid == nil || ($0[kCGWindowOwnerPID as String] as? Int) == pid) }.map {
    ["id": $0[kCGWindowNumber as String] ?? 0, "pid": $0[kCGWindowOwnerPID as String] ?? 0,
     "app": $0[kCGWindowOwnerName as String] ?? "", "bounds": $0[kCGWindowBounds as String] ?? [:]]
  })

case "tree":
  let (app, ax) = runningApp()
  printJson(tree(app, ax))

case "press":
  let (app, ax) = runningApp()
  press(locate(app, ax), app, ax)

case "type":
  let (app, ax) = runningApp()
  let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
  let field = locate(app, ax)
  if !field.enabled { fail("disabled") }
  bringToFront(app, ax)
  func focused() -> Bool { (attr(field.e, kAXFocusedAttribute) as? Bool) == true }
  AXUIElementSetAttributeValue(field.e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  if !wait(0.5, until: focused) {
    click(field, app, ax)
    if !wait(1, until: focused) { fail("cannot type there") }
  }
  send(app.processIdentifier, keyCodes["a"]!, .maskCommand)
  send(app.processIdentifier, keyCodes["backspace"]!)
  for ch in text {
    if ch == "\n" { send(app.processIdentifier, keyCodes["return"]!) } else { send(app.processIdentifier, 0, text: String(ch)) }
  }
  if !field.secure {
    // Smart quotes and autocorrect change typed text.
    let same = { (attr(field.e, kAXValueAttribute) as? String) == text }
    if !wait(0.5, until: same) { AXUIElementSetAttributeValue(field.e, kAXValueAttribute as CFString, text as CFString) }
  }

case "key":
  let (app, ax) = runningApp()
  let parts = arg(2).lowercased().split(separator: "+").map(String.init)
  var flags: CGEventFlags = []
  for part in parts.dropLast() {
    guard let flag = modifiers[part] else { fail("unknown key \"\(arg(2))\"") }
    flags.insert(flag)
  }
  guard let last = parts.last, let code = keyCodes[last] else { fail("unknown key \"\(arg(2))\": use names like enter, tab, escape, down or cmd+n") }
  bringToFront(app, ax)
  // An open menu ignores keys that are sent to one app.
  if code == keyCodes["escape"], let menu = openMenu(mainWindow(app, ax)) {
    AXUIElementPerformAction(menu, kAXCancelAction as CFString)
    break
  }
  send(app.processIdentifier, code, flags)

case "swipe":
  // Like a finger: swipe up shows what is further down.
  let vertical = ["up", "down"].contains(arg(2)), further = ["up", "left"].contains(arg(2))
  if !vertical && !["left", "right"].contains(arg(2)) { fail("unknown direction \"\(arg(2))\": use up, down, left or right") }
  let (app, ax) = runningApp()
  let (barName, length) = vertical ? (kAXVerticalScrollBarAttribute, \CGRect.height) : (kAXHorizontalScrollBarAttribute, \CGRect.width)
  var best: (area: AXUIElement, bar: AXUIElement, size: CGFloat)?
  func search(_ e: AXUIElement, _ depth: Int) {
    for kid in children(e) {
      if (attr(kid, kAXRoleAttribute) as? String) == kAXScrollAreaRole, let bar = element(attr(kid, barName)) {
        let r = rect(kid)
        if r.width * r.height > (best?.size ?? 0) { best = (kid, bar, r.width * r.height) }
      }
      if depth < 12 { search(kid, depth + 1) }
    }
  }
  search(mainWindow(app, ax), 0)
  guard let best, let now = (attr(best.bar, kAXValueAttribute) as? NSNumber)?.doubleValue else { fail("nothing on this screen can scroll \(arg(2))") }
  // The scroll bar, not AXScrollDownByPage: that action goes up in some views.
  let page = rect(best.area)[keyPath: length]
  let content = children(best.area).map { rect($0)[keyPath: length] }.max() ?? 0
  let step = content > page ? min(1, 0.85 * page / (content - page)) : 0.5
  let next = min(1, max(0, now + (further ? step : -step)))
  if AXUIElementSetAttributeValue(best.bar, kAXValueAttribute as CFString, next as CFNumber) != .success { fail("nothing on this screen can scroll \(arg(2))") }

case "cover":
  cover(arg(1), args.dropFirst(2).map { text in
    let n = text.split(separator: ",").compactMap { Double($0) }
    if n.count != 4 { fail("bad box \(text)") }
    return CGRect(x: n[0], y: n[1], width: n[2], height: n[3])
  })

default:
  fail("unknown command \"\(args.first ?? "")\"")
}
