# Changelog

## Unreleased

- `desktop_browser` gains `batch`: up to 32 known steps (fill, select, check, click, key, navigate, wait, read) in one call, with exact single-element targets found afresh, local waiting and one compact result. It stops at the first problem, reports what completed, and never replays.
- MCP observations are compact by default: window tabs, up to 60 controls with exact refs, and some text, with anything left out counted. `desktop_observe` gains `query`, `includeText` and `detail: "full"`. CLI sessions are unchanged.
- Batch Mac accessibility attributes, read siblings concurrently with deterministic assembly, and skip unnecessary probes while preserving secure-field checks and nonempty container values. Read tabs and toolbars before page content can exhaust the scan budget.
- Reduce MCP startup by bundling command dependencies; keep the main thread available for previews during native scans.
- `desktop_wait` responds to changes the app announces, reads quiet windows less often, and outlasts momentary read failures. Long reads no longer hold up previews or other connections.
- Identify running apps by bundle ID, kind and web-link support; resolve apps by bundle ID and name the candidate PIDs when a name is ambiguous. `apps` lists menu bar and helper processes only with `includeAccessory`.
- List an app's main window first, with sizes.
- Keep interrupted input paused when the Mac helper restarts or is replaced.
- Keep window previews running while an agent observes or acts.
- Add a macOS backend for the shared desktop broker through the permission-owning Opcode helper.
- Add scoped multiplayer presence, named cursor overlays, participant lists, and explicit input handoff for people and agents.
- Add private sharing credentials, HTTPS clients, and OpenSSH tunnels with verified forwarding readiness.
- Publish agent presence automatically through MCP; preserve uncertain input outcomes and held-input recovery across failures.
- Add remote-access, multiplayer HTTP/browser, and Mac transport tests, plus cross-platform verification CI.


## 0.3.0 — 2026-10-03

- Add a shared Linux X11 desktop service with full-display and window capture, input, and attachment to existing displays.
- Add scoped viewer access, a display-wide control lease, human takeover, stale-observation checks, cancellation, and lifecycle invalidation.
- Add headless H.264 recording with pause/resume, download, exact byte limits, duration limits, and interrupted-recording recovery.
- Add CLI, MCP image responses, an embedding API, a reverse-proxy example, and Zuse integration documentation.
- Support minimal Node installation without model SDKs, detector/OCR packages, model downloads, or API keys. Existing optional agent/browser features remain available through the default install.
- Improve native gesture cleanup and Unicode terminal paste. Explain missing resize dependencies and hide input controls for read-only viewers.

Validated with repository tests and the installed package on a disposable Linux desktop, including real terminal input, viewer control, MCP ownership, and video playback. Live Boat, boxd, E2B and Mac qualification of the new service is not included. Resizing depends on the display's supported modes; the viewer uses PNG polling.
