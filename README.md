# gauge-status (pi-web)

Shows the pi-gauge pill (⚡ t/s · ⏱ TTFT) in the pi-web status bar — and as a
live label on the session's sidebar row — for the selected session.

Identical pill text to pi-gauge (same render algorithm, same
`~/.pi/agent/pi-gauge.json` settings), plus a small pi-web integration layer.

## Repo layout

| Part | Path | Loaded by |
|---|---|---|
| pi-web plugin (server + browser) | `plugin/` | pi-web daemon (at startup) + browser (on page load) |
| Pi extension (bridge) | `extension/` | every Pi session (TUI + pi-web), auto-discovered |

## Data flow

```
Pi session LLM call
  → extension/index.js measures (same algorithm/settings as pi-gauge)
  → pi.events.emit("gauge-status/pill", { text, final, ts })   [per-session bus]
  → plugin/server-plugin.js (hosts the pi-session-events capability)
  → package-paired channel → plugin/browser/pi-web-plugin.js
  → <span class="gauge-status-pill"> appended to the status-bar shadow .bar
    (the app lives inside the <pi-web-app> shadow tree — deep search required)
  → plus a sessionLabels contribution on the selected session's sidebar row
```

The pill auto-hides 5 s after frame silence; the extension also emits an
explicit clear frame on `agent_end`, so it disappears as soon as the agent's
work ends. The channel is only opened for the selected session hosted in the
selected workspace (cross-workspace sessions are rejected by the backend).

## Installation

```sh
git clone https://github.com/pitobread/pi-web-gauge.git ~/gauge-status
ln -s ~/gauge-status/plugin    ~/.pi-web/plugins/gauge-status
ln -s ~/gauge-status/extension ~/.pi/agent/extensions/gauge-status
# restart the pi-web session daemon, reload the browser page
```

The extension also runs in TUI sessions; the bus emit is a no-op there (no
listeners), so pi-gauge's TUI pill is unaffected.

## Lifecycle / maintenance

- Survives `pi-web update`: both parts live outside
  `node_modules/@jmfederico/pi-web`.
- Server plugin changes need a pi-web daemon restart; browser-only changes
  only need a page reload (the browser catalog is rescanned from disk per
  request). The extension is picked up per new session.
- The browser entry is paired with the server plugin: the manifest only
  exposes the channel peer once the server plugin is active in the daemon.
- If pi-web's status bar internals change (e.g. `.bar` class or the
  `pi-web-app` shadow tree), the injection in
  `plugin/browser/pi-web-plugin.js` (`findStatusBar` / `attach`) may need
  adjusting.
- To disable: remove both symlinks and restart the daemon.

## Development notes

- Browser plugin API: `PluginApi` v1 (`client/plugins/api.d.ts`) —
  contributions (`sessionLabels`), `ctx.peer.openChannel(name, params,
  {signal, onData})`, `ctx.subscribe("selection-changed")`,
  `ctx.getWorkspaceCwd()`.
- Server plugin API: `PluginContext {scope, input, signal, send}`; bus via
  `ctx.input.hostPiSessionEventsCapability("gauge-status", {on, emit, close})`
  — the bus connection carries `sessionId` + `workspaceCwd` and is
  single-connection per session (the plugin is a passive host; the
  `pi-session-events` plugin is the sole client).
