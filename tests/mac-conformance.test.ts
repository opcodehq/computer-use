import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Attempt,
  type AXNode,
  type FixtureState,
  type Manifest,
  type Observation,
  DriverClient,
  UsageError,
  caseDefinitions,
  caseId,
  expandMatrix,
  findNode,
  imagePoint,
  isUnsupported,
  latestState,
  median,
  parseArgs,
  parseLog,
  passCell,
  percentile,
  renderTable,
  renderTotals,
  screenRect,
  sinceReset,
  summarize,
} from "../scripts/mac-conformance.js";

const state: FixtureState = {
  active: false,
  key: false,
  focus: "none",
  window: { x: 60, y: 81, width: 760, height: 622 },
  onActiveSpace: true,
  resets: 1,
  misses: 0,
  buttonPresses: 0,
  buttonClickCount: 0,
  buttonRightClicks: 0,
  buttonHovers: 0,
  field: "",
  fieldSubmits: 0,
  notes: "Line one\nLine two",
  notesSelection: [17, 0],
  checkbox: false,
  popup: "Alpha",
  slider: 25,
  scrollY: 440,
  selectedRow: -1,
  dragStarts: 0,
  drops: 0,
  canvasClicks: { red: 0, green: 0, blue: 0 },
  canvasClickCount: 0,
  canvasRightClicks: 0,
  canvasMisses: 0,
  canvasText: "",
  canvasEnters: 0,
  canvasSelectedAll: false,
};
const manifest: Manifest = {
  pid: 4242,
  windowNumber: 77,
  title: "CU Conformance Fixture",
  log: "/tmp/fixture.jsonl",
  background: true,
  overlay: false,
  window: state.window,
  controls: {
    button: { x: 20, y: 52, width: 180, height: 32 },
    checkbox: { x: 220, y: 56, width: 200, height: 24 },
    popup: { x: 440, y: 52, width: 160, height: 30 },
    field: { x: 20, y: 102, width: 300, height: 24 },
    slider: { x: 340, y: 102, width: 300, height: 24 },
    notes: { x: 20, y: 142, width: 300, height: 140 },
    list: { x: 340, y: 142, width: 300, height: 140 },
    dragSource: { x: 20, y: 302, width: 90, height: 60 },
    dropTarget: { x: 230, y: 302, width: 90, height: 60 },
    canvas: { x: 340, y: 302, width: 400, height: 300 },
    canvasRed: { x: 360, y: 322, width: 100, height: 50 },
    canvasGreen: { x: 480, y: 322, width: 100, height: 50 },
    canvasBlue: { x: 600, y: 322, width: 100, height: 50 },
    canvasText: { x: 360, y: 402, width: 360, height: 160 },
  },
  notesInitial: "Line one\nLine two",
  sliderInitial: 25,
  sliderRange: [0, 100],
};
const line = (
  seq: number,
  control: string,
  event: string,
  changes: Partial<FixtureState> = {},
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    seq,
    t: 1_700_000_000_000 + seq,
    control,
    event,
    state: { ...state, ...changes },
    ...extra,
  });

test("the matrix multiplies every case by condition and policy, background first", () => {
  const definitions = caseDefinitions();
  const ids = new Set(definitions.map((d) => caseId(d, "background", "background")));
  assert.equal(ids.size, definitions.length, "Case names must be unique.");
  for (const target of [
    "button",
    "field",
    "notes",
    "checkbox",
    "popup",
    "list",
    "slider",
    "drag",
    "canvas",
  ])
    assert.ok(
      definitions.some((d) => d.target === target),
      `No case covers ${target}.`,
    );
  // The canvas has no accessibility, so nothing but pixels may address it.
  for (const d of definitions.filter((d) => d.target === "canvas" && d.action !== "hidden"))
    assert.ok(d.via === "point" || d.via === "batch");

  const one = expandMatrix({ conditions: ["background"], policies: ["background"] });
  assert.equal(one.length, definitions.length);
  const all = expandMatrix({
    conditions: ["background", "frontmost"],
    policies: ["background", "takeover"],
  });
  assert.equal(all.length, definitions.length * 4);
  assert.equal(new Set(all.map((item) => item.id)).size, all.length);
  assert.equal(all[0].condition, "background");
  assert.equal(all.at(-1)?.condition, "frontmost");
  assert.equal(all[0].id, "button.press.ax@background+background");
  const firstFrontmost = all.findIndex((item) => item.condition === "frontmost");
  assert.ok(all.slice(firstFrontmost).every((item) => item.condition === "frontmost"));

  const only = expandMatrix({
    conditions: ["background", "frontmost"],
    policies: ["background"],
    only: "canvas.click.point@frontmost",
  });
  assert.deepEqual(
    only.map((item) => item.id),
    ["canvas.click.point@frontmost+background"],
  );
  assert.equal(expandMatrix({ conditions: ["background"], policies: ["takeover"], only: "nothing" }).length, 0);
});

