# Native Zuse host integration

Zuse owns task consent and its floating preview. Opcode owns native input and
capture; the existing coding agent makes decisions. Configure the installed
runtime with `zuse computer setup --cu /absolute/path/to/cu`. The MCP command
includes `--no-preview` to avoid a second player.

## Independent capture

`desktop_preview_frame({app,windowId,after?})` returns a bounded JPEG `frame`,
`sequence`, `capturedAt`, `pid` and `windowId`. It never changes accessibility
refs. Use a separate viewer connection. Mac uses an exact-window ScreenCaptureKit
stream, up to 15 FPS and 960 pixels, stopped after three seconds without readers.
Linux captures the exact X11 window without perception. Never substitute a
whole-screen capture when a window disappears. Viewing does not resume input.

## Native actions

- `desktop_select_text`: an exact UTF-16 range in an observed text control.
- `desktop_scroll`: one advertised accessibility page action, no pixel fallback.
- `desktop_menu`: an observed menu control, without app activation.
- `desktop_paste`: one text, regular workspace image or file into a focused editor.
  Canonicalize and bound files before clipboard access. Clipboard contents stay
  local; do not replace a newer human copy. Hard crashes cannot guarantee restore.
- `desktop_batch`: up to eight declared actions. Resolve unique semantic targets
  afresh between steps; stop on ambiguity or unknown delivery, never replay.

Mac needs Accessibility, Screen Recording for capture, and Input Monitoring for
physical Escape. Run `cu input-permission` and restart the helper after granting
it. Escape, screen sleep and session interruption pause native input. Resume is
explicit and requires fresh observation. Background down/up sequences retain
cleanup releases through interruption. These paths require real Mac build and
permission qualification; Linux fixtures do not prove Mac behavior.

## Named cursors

`bun scripts/demo-multicursor.ts` starts a disposable Xephyr display and writes an
owner-readable `.context/multicursor/viewer.html` launcher. Two scripted
participants publish named cursors while the real broker input lease rotates.
No OS input is sent. This is labelled scripted presence, not autonomous agents.
Real agents publish intended targets through the same API. One shared desktop
has one physical input lease; independent simultaneous input needs separate
desktops.

## Benchmarks

The agreed first agent is Codex `gpt-6.1-sol`, medium reasoning. Both execution
drivers use the identical screenshot agent, with built-in shell and DOM tools
disabled. Keep task variants, image digest, effort, budgets and evaluator fixed.

```sh
CU_BENCH_MODEL=gpt-6.1-sol CU_BENCH_EFFORT=medium CU_BENCH_DRIVER=cua \
  PYTHONPATH=. cb run dataset cua-bench-basic --task-filter click-button \
  --max-variants 1 --agent-import-path benchmarks.cua_agent:CurrentCodex \
  --model gpt-6.1-sol --max-steps 20 --runtime runc -j 1
```

For Opcode, set `CU_BENCH_DRIVER=opcode` and `CU_OPCODE_BUNDLE` to a trusted tar.gz
containing only `cu-desktop` (compiled src/desktop/cli.ts) and `cu-x11`. The adapter
installs them inside the SAME task sandbox and attaches to its display. It never
copies host model logins. Vertical Cua scrolling maps one line to 40 pixels;
unsupported actions refuse. Record that mapping in comparison reports.

Build that bundle on Linux with `bun scripts/build-benchmark-bundle.mjs
.context/benchmark-runtime` (requires X11 and Xtst development libraries).
Run all 13 basic tasks with `--max-variants 1` and omit `--task-filter`.

Odysseys2 tasks come from `ljang0/odysseys2-benchmark`:

```sh
bun scripts/benchmark-suites.ts --dataset /path/to/odysseys2-tasks.json \
  --model gpt-6.1-sol --task-id cmub-100 --dry-run
```

