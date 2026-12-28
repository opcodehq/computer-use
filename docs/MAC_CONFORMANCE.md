# Mac conformance suite

The suite measures how often each kind of action really lands on a Mac, and how long it takes. It drives a small fixture app through the CU helper and produces one table: target × action × way of acting × condition × policy, each case repeated k times.

The driver is never trusted about the outcome. The fixture appends one JSON line to its own log for every effect a person could see, and the runner reads that log to decide pass or fail.

## Run it

```sh
bun scripts/mac-conformance.ts                      # 5 repeats, background policy, both conditions
bun scripts/mac-conformance.ts --dry-run            # status and one observation of the fixture, no input
bun scripts/mac-conformance.ts --list               # print the case names and exit, on any platform
bun scripts/mac-conformance.ts --only canvas --repeat 20 --policy both --out results/canvas
bun scripts/mac-conformance.ts --driver "$CU_NATIVE_DIR/desktop-driver"
bun test tests/mac-conformance.test.ts              # the pure parts, on any platform
```

It needs macOS with the Xcode command line tools (`xcrun swiftc`) and Bun. Nothing is installed: the fixture is compiled into a temporary directory and removed afterwards.

By default the runner connects to the installed helper at `/tmp/opcode-cu-<uid>/driver.sock`. If the socket is missing, start the helper first:

```sh
/usr/bin/open -g -a "$HOME/Library/Application Support/Opcode/CU Driver.app"
```

| Flag | Meaning |
| --- | --- |
| `--repeat k` | Attempts per case. Default 5. |
| `--out <dir>` | Where `results.json` and `results.md` go. Default: a new directory under the system temporary directory, printed at the end. |
| `--policy background\|takeover\|both` | The `policy` sent with every `execute` and `batch`. Default `background`. |
| `--condition background\|frontmost\|both` | Where the fixture is when acted on. Default `both`. |
| `--only <substring>` | Keep cases whose name contains this. Names look like `canvas.click.point@background+takeover`. |
| `--driver <path>` | Talk to a `desktop-driver` binary over stdin and stdout instead of the helper socket. |
| `--socket <path>` | Another helper socket. |
| `--max-edge <pixels>` | Passed to `observe` as `maxEdge`. |
| `--settle <ms>` | How long to wait for the effect to show in the fixture log. Default 1500. |
| `--fixture-mode auto\|regular\|overlay` | See "Full-screen Spaces" below. Default `auto`. |
| `--start-delay <seconds>` | Wait after the fixture window is up, for the manual other-Space run. |
| `--dry-run` | `status`, `apps`, `windows` and one `observe` (or `snapshot`). No `execute`. |
| `--app <bundle id or name>` | Reserved for real-app smoke cases. Not implemented; the runner refuses it. |

The exit code is 0 however many cases fail. It is 1 for a harness error (no helper, no Accessibility, the fixture will not build or stay up) and 64 for a bad flag.

## Permissions

The process that sends input needs **Accessibility** (System Settings > Privacy & Security > Accessibility). With the socket that is the installed helper, "CU Driver". With `--driver` it is the app that launched the binary, usually your terminal. Without it the runner stops with a harness error, because nothing can be observed.

**Screen Recording** for the same identity is needed for `observe` to return an image, which every pixel-addressed case depends on. Without it those cases show the helper's refusal code.

The runner itself and the fixture need no permission.

## Conditions

- **background**: the fixture is not the active app and its window is on the current Space. It may be partly covered by other windows.
- **frontmost**: the fixture is the active app. The runner asks the fixture to activate itself, so **your keyboard focus moves to the fixture until those cases finish**. Background cases run first, and the fixture hands the foreground back to the previous app when it quits or when a background case follows.
- **window on another Space**: not automated. To measure it, run `bun scripts/mac-conformance.ts --condition background --fixture-mode regular --start-delay 15` from a normal desktop Space and switch to a different Space during the delay. Every attempt made while the window is away is marked "Window on another Space" in the notes, from the fixture's own `onActiveSpace` state.

While it runs, keep the pointer away from the fixture window and do not type into it. Your own clicks and hovers are recorded like any others.

### Full-screen Spaces

