#!/usr/bin/osascript -l JavaScript
// Fallback only: scripts/dismiss-notifications now runs the compiled Swift
// version (dismiss-notifications.swift) and comes here only without swiftc.
//
// Dismisses the most recent notification banner, or with --all every banner
// currently on screen. Unlike `killall NotificationCenter`
// (which just crash-restarts the renderer; the banner reappears and finishes
// its normal ~5s auto-hide countdown regardless, so that "fix" did nothing).
// This walks System Events' accessibility tree for the NotificationCenter
// process and presses each alert's real Close/Clear action, same as clicking
// it by hand. Requires Accessibility permission (System Settings > Privacy &
// Security > Accessibility) for whatever ends up running this; in practice
// that's AeroSpace.app, since it's what spawns the process via exec-and-forget.

function run(argv) {
  // Default is one-at-a-time: close the banner currently on screen and stop.
  // --all restores the original sweep, which kept closing until nothing
  // dismissable was left.
  //
  // Measured, because the tree is not what you would guess. macOS only ever
  // exposes ONE banner at a time here, whatever is being shown; the rest queue
  // behind it. Posting from three different apps and walking the tree gives
  // COUNT=1 showing the first-posted, and after a single close the walk gives
  // COUNT=1 again showing the second. Same-app notifications are different
  // again: they collapse into one grouped banner showing the newest, and
  // closing that takes the whole group.
  //
  // This is exactly why the old sweep was destructive. One press drained the
  // entire queue, because each close revealed the next and the loop kept going.
  const closeAll = (argv || []).indexOf('--all') > -1;

  const systemEvents = Application('System Events');
  systemEvents.includeStandardAdditions = true;

  const notificationCenter = systemEvents.processes.byName('NotificationCenter');
  if (notificationCenter.windows.length === 0) {
    return 'no notification windows';
  }

  // Matched by prefix rather than an exact list. macOS renames these between
  // releases: this looked for AXNotificationCenterAlert and
  // AXNotificationCenterAlertStack, but macOS 26 calls a banner
  // AXNotificationCenterBanner, so the walk sailed straight past the very
  // thing it was meant to close and reported "no notification windows".
  const ALERT_SUBROLE_PREFIX = 'AXNotificationCenter';

  function isAlert(el) {
    let subrole;
    try { subrole = el.subrole(); } catch (e) { subrole = null; }
    if (subrole && subrole.indexOf(ALERT_SUBROLE_PREFIX) === 0) return true;
    // Fallback for a future rename: anything that offers a Close action is a
    // dismissable banner regardless of what Apple decided to call it.
    return closeAction(el) !== null;
  }

  // Returns the action object, not its name. An action's *name* is AXPress and
  // the like; the human label lives in its *description*, so a byName lookup
  // for "Close" finds nothing and the banner never closes.
  const CLOSE_LABELS = ['Close', 'Clear All', 'Clear'];

  function closeAction(el) {
    let actions;
    try { actions = el.actions(); } catch (e) { return null; }
    for (const action of actions) {
      let label;
      try { label = action.description(); } catch (e) { continue; }
      if (CLOSE_LABELS.indexOf(label) > -1) return action;
    }
    return null;
  }

  function findAlerts(elements, found, depth) {
    if (depth > 12) return found;   // bounded: the tree is shallow in practice
    for (const el of elements) {
      if (isAlert(el)) {
        found.push(el);
        continue;                   // don't descend into a banner's own labels
      }
      let children;
      try { children = el.uiElements(); } catch (e) { children = []; }
      if (children.length > 0) findAlerts(children, found, depth + 1);
    }
    return found;
  }

  // Fast path. Every property read in findAlerts is its own Apple Event round
  // trip to System Events, ~12ms each, and the walk needs ~40 of them, so a
  // press took ~0.5s. A whose() query instead asks System Events to filter a
  // whole depth in one round trip. Still no hardcoded path: it tries each depth
  // in turn with generic uiElements and stops at the first that has banners.
  // Measured with Notification Center open (banner stack at depth 5): ~0.16s
  // per press against ~0.48s for the walk.
  const SUBROLE_MATCH = {subrole: {_beginsWith: ALERT_SUBROLE_PREFIX}};
  const CLOSE_MATCH = {_or: CLOSE_LABELS.map(label => ({description: label}))};

  function fastFind() {
    let spec = notificationCenter.windows;
    for (let depth = 1; depth <= 8; depth++) {
      spec = spec.uiElements;
      let hits;
      try { hits = spec.whose(SUBROLE_MATCH)().flat(Infinity); } catch (e) { hits = []; }
      for (const hit of hits) {
        let actions;
        try { actions = hit.actions.whose(CLOSE_MATCH)(); } catch (e) { continue; }
        if (actions.length > 0) return [hit];
      }
      if (hits.length > 0) return [];
    }
    return [];
  }

  let closed = 0;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    // Walk from the windows themselves rather than a hardcoded
    // uiElements[0].uiElements[0] path. That path encoded one release's exact
    // tree shape and would silently find nothing the moment Apple nested things
    // differently, which is indistinguishable from having no notifications.
    let windows;
    try { windows = notificationCenter.windows(); } catch (e) { break; }
    if (!windows || windows.length === 0) break;

    // The full walk only runs when the fast path finds nothing, which covers
    // a future rename of the subrole (its Close-action fallback still works).
    let alerts = fastFind();
    if (alerts.length === 0) alerts = findAlerts(windows, [], 0);
    if (alerts.length === 0) break;

    let didClose = false;
    for (const alert of alerts) {
      let action = null;
      try {
        const matched = alert.actions.whose(CLOSE_MATCH)();
        action = matched.length > 0 ? matched[0] : null;
      } catch (e) { /* fall through to the per-action scan */ }
      if (!action) action = closeAction(alert);
      if (!action) continue;
      try {
        // Never "press": that activates the notification and opens whatever
        // app sent it, which is the opposite of dismissing it.
        action.perform();
        closed++;
        didClose = true;
        break;      // the tree is stale after a close; re-walk it
      } catch (e) {
        // element already gone, try the next one
      }
    }
    if (!didClose) break;
    if (!closeAll) break;
  }

  return 'closed ' + closed;
}