Execution requires a fresh isolated environment, a scoped agent credential and
a new output directory. Multi-task runs require an explicit JSON argv reset
command, run before every task. Rubrics never reach the agent. Grade with
`scripts/grade-odysseys2.ts`, supplying the release judge prompt and exact task,
attempt and judge model. Screenshots, actions, timing and delivered files are
recorded. Missing rubric items receive zero; fabrication flags zero the attempt.
This independent evidence builder is not the unreleased original runner. Do not
claim reproduced or verified leaderboard scores. Agent completion is separate
from evaluator success. Token usage is unmeasured; upstream zero defaults are
not measured cost.

The adapter renews presence and control inside the task sandbox, independently
of screenshot transfer. Presence throttling may skip a visual cursor update;
it never retries OS input or reacquires revoked control. Acknowledged input is
followed by a 200 ms render wait before its screenshot. Attempt reports retain
dispatch receipts and hash the agent instructions, tools and capture timing.
Development runs across different hashes or budgets are not a single pass@1 run.

### Reproducible Cua Basic batch

The December 5 final batch (`.context/cua-basic-codex-final-v3`) passed all 13
variant-zero tasks in one run: Codex `gpt-6.1-sol`, medium, 60 tool calls per task,
one attempt, the same native bundle and pinned bench-web image. This uses an
explicit WebKit drag-fixture compatibility patch. It is **not** a result on the
unmodified upstream fixture. Instructions, variants and evaluator Python files
are byte-identical; only the draggable's text payload/move effect is supplied.
The original empty-transfer fixture failed with Opcode, Cua and its oracle.

```sh
python3 scripts/prepare-cua-basic.py /path/to/cua-bench-basic .context/cua-basic-compatible
CU_BENCH_FIXTURE_MANIFEST=$PWD/.context/cua-basic-compatible/fixture-provenance.json \
CU_BENCH_MODEL=gpt-6.1-sol CU_BENCH_EFFORT=medium CU_BENCH_DRIVER=opcode \
CU_OPCODE_BUNDLE=/absolute/path/to/bundle.tar.gz PYTHONPATH=. \
  cb run dataset .context/cua-basic-compatible --max-variants 1 \
  --agent-import-path benchmarks.cua_agent:CurrentCodex --model gpt-6.1-sol \
  --max-steps 60 --runtime runc -j 2 --output-dir NEW_DIRECTORY
```

Native Linux input preflights short printable text against the active keyboard
layout and sends keyboard events, supporting controls that refuse clipboard
paste (including date segments). Unsupported layouts, long text and Unicode
retain the clipboard route. There is no fallback after any event was sent.
Native drag includes time for the toolkit drag loop and final target negotiation.

For a bounded public-task pilot on an owned disposable Cua sandbox, run
`python -m benchmarks.odysseys_pilot --sandbox ID --dataset PATH --model
gpt-6.1-sol --task-id cmub-001 --max-steps 40 --timeout-seconds 480 --output NEW_DIR`.
Set the same Opcode driver and bundle environment variables. This starts a fresh
logged-out browser profile; it neither releases the caller-owned sandbox nor
claims that an eight-minute pilot reproduces the release evaluation budget.

### Long tasks and browser-assisted track

The agent can checkpoint and explicitly replace its own deliverables, read them
back, keep a requirements/coverage plan, and write real multi-sheet XLSX files.
XLSX cells are literal values; formula-like source strings remain text. The judge
extracts worksheet contents from the actual workbook, rather than trusting a
claimed summary. A final review gives the agent one chance to repair omissions
using task requirements and its own artifacts, never the evaluator rubric.
Each result includes remaining action/time budget. A 60-minute run can use
`--max-steps 1000 --timeout-seconds 3600` rather than the short pilot defaults.