test("steps address controls by where the fixture says they are", () => {
  const nodes: AXNode[] = [
    { ref: "g:0", role: "AXWindow", name: "CU Conformance Fixture", frame: state.window },
    { ref: "g:1", role: "AXButton", name: "Conformance Button", frame: { x: 80, y: 133, width: 180, height: 32 } },
    { ref: "g:2", role: "AXTextField", name: "Conformance Field", frame: { x: 80, y: 183, width: 300, height: 24 } },
    { ref: "g:3", role: "AXScrollArea", name: "", frame: { x: 400, y: 223, width: 300, height: 140 } },
    { ref: "g:4", role: "AXRow", name: "", frame: { x: 401, y: 180, width: 283, height: 20 } },
    { ref: "g:5", role: "AXRow", name: "", frame: { x: 401, y: 224, width: 283, height: 20 } },
    { ref: "g:6", role: "AXButton", name: "no frame" },
  ];
  const at = (name: string) => screenRect(state.window, manifest.controls[name]);
  assert.deepEqual(at("button"), { x: 80, y: 133, width: 180, height: 32 });
  assert.equal(findNode(nodes, at("button"), ["AXButton"])?.ref, "g:1");
  // The window contains the button, but its centre is elsewhere.
  assert.equal(findNode(nodes, at("button"))?.ref, "g:1");
  assert.equal(findNode(nodes, at("list"), ["AXScrollArea"])?.ref, "g:3");
  // A row scrolled out of view lies outside the list and is not chosen.
  assert.equal(findNode(nodes, at("list"), ["AXRow"])?.ref, "g:5");
  assert.equal(findNode(nodes, at("slider"), ["AXSlider"]), undefined);

  const observation: Observation = {
    id: "g",
    nodes,
    frame: { x: 60, y: 81, width: 760, height: 622 },
    imageScale: 2,
  };
  assert.deepEqual(imagePoint(observation, state.window, manifest.controls.button), { x: 220, y: 136 });
  assert.deepEqual(imagePoint(observation, state.window, manifest.controls.slider, 0.75), { x: 1130, y: 228 });
  // The window moved after the fixture reported itself: follow the fixture.
  assert.deepEqual(
    imagePoint(observation, { ...state.window, x: 70 }, manifest.controls.button),
    { x: 240, y: 136 },
  );
  assert.equal(imagePoint({}, state.window, manifest.controls.button), undefined);

  const context = { observation, manifest, state, text: "Hello cu 1" };
  const find = (target: string, action: string, via: string) => {
    const found = caseDefinitions().find((d) => d.target === target && d.action === action && d.via === via);
    assert.ok(found, `${target}.${action}.${via} is not defined.`);
    return found;
  };
  assert.deepEqual(find("button", "press", "ax").steps[0].build(context), { kind: "press", ref: "g:1" });
  assert.deepEqual(find("field", "setValue", "ax").steps[0].build(context), {
    kind: "setValue",
    ref: "g:2",
    text: "Hello cu 1",
  });
  assert.ok("missing" in find("slider", "setValue", "ax").steps[0].build(context));
  assert.deepEqual(find("button", "doubleClick", "point").steps[0].build(context), {
    kind: "clickPoint",
    x: 220,
    y: 136,
    count: 2,
  });
  assert.deepEqual(find("drag", "drag", "point").steps[0].build(context), {
    kind: "dragPoint",
    x: 130,
    y: 664,
    toX: 550,
    toY: 664,
  });
  const submit = find("canvas", "submit", "batch");
  assert.deepEqual(
    submit.steps.map((step) => step.build(context)),
    [
      { kind: "clickPoint", x: 1080, y: 964 },
      { kind: "typeText", text: "Hello cu 1" },
      { kind: "pressKey", key: "Enter" },
    ],
  );
  assert.deepEqual(
    submit.steps.map((step) => step.needs),
    ["image", "id", "id"],
  );
  // Without pixel geometry a point step cannot be addressed at all.
  assert.ok("missing" in submit.steps[0].build({ ...context, observation: { id: "g", nodes } }));
  assert.deepEqual(find("canvas", "hidden", "ax").steps[0].build(context), { kind: "none" });
  const exposed = [...nodes, { ref: "g:7", role: "AXButton", name: "leak", frame: { x: 420, y: 403, width: 100, height: 50 } }];
  assert.ok("missing" in find("canvas", "hidden", "ax").steps[0].build({ ...context, observation: { id: "g", nodes: exposed } }));
});

