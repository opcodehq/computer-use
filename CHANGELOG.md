# Changelog

## Unreleased

- A person taking over during an agent's action no longer leaves the desktop unusable until the broker restarts. Neither does reading a window that has just closed, or sending a key the keyboard does not have.
- New `batch`: up to 24 known actions in one request, one resulting screen back. Each step waits for the screen to stop changing. It stops when a window appears over the next point or the keyboard moves elsewhere, says what completed, and keeps control so the agent can continue.
- `observe` takes `image: { maxEdge, format }`. On a busy 3840x2160 screen a 1280-pixel JPEG took 48 ms and 101 KB, against 286 ms and 5.3 MB for the full PNG before. Coordinates are pixels of whatever image was delivered. JPEG needs `sharp`; without it the image is a PNG and labelled so.
- Full PNG frames take about half as long on a busy 4K screen, and encoding no longer blocks viewers and input.
- Drags take about 0.65 s instead of 2.5 s.
- Looking at the screen while a click moves the keyboard to another field no longer fails at random; it looks again.
- Plain typing in a batch no longer waits for the screen to settle.
- New walkthroughs: `walkthrough.start`, `.step`, `.check` and `.stop` record a video with named, timed chapters and pass or fail marks. The pointer and its clicks are drawn in, and time the screen stood still is cut. Short chapters hold their last picture so a person can follow. You get an MP4 with the chapters inside it, a JSON chapter list and a player page that opens from disk. Every call after the start names its walkthrough by `id`. Linux only.
- `desktop_observe` with `image: true` returns the window as a JPEG taken with the same observation as the controls (`maxEdge`, default 1280). Capture uses one long-lived stream per window, so repeat reads take tens of milliseconds, work for windows behind others, and answer at once when nothing changed.
- New `desktop_point` (Mac): click, double-click, right-click, hover, drag, scroll, type and key at pixels of that image, for windows that expose no usable controls. Pointer actions are refused unless the image is from the latest observation and the window has not moved.
- One delivery ladder for every action: accessibility first, then events addressed to the app, then real input. Real input is used only with `policy: "takeover"` (or `CU_INPUT_POLICY=takeover`); it brings the window forward, acts, and can put focus back. Results name the route taken.
- `desktop_batch` on Mac runs up to 16 steps inside the helper in one request against the refs of one observation, waits after each step until the app stops announcing changes, and returns one fresh observation. `CU_NATIVE_BATCH=0` restores the previous step-by-step path.
- Actions settle on the app's own change notifications instead of a fixed pause.
- Two agents can act in different apps at once; reads no longer fail as busy while another app is being driven. Takeover actions still run one at a time.
- `screenshot` falls back to the stream when a one-shot capture fails, which happened for large windows on this build of macOS.
- The installed driver command is self-contained and no longer points into the checkout it was installed from. `cu install --shim-only` repairs it without touching the helper app or its permissions. `cu doctor` names a broken shim or an outdated helper and the command that fixes it.
- Signing uses stable identifiers and, with `CU_CODESIGN_IDENTITY`, a real identity so macOS permissions survive updates. Without it the build is ad-hoc signed and says so.
- The helper reports `protocol: 2`; the proxy refuses to drive an older helper and says to reinstall.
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