A regular app cannot open a window on another app's full-screen Space, and the helper sees no windows for an app whose window is on another Space. In `auto` mode the runner notices that the fixture opened elsewhere and relaunches it with `--overlay`: an accessory app (no Dock icon) whose window joins every Space. `results.json` records this as `fixture.overlay`. Prefer running from a normal desktop Space, where the fixture is an ordinary regular app.

## Reading the table

`results.md` has a totals table and then one row per case.

- **Target / Action**: the control and what was attempted. `canvas` is the custom-drawn view with accessibility off.
- **Via**: how the action was addressed.
  - `ax`: existing semantic actions on a node (`press`, `setValue`, `insertText`, `focus`, `selectText`, `scroll`, `menu`).
  - `ref`: existing synthesized input addressed to a node (`backgroundClick`, `backgroundText`, `backgroundKey`, `doubleClick`, `rightClick`, `hover`, `drag`).
  - `point`: protocol 2 pixel actions (`clickPoint`, `dragPoint`, `scrollPoint`, `typeText`, `pressKey`), one `observe` and one `execute` per step.
  - `batch`: the same steps sent as one `batch`.
- **Pass**: `n/k`. k counts attempts really made. `unsupported` means the helper answered `UnsupportedAction`, `InvalidRequest` or "Unknown method", and the case was not repeated. `skipped` means the fixture could not be put in the condition.
- **Route reported**: the `route` in the helper's replies, one per step joined by `+`, with how many attempts reported it. `unreported` is a helper that sends no route (protocol 1).
- **Observe ms / Act ms**: median and 95th percentile (nearest rank) over the attempts made. Each is the sum over the steps of one attempt, timed in the runner from request to reply. The act time includes whatever settling pause the helper adds before replying.
- **Refusals**: error codes the helper returned, with counts. An attempt whose action was refused can still pass if the effect shows up anyway.
- **Notes**: the first failure's message, or a reading such as `slider 76.4` or `scrollY 440 to 560`. "No error, and the fixture saw nothing" is a silent drop: the helper reported success and nothing arrived.

`results.json` holds every attempt with its routes, deliveries, timings, error code and message, plus the helper's `status` and the fixture manifest.

How a pass is decided, case by case, is the `check` of each entry in `caseDefinitions()` in `scripts/mac-conformance.ts`. Three are deliberately loose: slider positions pass within 8 of the wanted value, a scroll passes on any movement (the direction is in the notes), and a row selection passes on any row.

## The fixture

`tests/fixtures/mac-conformance/Fixture.swift` is one file, built with `-parse-as-library` (it has an `@main` type, so an editor that compiles it as a script reports a false error):

```sh
xcrun swiftc -swift-version 5 -parse-as-library -framework AppKit tests/fixtures/mac-conformance/Fixture.swift -o /tmp/cu-fixture
/tmp/cu-fixture --log /tmp/cu-fixture.jsonl --selftest      # drives every control through AppKit, checks the log, exits 0 or 1
/tmp/cu-fixture --log /tmp/cu-fixture.jsonl --background    # show the window without activating
```

It prints one JSON line on stdout once its window is up: pid, window number, and each control's frame in window points from the window's top left corner. Every log line has `seq`, `t` (ms), `control`, `event`, an optional `value`, and `state`, the whole state after the event. `SIGUSR1` resets it to its initial state and logs a `reset` line; with `--stdin` the lines `reset`, `activate`, `background` and `quit` do the same job and the app quits when stdin closes.

## What it does not cover

- Real apps. The fixture is AppKit. Chromium, Electron, WebKit pages, Catalyst and games are not represented; `--app` is reserved for that.
- Windows on another Space (manual, above), minimized or hidden windows, other displays, and Stage Manager.
- System drag and drop. The drag source follows the mouse inside the window; no pasteboard drag session is started.
- The first-click rule. The custom view accepts the first mouse click on an inactive window, so the table measures delivery, not whether an app ignores a click that only activates it.
- Menu bar menus, context menu contents, sheets, alerts, secure fields, input methods and dead keys.
- Whether the user was disturbed. The suite does not check that the real pointer stayed put or that focus was not stolen during background cases.
- Screenshot correctness. Pixel cases prove the coordinate mapping only through where the click landed.