test("checks read ground truth from fixture state, not from the driver", () => {
  const check = { before: state, manifest, text: "Hello cu 1" };
  const find = (target: string, action: string, via: string) =>
    caseDefinitions().find((d) => d.target === target && d.action === action && d.via === via)!;
  assert.equal(find("button", "press", "ax").check(state, check), false);
  assert.equal(find("button", "press", "ax").check({ ...state, buttonPresses: 1 }, check), true);
  // Two presses from one request is a failure, not a pass.
  assert.equal(find("button", "press", "ax").check({ ...state, buttonPresses: 2 }, check), false);
  assert.equal(find("notes", "type", "point").check({ ...state, notes: "Line one\nLine twoHello cu 1" }, check), true);
  assert.equal(find("notes", "type", "point").check({ ...state, notes: "Hello cu 1" }, check), false);
  assert.equal(find("slider", "click", "point").check({ ...state, slider: 78.2 }, check), true);
  assert.equal(find("slider", "click", "point").check(state, check), false);
  const scroll = find("list", "scroll", "point");
  assert.equal(scroll.check(state, check), false);
  assert.equal(scroll.check({ ...state, scrollY: 320 }, check), true);
  assert.equal(scroll.detail?.({ ...state, scrollY: 560 }, check), "scrollY 440 to 560");
  assert.equal(find("canvas", "click", "point").check({ ...state, canvasClicks: { red: 0, green: 1, blue: 0 } }, check), true);
  assert.equal(
    find("canvas", "click", "point").check({ ...state, canvasClicks: { red: 0, green: 1, blue: 0 }, canvasMisses: 1 }, check),
    false,
  );
});

test("the fixture log parses line by line and survives a partial tail", () => {
  const text = [
    line(1, "fixture", "ready", {}, { manifest }),
    line(2, "button", "press", { buttonPresses: 1 }, { value: 1 }),
    line(3, "fixture", "reset", { resets: 2 }, { value: 2 }),
    line(4, "field", "change", { field: "Zürich ☕ 東京" }, { key: "field", value: "Zürich ☕ 東京" }),
    "not json at all",
    JSON.stringify({ seq: 5, control: "field" }),
    line(6, "canvas", "click", { canvasClicks: { red: 0, green: 1, blue: 0 } }, { value: "green", x: 190, y: 45 }),
    '{"seq":7,"control":"canvas","event":"te',
  ].join("\n");
  const events = parseLog(text);
  assert.deepEqual(
    events.map((event) => event.seq),
    [1, 2, 3, 4, 6],
  );
  assert.equal(events[0].manifest?.pid, 4242);
  assert.equal(events[3].state.field, "Zürich ☕ 東京");
  assert.equal(events[4].x, 190);
  assert.equal(latestState(events)?.canvasClicks.green, 1);
  // The press came before the reset, so this attempt did not cause it.
  assert.deepEqual(
    sinceReset(events).map((event) => `${event.control} ${event.event}`),
    ["field change", "canvas click"],
  );
  assert.equal(sinceReset(events.slice(0, 2)).length, 2);
  assert.deepEqual(parseLog(""), []);
  assert.equal(latestState([]), undefined);
});