`--browser-assisted` is an explicit, separate Odysseys2 track. It starts a fresh
Chrome profile in the disposable sandbox, forwards its debugging port over the
SDK's owned loopback tunnel, and reuses Opcode's page/ref-bound browser tools.
The model cannot choose debugging endpoints, arbitrary JavaScript, host file
uploads or direct HTTP tools. DOM snapshots include exact anchor URLs. This is
not screenshot-only computer use, and browser actions are separate from native
input leases. Do not combine the two tracks' scores.

Build the Node bridge with:

```sh
bun build scripts/benchmark-browser-bridge.ts --target=node \
  --external playwright-core --outfile .context/benchmark-browser.mjs
```

Use Node 20+ (`CU_BENCH_NODE=/absolute/path/to/node`) and add `--browser-assisted`
to the pilot command. Both tracks keep the same Codex model and effort. The
published Odysseys2 leading systems use CDP/browser infrastructure; exact parity
still requires the original execution and evidence-building conditions.

The browser bridge uses a shorter per-action wait than its outer cancellation
deadline. A consent overlay therefore produces a bounded action failure while
leaving the connection usable. Explicit `reconnect` attaches only the same
runner-owned endpoint, preserves tabs, returns fresh page IDs and refs, and does
not replay input. Concurrent close operations are serialized. This recovery is
covered by the real-browser integration test; the completed long attempt that
exposed the failure remains an unchanged, pre-fix record.

### Independent full-evidence grading

The original `grade-odysseys2.ts` is a passive evidence-packet development judge.
Large traces can instead use `grade-recorded-attempt.ts`. Its read-only
`read_evidence` capability is confined to recorded artifacts, trajectory entries
and screenshots. It has no live browser, shell, arbitrary paths or write tool.
Every read is journaled; text is paginated, and read/time budgets are explicit.
This retrieval protocol differs from the paper's passive judge and must be
labelled independently, even with the same released base prompt and model.

```sh
bun scripts/grade-recorded-attempt.ts --dataset /path/to/odysseys2-tasks.json \
  --judge-prompt /path/to/judge-prompt.txt --attempt /path/to/frozen-attempt \
  --task-id cmub-001 --model gpt-5.6-luna --effort xhigh \
  --max-reads 2048 --output-name grade-luna-retrieval.json
```

The published judge model/effort is available through the current Codex harness.
It is separate from the chosen task agent (`gpt-6.1-sol`, medium). A raw judge
score is not a field-by-field independent audit or a leaderboard rank. Keep the
agent's disclosed limitations alongside the grade. The Codex bridge disables
unrequested built-ins and fails on observed shell, file-change, web-search,
connector, image-generation or delegation tool execution outside its capability.

Regenerate the complete development inventory without selecting the best retry:

```sh
python3 scripts/report-benchmark-evidence.py \
  --batch .context/cua-basic-codex-final-v3 --output .context/benchmark-evidence.json
```

### Recorded first-task development results

On December 5, all three cmub-001 attempts were graded with the same
`gpt-5.6-luna`/xhigh retrieval-judge instructions hash and 2,048-read budget:

| Attempt | Outcome | Independent rubric score |
| --- | --- | --- |
| Original native short pilot | 40-call limit; no deliverables | 9.09 |
| Longer native screenshot-only | Timed out at 60 minutes; saved partial artifacts | 54.55 |
| Browser-assisted | Ended after 30.3 minutes with disclosed limitations | 100 |

The earlier 18.18 pilot grade used a different judge (Sol/medium). Do not compare
that number directly with the calibrated Luna grades. The browser score is the
judge's raw finding, not proof of flawless deliverable quality: the agent still
disclosed incomplete configuration labels, promotion terms and exact manufacturer
verification. A separate deterministic audit corroborates product-page visits
for all 34 retained ASINs and preserves unresolved action references/errors.
The complete task has not been rerun after the subsequent browser recovery fix.
These are one-task development results, not a mean over 100 tasks or any verified
leaderboard rank. All completed attempts, judge failures, quality notes and
source artifacts remain in the local evidence inventory.
