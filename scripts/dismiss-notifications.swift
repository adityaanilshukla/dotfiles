// Close the newest notification banner (or with --all, every one), by pressing
// its real Close / Clear All action through the accessibility API.
//
// This replaced a JXA script that asked System Events for the same thing. Every
// property read there is an Apple Event round trip, ~12ms each, plus ~60ms to
// start osascript, so a press cost ~0.25s even after batching the queries. Here
// each AX call is a direct IPC to NotificationCenter, well under 1ms, and a
// compiled binary starts in a few ms. scripts/dismiss-notifications compiles
// this on first use and caches the binary; see that file.
//
// Behaviour kept from the JXA version, for the same reasons (see its history):
//   - newest only by default. macOS shows one banner at a time and queues the
//     rest, so a loop that closes "everything visible" drains the whole queue.
//   - match the subrole by prefix. macOS 26 renamed AXNotificationCenterAlert
//     to AXNotificationCenterBanner; a prefix survives the next rename too.
//   - fallback: anything offering a Close action counts as a banner.
//   - never AXPress: that opens the app that sent the notification.
//
// Needs Accessibility permission for whatever runs it. In practice that is
// AeroSpace.app: TCC charges the grant to the responsible app, and AeroSpace
// spawns this via exec-and-forget, so its existing grant covers this binary.

import ApplicationServices
import AppKit

let closeAll = CommandLine.arguments.contains("--all")
let subrolePrefix = "AXNotificationCenter"
let closeLabels: Set<String> = ["Close", "Clear All", "Clear"]

func attr<T>(_ el: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success else { return nil }
    return value as? T
}

// An action's name is "AXPress" or, for custom actions, a blob like
// "Name:Clear All\nTarget:0x0\nSelector:(null)"; the readable label is its
// description. Check both so either form matches.
func closeAction(_ el: AXUIElement) -> String? {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let list = names as? [String] else { return nil }
    for name in list {
        var desc: CFString?
        AXUIElementCopyActionDescription(el, name as CFString, &desc)
        if let d = desc as String?, closeLabels.contains(d) { return name }
        if name.hasPrefix("Name:"),
           let label = name.dropFirst(5).split(separator: "\n").first,
           closeLabels.contains(String(label)) { return name }
    }
    return nil
}

// Breadth-first, so the shallowest banner wins and the walk stops at the first
// one: tree order is the order macOS shows them in.
func firstBanner(in root: AXUIElement) -> (AXUIElement, String)? {
    var level: [AXUIElement] = [root]
    for _ in 0..<12 {
        var next: [AXUIElement] = []
        for el in level {
            if let action = closeAction(el) { return (el, action) }
            // A banner without a close action: don't descend into its labels.
            let subrole: String? = attr(el, kAXSubroleAttribute)
            if subrole?.hasPrefix(subrolePrefix) ?? false { continue }
            if let kids: [AXUIElement] = attr(el, kAXChildrenAttribute) { next += kids }
        }
        if next.isEmpty { break }
        level = next
    }
    return nil
}

guard let nc = NSRunningApplication.runningApplications(
    withBundleIdentifier: "com.apple.notificationcenterui").first else {
    print("no NotificationCenter process"); exit(0)
}
let app = AXUIElementCreateApplication(nc.processIdentifier)

var closed = 0
let deadline = Date().addingTimeInterval(5)
while Date() < deadline {
    guard let windows: [AXUIElement] = attr(app, kAXWindowsAttribute), !windows.isEmpty else { break }
    var hit: (AXUIElement, String)?
    for w in windows { if let h = firstBanner(in: w) { hit = h; break } }
    guard let (banner, action) = hit else { break }
    guard AXUIElementPerformAction(banner, action as CFString) == .success else { break }
    closed += 1
    if !closeAll { break }
}
print(closed == 0 ? "nothing to close" : "closed \(closed)")