test("median and p95 follow their definitions", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.ok(Number.isNaN(median([])));
  const hundred = Array.from({ length: 100 }, (_, index) => 100 - index);
  assert.equal(percentile(hundred, 95), 95);
  assert.equal(percentile(hundred, 50), 50);
  assert.equal(percentile(hundred, 100), 100);
  assert.equal(percentile(hundred, 0), 1);
  // With five samples the slowest one is the 95th percentile.
  assert.equal(percentile([10, 20, 30, 40, 500], 95), 500);
  assert.equal(percentile([42], 95), 42);
  assert.ok(Number.isNaN(percentile([], 95)));
  const input = [3, 1, 2];
  percentile(input, 50);
  assert.deepEqual(input, [3, 1, 2], "Inputs must not be reordered.");
});

test("only missing capability counts as unsupported", () => {
  assert.ok(isUnsupported({ code: "UnsupportedAction", message: "This driver supports press." }));
  assert.ok(isUnsupported({ code: "InvalidRequest", message: "Unknown method." }));
  assert.ok(isUnsupported({ code: "DriverError", message: "unknown method observe" }));
  assert.ok(!isUnsupported({ code: "UserActiveInTarget", message: "The target app is currently foreground." }));
  assert.ok(!isUnsupported({ code: "WindowOffScreen", message: "No input sent." }));
});

test("the table reports n/k, timings, routes and refusal codes per case", () => {
  const matrix = expandMatrix({ conditions: ["background"], policies: ["background"] }).filter((item) =>
    ["button.press.ax", "canvas.click.point", "list.scroll.ax", "field.type.ref"].some((name) => item.id.startsWith(name + "@")),
  );
  assert.equal(matrix.length, 4);
  const [press, type, scroll, canvas] = matrix.map((item) => item.id);
  assert.match(press, /^button\.press/);
  assert.match(canvas, /^canvas\.click/);
  const attempt = (id: string, number: number, values: Partial<Attempt>): Attempt => ({
    id,
    attempt: number,
    status: "pass",
    routes: [],
    deliveries: [],
    observeMs: 0,
    actMs: 0,
    ...values,
  });
  const attempts: Attempt[] = [
    ...[160, 170, 180, 190, 900].map((actMs, index) => attempt(press, index + 1, { routes: ["ax"], observeMs: 20 + index, actMs })),
    attempt(type, 1, { routes: ["ax", "background"], observeMs: 40, actMs: 300 }),
    attempt(type, 2, { status: "fail", routes: ["ax"], observeMs: 44, actMs: 200, errorCode: "BackgroundUnavailable", note: "BackgroundUnavailable: The exact keyboard receiver is ambiguous | retry" }),
    attempt(type, 3, { status: "skipped", note: "The fixture could not be made background." }),
    attempt(scroll, 1, { status: "fail", observeMs: 30, errorCode: "WindowOffScreen", note: "WindowOffScreen: No input sent." }),
    attempt(scroll, 2, { status: "fail", observeMs: 34, errorCode: "WindowOffScreen" }),
    attempt(canvas, 1, { status: "unsupported", errorCode: "UnsupportedAction", note: "UnsupportedAction: no observe" }),
  ];
  const summaries = summarize(matrix, attempts);
  const row = (id: string) => summaries.find((summary) => summary.id === id)!;
  assert.equal(row(press).passes, 5);
  assert.equal(row(press).attempts, 5);
  assert.deepEqual(row(press).actMs, { median: 180, p95: 900 });
  assert.deepEqual(row(press).observeMs, { median: 22, p95: 24 });
  assert.deepEqual(row(press).routes, { ax: 5 });
  assert.equal(passCell(row(press)), "5/5");
  // A skipped attempt is not part of k.
  assert.equal(passCell(row(type)), "1/2");
  assert.equal(row(type).skipped, 1);
  assert.deepEqual(row(type).routes, { "ax+background": 1, ax: 1 });
  assert.deepEqual(row(type).codes, { BackgroundUnavailable: 1 });
  assert.equal(passCell(row(scroll)), "0/2");
  assert.deepEqual(row(scroll).codes, { WindowOffScreen: 2 });
  assert.equal(passCell(row(canvas)), "unsupported");
  assert.equal(row(canvas).actMs, undefined);

  const table = renderTable(summaries);
  const lines = table.trimEnd().split("\n");
  assert.equal(lines.length, 2 + matrix.length);
  const columns = lines[0].split(" | ").length;
  // An escaped bar inside a note must not add a column.
  for (const text of lines) assert.equal(text.replaceAll("\\|", "").split(" | ").length, columns, text);
  assert.match(lines[0], /Pass .* Route reported .* Observe ms \(median \/ p95\) .* Act ms \(median \/ p95\) .* Refusals/);
  const pressLine = lines.find((text) => text.startsWith("| button | press | ax "));
  assert.ok(pressLine);
  assert.match(pressLine, /\| 5\/5 \| ax ×5 \| 22 \/ 24 \| 180 \/ 900 \|/);
  assert.match(table, /\| 0\/2 \|  \| 32 \/ 34 \| 0 \/ 0 \| WindowOffScreen ×2 \| WindowOffScreen: No input sent\. \|/);
  assert.match(table, /\| unsupported \|/);
  assert.match(table, /ambiguous \\\| retry/);

  const totals = renderTotals(summaries);
  assert.match(totals, /\| ax \| background \| background \| 2 \| 0 \| 5\/7 \|/);
  assert.match(totals, /\| point \| background \| background \| 1 \| 1 \| 0\/0 \|/);
  assert.equal(passCell(summarize(matrix, [])[0]), "not run");
});

test("flags parse with safe defaults and reject what is not implemented", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.repeat, 5);
  assert.deepEqual(defaults.policies, ["background"]);
  assert.deepEqual(defaults.conditions, ["background", "frontmost"]);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.fixtureMode, "auto");
  assert.equal(parseArgs(["--fixture-mode", "regular", "--start-delay", "15"]).startDelaySeconds, 15);
  assert.throws(() => parseArgs(["--fixture-mode", "panel"]), UsageError);
  const parsed = parseArgs(["--repeat", "3", "--policy", "both", "--condition", "frontmost", "--only", "canvas", "--out", "results", "--dry-run", "--driver", "./desktop-driver"]);
  assert.equal(parsed.repeat, 3);
  assert.deepEqual(parsed.policies, ["background", "takeover"]);
  assert.deepEqual(parsed.conditions, ["frontmost"]);
  assert.equal(parsed.only, "canvas");
  assert.equal(parsed.out, "results");
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.driver, "./desktop-driver");
  assert.throws(() => parseArgs(["--repeat", "0"]), UsageError);
  assert.throws(() => parseArgs(["--repeat"]), UsageError);
  assert.throws(() => parseArgs(["--policy", "foreground"]), UsageError);
  assert.throws(() => parseArgs(["--app", "com.apple.Notes"]), /not implemented/);
  assert.throws(() => parseArgs(["--driver", "a", "--socket", "b"]), UsageError);
  assert.throws(() => parseArgs(["--verbose"]), /Unknown option/);
});

test("the driver client matches replies by id across split and joined chunks", async () => {
  const sent: { id: string; method: string; pid?: number }[] = [];
  const client = new DriverClient((text) => sent.push(JSON.parse(text)), () => {}, "test");
  const status = client.request("status");
  const snapshot = client.request("snapshot", { pid: 7 });
  assert.deepEqual(
    sent.map((request) => request.method),
    ["status", "snapshot"],
  );
  assert.equal(sent[1].pid, 7);
  assert.notEqual(sent[0].id, sent[1].id);
  const second = JSON.stringify({ id: sent[1].id, ok: false, error: { code: "AccessibilityDenied", message: "Enable Accessibility.", delivery: "notDispatched" } });
  const first = JSON.stringify({ id: sent[0].id, ok: true, data: { protocol: 2 } });
  // Out of order, one reply cut in half, and one for a request nobody is waiting on.
  client.feed(second.slice(0, 20));
  client.feed(second.slice(20) + "\n" + JSON.stringify({ id: "stale", ok: true }) + "\n" + first + "\n");
  const ok = await status;
  assert.ok(ok.ok);
  assert.deepEqual(ok.data, { protocol: 2 });
  assert.ok(ok.ms >= 0);
  const refused = await snapshot;
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "AccessibilityDenied");

  const slow = await client.request("observe", {}, 10);
  assert.ok(!slow.ok);
  assert.equal(slow.error.code, "Timeout");

  const waiting = client.request("status");
  client.fail(Error("The helper closed the connection."));
  await assert.rejects(waiting, /closed the connection/);
  await assert.rejects(client.request("status"), /closed the connection/);
});
