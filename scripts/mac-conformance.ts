// Measures how often each kind of action lands on a Mac, and how long it takes.
//
//   bun scripts/mac-conformance.ts [--repeat 5] [--out <dir>] [--policy background|takeover|both]
//                                  [--condition background|frontmost|both] [--only <substring>]
//                                  [--driver <desktop-driver>] [--socket <path>] [--max-edge <pixels>]
//                                  [--settle <ms>] [--fixture-mode auto|regular|overlay]
//                                  [--start-delay <seconds>] [--dry-run] [--list]
//
// It builds tests/fixtures/mac-conformance/Fixture.swift, launches it, and runs
// every case k times. The driver is never trusted about the outcome: after each
// action the fixture's own event log says what happened. See docs/MAC_CONFORMANCE.md.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { arch, release, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the fixture says is true right now. Every log line carries one. */
export interface FixtureState {
  active: boolean;
  key: boolean;
  focus: string;
  window: Rect;
  /** False when the window sits on a Space other than the one being shown. */
  onActiveSpace: boolean;
  resets: number;
  misses: number;
  buttonPresses: number;
  buttonClickCount: number;
  buttonRightClicks: number;
  buttonHovers: number;
  field: string;
  fieldSubmits: number;
  notes: string;
  notesSelection: [number, number];
  checkbox: boolean;
  popup: string;
  slider: number;
  scrollY: number;
  selectedRow: number;
  dragStarts: number;
  drops: number;
  canvasClicks: Record<string, number>;
  canvasClickCount: number;
  canvasRightClicks: number;
  canvasMisses: number;
  canvasText: string;
  canvasEnters: number;
  canvasSelectedAll: boolean;
}

export interface FixtureEvent {
  seq: number;
  t: number;
  control: string;
  event: string;
  value?: unknown;
  key?: string;
  state: FixtureState;
  manifest?: Manifest;
  [extra: string]: unknown;
}

/** Printed by the fixture once its window is up. Control frames are in window
 * points from the window's top left corner, title bar included. */
export interface Manifest {
  pid: number;
  windowNumber: number;
  title: string;
  log: string;
  background: boolean;
  /** An accessory app whose window joins every Space. See Fixture.swift. */
  overlay: boolean;
  window: Rect;
  controls: Record<string, Rect>;
  notesInitial: string;
  sliderInitial: number;
  sliderRange: [number, number];
}

export interface AXNode {
  ref: string;
  role: string;
  name: string;
  value?: string;
  actions?: string[];
  enabled?: boolean;
  focused?: boolean;
  frame?: Rect;
}

export interface Observation {
  id: string;
  nodes: AXNode[];
  windowId?: number;
  windowOnScreen?: boolean;
  /** Present only when the helper speaks the second protocol. */
  frame?: Rect;
  imageScale?: number;
  image?: { data?: string; mimeType: string; width: number; height: number };
  scan?: { milliseconds: number };
}

export interface DriverError {
  code: string;
  message: string;
  delivery?: string;
}
export type Reply =
  | { ok: true; data: unknown; ms: number }
  | { ok: false; error: DriverError; ms: number };

export type Via = "ax" | "ref" | "point" | "batch";
export type Condition = "background" | "frontmost";
export type Policy = "background" | "takeover";
export type Action = Record<string, unknown> & { kind: string };

/** A step could not even be addressed, for example no node sits where the control is. */
export interface Missing {
  missing: string;
}
export interface StepContext {
  observation: Observation;
  manifest: Manifest;
  state: FixtureState;
  /** Text to type in this attempt. Different every time. */
  text: string;
}
export interface Step {
  /** "nodes" needs the accessibility tree, "image" needs pixel geometry, "id" only a fresh snapshot. */
  needs: "nodes" | "image" | "id";
  build(context: StepContext): Action | Missing;
}
export interface CheckContext {
  before: FixtureState;
  manifest: Manifest;
  text: string;
}
export interface CaseDefinition {
  target: string;
  action: string;
  via: Via;
  steps: Step[];
  check(state: FixtureState, context: CheckContext): boolean;
  /** A short reading of the outcome for the notes column. */
  detail?(state: FixtureState, context: CheckContext): string;
}
export interface MatrixCase {
  id: string;
  definition: CaseDefinition;
  condition: Condition;
  policy: Policy;
}

export type AttemptStatus = "pass" | "fail" | "unsupported" | "skipped";
export interface Attempt {
  id: string;
  attempt: number;
  status: AttemptStatus;
  /** One entry per dispatched step, as the helper reported it. */
  routes: string[];
  deliveries: string[];
  observeMs: number;
  actMs: number;
  errorCode?: string;
  errorMessage?: string;
  errorPhase?: "observe" | "act" | "address" | "condition";
  note?: string;
}
export interface Timing {
  median: number;
  p95: number;
}
export interface Summary {
  id: string;
  target: string;
  action: string;
  via: Via;
  condition: Condition;
  policy: Policy;
  passes: number;
  /** Attempts that were really made: passes plus failures. */
  attempts: number;
  unsupported: number;
  skipped: number;
  routes: Record<string, number>;
  codes: Record<string, number>;
  observeMs?: Timing;
  actMs?: Timing;
  note?: string;
}

// ---------------------------------------------------------------------------
// Pure parts: geometry, the matrix, log parsing, statistics, rendering
// ---------------------------------------------------------------------------

function area(rect: Rect) {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}
function overlap(a: Rect, b: Rect) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Where a control sits on screen, given where the fixture says its window is. */
export function screenRect(window: Rect, control: Rect): Rect {
  return { ...control, x: window.x + control.x, y: window.y + control.y };
}

/** The node that best covers `rect` (screen points). Its centre must lie inside,
 * so the window and other containers around the control never match. */
export function findNode(
  nodes: AXNode[],
  rect: Rect,
  roles?: string[],
): AXNode | undefined {
  let best: AXNode | undefined;
  let bestScore = 0;
  for (const node of nodes) {
    const frame = node.frame;
    if (!frame || (roles && !roles.includes(node.role))) continue;
    const cx = frame.x + frame.width / 2;
    const cy = frame.y + frame.height / 2;
    if (
      cx < rect.x - 2 ||
      cx > rect.x + rect.width + 2 ||
      cy < rect.y - 2 ||
      cy > rect.y + rect.height + 2
    )
      continue;
    const shared = overlap(frame, rect);
    const score = shared / (area(frame) + area(rect) - shared || 1);
    if (score > bestScore) {
      best = node;
      bestScore = score;
    }
  }
  return best;
}

/** A point inside a control, as image pixels of the latest observation.
 * `fx` and `fy` run from 0 at the control's left and top to 1 at its right and bottom. */
export function imagePoint(
  observation: Pick<Observation, "frame" | "imageScale">,
  window: Rect,
  control: Rect,
  fx = 0.5,
  fy = 0.5,
): { x: number; y: number } | undefined {
  const { frame, imageScale } = observation;
  if (!frame || !imageScale) return undefined;
  const screenX = window.x + control.x + control.width * fx;
  const screenY = window.y + control.y + control.height * fy;
  return {
    x: Math.round((screenX - frame.x) * imageScale),
    y: Math.round((screenY - frame.y) * imageScale),
  };
}

const roles: Record<string, string[]> = {
  button: ["AXButton"],
  checkbox: ["AXCheckBox"],
  popup: ["AXPopUpButton"],
  field: ["AXTextField"],
  notes: ["AXTextArea"],
  list: ["AXScrollArea"],
  row: ["AXRow"],
  slider: ["AXSlider"],
  dragSource: ["AXImage"],
  dropTarget: ["AXGroup"],
};

function control(context: StepContext, name: string): Rect {
  const rect = context.manifest.controls[name];
  if (!rect) throw Error(`The fixture manifest has no control named ${name}.`);
  return rect;
}
function refOf(context: StepContext, name: string, role = name) {
  const rect = screenRect(context.state.window, control(context, name));
  return findNode(context.observation.nodes, rect, roles[role])?.ref;
}

/** An existing action addressed to the node covering a control. */
function onNode(
  kind: string,
  name: string,
  extra: (context: StepContext) => Record<string, unknown> = () => ({}),
  role = name,
): Step {
  return {
    needs: "nodes",
    build(context) {
      const ref = refOf(context, name, role);
      if (!ref)
        return { missing: `No ${roles[role]?.join("/")} node covers ${name}.` };
      return { kind, ref, ...extra(context) };
    },
  };
}
/** A pixel action inside a control. */
function atPoint(
  kind: string,
  name: string,
  extra: Record<string, unknown> = {},
  fx = 0.5,
  fy = 0.5,
): Step {
  return {
    needs: "image",
    build(context) {
      const point = imagePoint(
        context.observation,
        context.state.window,
        control(context, name),
        fx,
        fy,
      );
      if (!point)
        return { missing: "The observation has no frame or imageScale." };
      return { kind, ...point, ...extra };
    },
  };
}
function dragBetween(
  from: string,
  to: string,
  fromX = 0.5,
  toX = 0.5,
): Step {
  return {
    needs: "image",
    build(context) {
      const { observation, state } = context;
      const start = imagePoint(
        observation,
        state.window,
        control(context, from),
        fromX,
      );
      const end = imagePoint(
        observation,
        state.window,
        control(context, to),
        toX,
      );
      if (!start || !end)
        return { missing: "The observation has no frame or imageScale." };
      return { kind: "dragPoint", ...start, toX: end.x, toY: end.y };
    },
  };
}
function typeText(text?: string): Step {
  return {
    needs: "id",
    build: (context) => ({ kind: "typeText", text: text ?? context.text }),
  };
}
function pressKey(key: string): Step {
  return { needs: "id", build: () => ({ kind: "pressKey", key }) };
}
const click = (name: string, extra: Record<string, unknown> = {}, fy = 0.5) =>
  atPoint("clickPoint", name, extra, 0.5, fy);
const typed = (context: StepContext) => ({ text: context.text });

/** Slider positions are judged loosely: the knob has width and the track is inset. */
const near = (value: number, wanted: number) => Math.abs(value - wanted) <= 8;
/** Text typed after a click in the notes lands wherever the caret went. */
const notesGained = (state: FixtureState, context: CheckContext, text: string) =>
  state.notes.includes(text) &&
  state.notes.length === context.manifest.notesInitial.length + text.length;
const unicodeText = "Zürich ☕ 東京";

/** Every case, before conditions and policies multiply it. */
export function caseDefinitions(): CaseDefinition[] {
  const cases: CaseDefinition[] = [];
  const add = (
    target: string,
    action: string,
    via: Via,
    steps: Step[],
    check: CaseDefinition["check"],
    detail?: CaseDefinition["detail"],
  ) => cases.push({ target, action, via, steps, check, detail });

  // Standard button. It reports the raw mouse events it receives as well as its action.
  add("button", "press", "ax", [onNode("press", "button")], (s) => s.buttonPresses === 1);
  add("button", "click", "ref", [onNode("backgroundClick", "button")], (s) => s.buttonPresses === 1);
  add("button", "doubleClick", "ref", [onNode("doubleClick", "button")], (s) => s.buttonClickCount === 2);
  add("button", "rightClick", "ref", [onNode("rightClick", "button")], (s) => s.buttonRightClicks === 1);
  add("button", "hover", "ref", [onNode("hover", "button")], (s) => s.buttonHovers >= 1);
  add("button", "click", "point", [click("button")], (s) => s.buttonPresses === 1);
  add("button", "doubleClick", "point", [click("button", { count: 2 })], (s) => s.buttonClickCount === 2);
  add("button", "rightClick", "point", [click("button", { button: "right" })], (s) => s.buttonRightClicks === 1);

  add("checkbox", "press", "ax", [onNode("press", "checkbox")], (s) => s.checkbox);
  add("checkbox", "click", "ref", [onNode("backgroundClick", "checkbox")], (s) => s.checkbox);
  add("checkbox", "click", "point", [click("checkbox")], (s) => s.checkbox);

  // Popup with Alpha, Beta, Gamma. Alpha is selected after a reset.
  add(
    "popup", "select", "ax",
    [
      onNode("menu", "popup"),
      {
        needs: "nodes",
        build(context) {
          const item = context.observation.nodes.find((node) => node.role === "AXMenuItem" && node.name === "Beta");
          return item ? { kind: "press", ref: item.ref } : { missing: "The open menu shows no item named Beta." };
        },
      },
    ],
    (s) => s.popup === "Beta",
  );
  add("popup", "select", "point", [click("popup"), pressKey("ArrowDown"), pressKey("Enter")], (s) => s.popup === "Beta");

  // Single-line text field.
  add("field", "setValue", "ax", [onNode("setValue", "field", typed)], (s, c) => s.field === c.text);
  add("field", "focus", "ax", [onNode("focus", "field")], (s) => s.focus === "field");
  add("field", "type", "ref", [onNode("focus", "field"), onNode("backgroundText", "field", typed)], (s, c) => s.field === c.text);
  add(
    "field", "key", "ref",
    [
      onNode("focus", "field"),
      onNode("backgroundText", "field", () => ({ text: "abc" })),
      onNode("backgroundKey", "field", () => ({ text: "Backspace" })),
    ],
    (s) => s.field === "ab",
  );
  add("field", "type", "point", [click("field"), typeText()], (s, c) => s.field === c.text);
  add("field", "typeUnicode", "point", [click("field"), typeText(unicodeText)], (s) => s.field === unicodeText);
  add("field", "key", "point", [click("field"), typeText("abc"), pressKey("Backspace")], (s) => s.field === "ab");
  add("field", "selectAll", "point", [click("field"), typeText("abc"), pressKey("Meta+a"), typeText("z")], (s) => s.field === "z");
  add("field", "submit", "point", [click("field"), typeText(), pressKey("Enter")], (s, c) => s.field === c.text && s.fieldSubmits === 1);
  add("field", "submit", "batch", [click("field"), typeText(), pressKey("Enter")], (s, c) => s.field === c.text && s.fieldSubmits === 1);

  // Multi-line text view. It holds two lines after a reset, caret at the end.
  add("notes", "setValue", "ax", [onNode("setValue", "notes", typed)], (s, c) => s.notes === c.text);
  add("notes", "insertText", "ax", [onNode("insertText", "notes", typed)], (s, c) => notesGained(s, c, c.text));
  add(
    "notes", "selectText", "ax",
    [onNode("selectText", "notes", () => ({ start: 0, length: 4 }))],
    (s) => s.notesSelection[0] === 0 && s.notesSelection[1] === 4,
  );
  add("notes", "type", "ref", [onNode("focus", "notes"), onNode("backgroundText", "notes", typed)], (s, c) => notesGained(s, c, c.text));
  add("notes", "type", "point", [click("notes", {}, 0.75), typeText()], (s, c) => notesGained(s, c, c.text));
  add(
    "notes", "newline", "point",
    [click("notes", {}, 0.75), typeText("a"), pressKey("Enter"), typeText("b")],
    (s, c) => notesGained(s, c, "a\nb"),
  );

  // Scrolling list. It starts mid-list, so movement either way shows.
  const scrolled: CaseDefinition["detail"] = (s, c) => `scrollY ${c.before.scrollY} to ${s.scrollY}`;
  add("list", "scroll", "ax", [onNode("scroll", "list", () => ({ direction: "down" }))], (s, c) => s.scrollY !== c.before.scrollY, scrolled);
  add("list", "selectRow", "ref", [onNode("backgroundClick", "list", undefined, "row")], (s) => s.selectedRow >= 0);
  add("list", "scroll", "point", [atPoint("scrollPoint", "list", { dx: 0, dy: 5 })], (s, c) => s.scrollY !== c.before.scrollY, scrolled);
  add("list", "selectRow", "point", [click("list")], (s) => s.selectedRow >= 0);

  // Slider from 0 to 100, at 25 after a reset.
  const sliderValue: CaseDefinition["detail"] = (s) => `slider ${s.slider}`;
  add("slider", "setValue", "ax", [onNode("setValue", "slider", () => ({ text: "80" }))], (s) => near(s.slider, 80), sliderValue);
  add("slider", "click", "ref", [onNode("backgroundClick", "slider")], (s) => near(s.slider, 50), sliderValue);
  add("slider", "click", "point", [atPoint("clickPoint", "slider", {}, 0.75)], (s) => near(s.slider, 75), sliderValue);
  add("slider", "drag", "point", [dragBetween("slider", "slider", 0.25, 0.7)], (s) => near(s.slider, 70), sliderValue);

  // Drag source and drop target. The source follows the mouse inside the window.
  add(
    "drag", "drag", "ref",
    [
      {
        needs: "nodes",
        build(context) {
          const ref = refOf(context, "dragSource");
          const targetRef = refOf(context, "dropTarget");
          if (!ref || !targetRef) return { missing: "The drag source or drop target has no node." };
          return { kind: "drag", ref, targetRef };
        },
      },
    ],
    (s) => s.drops === 1,
  );
  add("drag", "drag", "point", [dragBetween("dragSource", "dropTarget")], (s) => s.drops === 1);

  // Custom-drawn view with accessibility off. Only pixels reach it.
  add(
    "canvas", "hidden", "ax",
    [
      {
        needs: "nodes",
        build(context) {
          const rect = screenRect(context.state.window, control(context, "canvas"));
          const inside = context.observation.nodes.filter((node) => node.frame && overlap(node.frame, rect) > 0 && area(node.frame) <= area(rect));
          // Nothing to send. Passing means the tree really is blind to the canvas.
          return inside.length ? { missing: `The tree exposes ${inside.length} node(s) inside the canvas.` } : { kind: "none" };
        },
      },
    ],
    () => true,
  );
  add("canvas", "click", "point", [click("canvasGreen")], (s) => s.canvasClicks.green === 1 && s.canvasMisses === 0);
  add("canvas", "doubleClick", "point", [click("canvasBlue", { count: 2 })], (s) => s.canvasClickCount === 2 && s.canvasClicks.blue >= 1);
  add("canvas", "rightClick", "point", [click("canvasRed", { button: "right" })], (s) => s.canvasRightClicks === 1);
  add("canvas", "type", "point", [click("canvasText"), typeText()], (s, c) => s.canvasText === c.text);
  add("canvas", "typeUnicode", "point", [click("canvasText"), typeText(unicodeText)], (s) => s.canvasText === unicodeText);
  add(
    "canvas", "key", "point",
    [click("canvasText"), typeText("abc"), pressKey("Backspace"), pressKey("Enter")],
    (s) => s.canvasText === "ab" && s.canvasEnters === 1,
  );
  add("canvas", "selectAll", "point", [click("canvasText"), typeText("abc"), pressKey("Meta+a"), typeText("z")], (s) => s.canvasText === "z");
  add("canvas", "submit", "batch", [click("canvasText"), typeText(), pressKey("Enter")], (s, c) => s.canvasText === c.text && s.canvasEnters === 1);
  return cases;
}

export function caseId(
  definition: Pick<CaseDefinition, "target" | "action" | "via">,
  condition: Condition,
  policy: Policy,
) {
  return `${definition.target}.${definition.action}.${definition.via}@${condition}+${policy}`;
}

/** Every case under every chosen condition and policy. Background runs first,
 * so the fixture takes the foreground once rather than back and forth. */
export function expandMatrix(options: {
  conditions: Condition[];
  policies: Policy[];
  only?: string;
  definitions?: CaseDefinition[];
}): MatrixCase[] {
  const matrix: MatrixCase[] = [];
  for (const condition of options.conditions)
    for (const policy of options.policies)
      for (const definition of options.definitions ?? caseDefinitions()) {
        const id = caseId(definition, condition, policy);
        if (!options.only || id.includes(options.only))
          matrix.push({ id, definition, condition, policy });
      }
  return matrix;
}

/** The fixture log as events. A line still being written, or not JSON, is left out. */
export function parseLog(text: string): FixtureEvent[] {
  const events: FixtureEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as FixtureEvent;
      if (
        typeof event.seq === "number" &&
        typeof event.control === "string" &&
        typeof event.event === "string" &&
        event.state &&
        typeof event.state === "object"
      )
        events.push(event);
    } catch {
      // A partial last line. The next read picks it up whole.
    }
  }
  return events;
}
export function latestState(events: FixtureEvent[]): FixtureState | undefined {
  return events.at(-1)?.state;
}
/** Events after the most recent reset, which is what one attempt caused. */
export function sinceReset(events: FixtureEvent[]): FixtureEvent[] {
  for (let index = events.length - 1; index >= 0; index--)
    if (events[index].control === "fixture" && events[index].event === "reset")
      return events.slice(index + 1);
  return events;
}

/** Nearest-rank percentile: the smallest value with at least p% of values at or below it. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}
export function median(values: number[]): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Which helper answers mean "this build cannot do that", rather than "not now". */
export function isUnsupported(error: DriverError): boolean {
  return (
    error.code === "UnsupportedAction" ||
    error.code === "InvalidRequest" ||
    /unknown method/i.test(error.message)
  );
}

function count(into: Record<string, number>, key: string) {
  into[key] = (into[key] ?? 0) + 1;
}
/** One row per case. Timings cover the attempts that were really made. */
export function summarize(matrix: MatrixCase[], attempts: Attempt[]): Summary[] {
  return matrix.map(({ id, definition, condition, policy }) => {
    const mine = attempts.filter((attempt) => attempt.id === id);
    const made = mine.filter((attempt) => attempt.status === "pass" || attempt.status === "fail");
    const summary: Summary = {
      id,
      target: definition.target,
      action: definition.action,
      via: definition.via,
      condition,
      policy,
      passes: mine.filter((attempt) => attempt.status === "pass").length,
      attempts: made.length,
      unsupported: mine.filter((attempt) => attempt.status === "unsupported").length,
      skipped: mine.filter((attempt) => attempt.status === "skipped").length,
      routes: {},
      codes: {},
    };
    for (const attempt of mine) {
      if (attempt.routes.length) count(summary.routes, attempt.routes.join("+"));
      if (attempt.errorCode) count(summary.codes, attempt.errorCode);
    }
    const acted = made.filter((attempt) => attempt.actMs > 0 || attempt.observeMs > 0);
    if (acted.length) {
      const observe = acted.map((attempt) => attempt.observeMs);
      const act = acted.map((attempt) => attempt.actMs);
      summary.observeMs = { median: median(observe), p95: percentile(observe, 95) };
      summary.actMs = { median: median(act), p95: percentile(act, 95) };
    }
    summary.note = (mine.find((attempt) => attempt.status !== "pass" && attempt.note) ?? mine.find((attempt) => attempt.note))?.note;
    return summary;
  });
}

function cell(text: string) {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
function counts(record: Record<string, number>) {
  return Object.entries(record)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, value]) => `${key} ×${value}`)
    .join(", ");
}
function timing(value?: Timing) {
  return value ? `${Math.round(value.median)} / ${Math.round(value.p95)}` : "";
}
/** The pass column: n/k, or why there is no k. */
export function passCell(summary: Summary): string {
  if (summary.attempts) return `${summary.passes}/${summary.attempts}`;
  if (summary.unsupported) return "unsupported";
  if (summary.skipped) return "skipped";
  return "not run";
}
export function renderTable(summaries: Summary[]): string {
  const lines = [
    "| Target | Action | Via | Condition | Policy | Pass | Route reported | Observe ms (median / p95) | Act ms (median / p95) | Refusals | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const summary of summaries)
    lines.push(
      `| ${[
        summary.target,
        summary.action,
        summary.via,
        summary.condition,
        summary.policy,
        passCell(summary),
        counts(summary.routes),
        timing(summary.observeMs),
        timing(summary.actMs),
        counts(summary.codes),
        summary.note ?? "",
      ]
        .map(cell)
        .join(" | ")} |`,
    );
  return lines.join("\n") + "\n";
}
/** Passes over attempts for each way of acting, under each condition and policy. */
export function renderTotals(summaries: Summary[]): string {
  const groups = new Map<string, { passes: number; attempts: number; unsupported: number; cases: number }>();
  for (const summary of summaries) {
    const key = `${summary.via} | ${summary.condition} | ${summary.policy}`;
    const group = groups.get(key) ?? { passes: 0, attempts: 0, unsupported: 0, cases: 0 };
    group.passes += summary.passes;
    group.attempts += summary.attempts;
    group.cases += 1;
    if (!summary.attempts && summary.unsupported) group.unsupported += 1;
    groups.set(key, group);
  }
  const lines = [
    "| Via | Condition | Policy | Cases | Unsupported cases | Passed attempts |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const [key, group] of groups)
    lines.push(`| ${key} | ${group.cases} | ${group.unsupported} | ${group.passes}/${group.attempts} |`);
  return lines.join("\n") + "\n";
}

export interface Options {
  repeat: number;
  out?: string;
  policies: Policy[];
  conditions: Condition[];
  only?: string;
  driver?: string;
  socket?: string;
  maxEdge?: number;
  settleMs: number;
  fixtureMode: "auto" | "regular" | "overlay";
  startDelaySeconds: number;
  dryRun: boolean;
  list: boolean;
}
export class UsageError extends Error {}
export function parseArgs(argv: string[]): Options {
  const options: Options = {
    repeat: 5,
    policies: ["background"],
    conditions: ["background", "frontmost"],
    settleMs: 1500,
    fixtureMode: "auto",
    startDelaySeconds: 0,
    dryRun: false,
    list: false,
  };
  const number = (name: string, raw: string | undefined, minimum: number) => {
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < minimum)
      throw new UsageError(`${name} needs a whole number of at least ${minimum}.`);
    return value;
  };
  const choice = <T extends string>(name: string, raw: string | undefined, allowed: T[]): T[] => {
    if (raw === "both") return allowed;
    if (!allowed.includes(raw as T))
      throw new UsageError(`${name} must be ${allowed.join(", ")} or both.`);
    return [raw as T];
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new UsageError(`${flag} needs a value.`);
      return next;
    };
    switch (flag) {
      case "--repeat": options.repeat = number(flag, value(), 1); break;
      case "--out": options.out = value(); break;
      case "--policy": options.policies = choice<Policy>(flag, value(), ["background", "takeover"]); break;
      case "--condition": options.conditions = choice<Condition>(flag, value(), ["background", "frontmost"]); break;
      case "--only": options.only = value(); break;
      case "--driver": options.driver = value(); break;
      case "--socket": options.socket = value(); break;
      case "--max-edge": options.maxEdge = number(flag, value(), 64); break;
      case "--settle": options.settleMs = number(flag, value(), 0); break;
      case "--start-delay": options.startDelaySeconds = number(flag, value(), 0); break;
      case "--fixture-mode": {
        const mode = value();
        if (mode !== "auto" && mode !== "regular" && mode !== "overlay")
          throw new UsageError("--fixture-mode must be auto, regular or overlay.");
        options.fixtureMode = mode;
        break;
      }
      case "--dry-run": options.dryRun = true; break;
      case "--list": options.list = true; break;
      case "--app":
        value();
        throw new UsageError("--app is reserved for real-app smoke cases and is not implemented yet. Only the fixture is driven.");
      default:
        throw new UsageError(`Unknown option ${flag}.`);
    }
  }
  if (options.driver && options.socket)
    throw new UsageError("Give --driver or --socket, not both.");
  return options;
}

// ---------------------------------------------------------------------------
// Driver connection
// ---------------------------------------------------------------------------

/** One line out, one line back, matched by id. Works over the helper socket
 * and over a desktop-driver's stdin and stdout alike. */
export class DriverClient {
  private pending = new Map<string, { resolve(reply: Reply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; started: number }>();
  private buffer = "";
  private next = 0;
  private lost: Error | undefined;
  constructor(
    private send: (line: string) => void,
    readonly close: () => void,
    readonly transport: string,
  ) {}
  feed(chunk: string) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let reply: { id?: string; ok?: boolean; data?: unknown; error?: DriverError };
      try {
        reply = JSON.parse(line);
      } catch {
        this.fail(Error("The driver sent a line that is not JSON."));
        return;
      }
      const task = reply.id === undefined ? undefined : this.pending.get(reply.id);
      // A reply to a request that already timed out.
      if (!task || reply.id === undefined) continue;
      this.pending.delete(reply.id);
      clearTimeout(task.timer);
      const ms = performance.now() - task.started;
      if (reply.ok) task.resolve({ ok: true, data: reply.data, ms });
      else
        task.resolve({
          ok: false,
          ms,
          error: reply.error ?? { code: "DriverError", message: "The driver failed without saying why." },
        });
    }
  }
  fail(error: Error) {
    this.lost ??= error;
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(this.lost);
    }
    this.pending.clear();
  }
  /** Resolves with the helper's answer, refusals included. Rejects only when the connection is gone. */
  request(method: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<Reply> {
    if (this.lost) return Promise.reject(this.lost);
    const id = `c${++this.next}`;
    return new Promise<Reply>((resolve, reject) => {
      const started = performance.now();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          ok: false,
          ms: performance.now() - started,
          error: { code: "Timeout", message: `No reply to ${method} within ${timeoutMs} ms.`, delivery: "unknown" },
        });
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, started });
      this.send(JSON.stringify({ ...args, id, method }) + "\n");
    });
  }
}

export function defaultSocket() {
  return `/tmp/opcode-cu-${userInfo().uid}/driver.sock`;
}
async function connectSocket(path: string): Promise<DriverClient> {
  const socket = createConnection(path);
  socket.setEncoding("utf8");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", (error) =>
      reject(
        Error(
          `Cannot connect to the helper at ${path}: ${error.message}. Start it with: /usr/bin/open -g -a "$HOME/Library/Application Support/Opcode/CU Driver.app"`,
        ),
      ),
    );
  });
  const client = new DriverClient((line) => socket.write(line), () => socket.destroy(), `socket ${path}`);
  socket.on("data", (chunk: string) => client.feed(chunk));
  socket.on("error", (error) => client.fail(Error(`The helper connection failed: ${error.message}`)));
  socket.on("close", () => client.fail(Error("The helper closed the connection.")));
  return client;
}
function spawnDriver(path: string): DriverClient {
  const child = spawn(resolve(path), [], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdout.setEncoding("utf8");
  const client = new DriverClient((line) => child.stdin.write(line), () => child.kill(), `driver ${resolve(path)}`);
  child.stdout.on("data", (chunk: string) => client.feed(chunk));
  child.on("error", (error) => client.fail(Error(`Cannot run the driver at ${path}: ${error.message}`)));
  child.on("exit", (code, signal) => client.fail(Error(`The driver exited (${signal ?? code}).`)));
  child.stdin.on("error", () => {});
  return client;
}

// ---------------------------------------------------------------------------
// Fixture process
// ---------------------------------------------------------------------------

const source = fileURLToPath(new URL("../tests/fixtures/mac-conformance/Fixture.swift", import.meta.url));

function buildFixture(directory: string): string {
  const binary = join(directory, "cu-conformance-fixture");
  const compile = spawnSync(
    "xcrun",
    ["swiftc", "-swift-version", "5", "-parse-as-library", "-framework", "AppKit", source, "-o", binary],
    { encoding: "utf8", timeout: 300_000 },
  );
  if (compile.status !== 0)
    throw Error(`Could not build the fixture: ${compile.stderr || compile.error?.message}`);
  return binary;
}

/** The running fixture: its commands, and its log read as it grows. */
class FixtureProcess {
  events: FixtureEvent[] = [];
  private offset = 0;
  private partial = "";
  private exited = false;
  private constructor(
    private child: ChildProcess,
    readonly manifest: Manifest,
    private logPath: string,
  ) {
    child.on("exit", () => {
      this.exited = true;
    });
  }
  static async launch(binary: string, logPath: string, overlay: boolean): Promise<FixtureProcess> {
    const child = spawn(binary, ["--log", logPath, "--background", "--stdin", ...(overlay ? ["--overlay"] : [])], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(-4000)));
    child.stdin?.on("error", () => {});
    let failure: string | undefined;
    child.on("error", (error) => (failure = error.message));
    child.on("exit", (code, signal) => (failure ??= `exited (${signal ?? code})`));
    for (let waited = 0; waited < 10_000 && !output.includes("\n") && !failure; waited += 50) await delay(50);
    if (!output.includes("\n")) {
      child.kill("SIGKILL");
      throw Error(`The fixture did not come up: ${failure ?? "no window after 10 s"}. ${errors}`);
    }
    const manifest = JSON.parse(output.slice(0, output.indexOf("\n"))) as Manifest;
    const fixture = new FixtureProcess(child, manifest, logPath);
    await fixture.read();
    return fixture;
  }
  get alive() {
    return !this.exited;
  }
  command(name: "reset" | "activate" | "background" | "quit") {
    this.child.stdin?.write(name + "\n");
  }
  /** Reads what the fixture appended since the last call. */
  async read(): Promise<FixtureEvent[]> {
    const file = await open(this.logPath, "r");
    try {
      const { size } = await file.stat();
      if (size > this.offset) {
        const buffer = Buffer.alloc(size - this.offset);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
        this.offset += bytesRead;
        // Bytes, not text: a line can end in the middle of a character.
        const text = this.partial + buffer.subarray(0, bytesRead).toString("latin1");
        const end = text.lastIndexOf("\n") + 1;
        this.partial = text.slice(end);
        this.events.push(...parseLog(Buffer.from(text.slice(0, end), "latin1").toString("utf8")));
      }
    } finally {
      await file.close();
    }
    return this.events;
  }
  get state(): FixtureState {
    const state = latestState(this.events);
    if (!state) throw Error("The fixture log is empty.");
    return state;
  }
  /** Waits until the fixture's state satisfies `wanted`. False when time runs out. */
  async until(wanted: (state: FixtureState, events: FixtureEvent[]) => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      await this.read();
      if (this.events.length && wanted(this.state, this.events)) return true;
      if (performance.now() >= deadline || this.exited) return false;
      await delay(20);
    }
  }
  async reset(): Promise<boolean> {
    await this.read();
    const seen = this.events.at(-1)?.seq ?? 0;
    this.command("reset");
    return this.until((_, events) => {
      const last = events.at(-1);
      return !!last && last.seq > seen && events.some((event) => event.seq > seen && event.event === "reset");
    }, 3000);
  }
  async stop() {
    if (this.exited) return;
    this.command("quit");
    for (let waited = 0; waited < 1500 && !this.exited; waited += 50) await delay(50);
    if (!this.exited) this.child.kill("SIGKILL");
  }
}

// ---------------------------------------------------------------------------
// Running the matrix
// ---------------------------------------------------------------------------

interface Session {
  client: DriverClient;
  fixture: FixtureProcess;
  options: Options;
  /** Undefined until the helper has been asked once. */
  hasObserve?: boolean;
  relaunch(): Promise<void>;
}

/** Another connection holding the driver is a wait, not an answer. */
async function call(session: Session, method: string, args: Record<string, unknown>): Promise<Reply> {
  let total = 0;
  for (let attempt = 0; ; attempt++) {
    const reply = await session.client.request(method, args);
    total += reply.ms;
    if (reply.ok || reply.error.code !== "DriverBusy" || attempt >= 40) return { ...reply, ms: total };
    await delay(50);
  }
}

/** `observe` where the helper has it, otherwise the older `snapshot`, which has no pixels. */
async function observe(session: Session, image: boolean): Promise<Reply> {
  const { manifest } = session.fixture;
  const target = { pid: manifest.pid, windowId: manifest.windowNumber };
  if (session.hasObserve !== false) {
    const reply = await call(session, "observe", {
      ...target,
      image,
      ...(session.options.maxEdge ? { maxEdge: session.options.maxEdge } : {}),
    });
    if (reply.ok || !isUnsupported(reply.error)) {
      session.hasObserve = true;
      return reply;
    }
    if (session.hasObserve) return reply;
    session.hasObserve = false;
  }
  if (image)
    return {
      ok: false,
      ms: 0,
      error: { code: "UnsupportedAction", message: "This helper has no observe method, so there is no image to take pixel coordinates from.", delivery: "notDispatched" },
    };
  return call(session, "snapshot", target);
}

async function inCondition(session: Session, condition: Condition): Promise<boolean> {
  const wanted = condition === "frontmost";
  await session.fixture.read();
  if (session.fixture.state.active === wanted) return true;
  session.fixture.command(wanted ? "activate" : "background");
  return session.fixture.until((state) => state.active === wanted, 3000);
}

function reported(data: unknown, key: "route" | "delivery"): string | undefined {
  const value = (data as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : undefined;
}

async function runAttempt(session: Session, item: MatrixCase, number: number): Promise<Attempt> {
  const { definition, condition, policy } = item;
  const attempt: Attempt = { id: item.id, attempt: number, status: "fail", routes: [], deliveries: [], observeMs: 0, actMs: 0 };
  const refuse = (phase: Attempt["errorPhase"], error: DriverError) => {
    attempt.errorPhase = phase;
    attempt.errorCode = error.code;
    attempt.errorMessage = error.message;
    attempt.note = `${error.code}: ${error.message}`;
    if (error.delivery) attempt.deliveries.push(error.delivery);
  };

  if (!session.fixture.alive || !(await session.fixture.reset())) await session.relaunch();
  const { fixture } = session;
  if (!(await inCondition(session, condition))) {
    attempt.status = "skipped";
    attempt.errorPhase = "condition";
    attempt.note = `The fixture could not be made ${condition}.`;
    return attempt;
  }
  // Becoming frontmost moves the focus, so reset once more in place.
  if (!(await fixture.reset())) throw Error("The fixture stopped answering reset.");
  const before = fixture.state;
  const text = `Hello cu ${number}-${Math.random().toString(36).slice(2, 6)}`;
  const check: CheckContext = { before, manifest: fixture.manifest, text };
  let unsupported = false;
  let dispatched = false;

  const prepare = async (needs: Step["needs"]): Promise<Observation | undefined> => {
    const reply = await observe(session, needs === "image");
    attempt.observeMs += reply.ms;
    if (reply.ok) return reply.data as Observation;
    unsupported = isUnsupported(reply.error);
    refuse("observe", reply.error);
    return undefined;
  };
  const build = async (step: Step, observation: Observation): Promise<Action | undefined> => {
    await fixture.read();
    const action = step.build({ observation, manifest: fixture.manifest, state: fixture.state, text });
    if ("missing" in action) {
      attempt.errorPhase = "address";
      attempt.errorCode = "NotAddressable";
      attempt.note = (action as Missing).missing;
      return undefined;
    }
    return action as Action;
  };

  if (definition.via === "batch") {
    const observation = await prepare("image");
    const steps: Action[] = [];
    for (const step of observation ? definition.steps : []) {
      const action = await build(step, observation!);
      if (!action) break;
      steps.push(action);
    }
    if (observation && steps.length === definition.steps.length) {
      const reply = await call(session, "batch", { snapshotId: observation.id, policy, steps });
      attempt.actMs += reply.ms;
      if (reply.ok) {
        dispatched = true;
        const data = reply.data as { completed?: number; steps?: { route?: string; delivery?: string }[] };
        for (const step of data.steps ?? []) {
          if (step.route) attempt.routes.push(step.route);
          if (step.delivery) attempt.deliveries.push(step.delivery);
        }
        if (typeof data.completed === "number" && data.completed < steps.length)
          attempt.note = `The batch completed ${data.completed} of ${steps.length} steps.`;
      } else {
        unsupported = isUnsupported(reply.error);
        refuse("act", reply.error);
      }
    }
  } else {
    for (const step of definition.steps) {
      const observation = await prepare(step.needs);
      if (!observation) break;
      const action = await build(step, observation);
      if (!action) break;
      // The canvas blindness case only reads.
      if (action.kind === "none") continue;
      const reply = await call(session, "execute", { snapshotId: observation.id, policy, action });
      attempt.actMs += reply.ms;
      if (!reply.ok) {
        // Refused before anything was sent, on the very first step, by a build that lacks the action.
        unsupported = isUnsupported(reply.error) && !dispatched;
        refuse("act", reply.error);
        break;
      }
      dispatched = true;
      attempt.routes.push(reported(reply.data, "route") ?? "unreported");
      const delivery = reported(reply.data, "delivery");
      if (delivery) attempt.deliveries.push(delivery);
    }
  }

  if (unsupported) {
    attempt.status = "unsupported";
    return attempt;
  }
  // Nothing was read or addressed, so nothing can have landed.
  if (!dispatched && (attempt.errorPhase === "observe" || attempt.errorPhase === "address")) return attempt;
  // Ground truth, whatever the helper said. A refused action waits no longer than a look.
  const landed = await fixture.until(
    (state) => definition.check(state, check),
    attempt.errorCode && !dispatched ? 100 : session.options.settleMs,
  );
  attempt.status = landed ? "pass" : "fail";
  const detail = definition.detail?.(fixture.state, check);
  if (detail) attempt.note = attempt.note ? `${attempt.note} (${detail})` : detail;
  if (!fixture.state.onActiveSpace) attempt.note = `Window on another Space. ${attempt.note ?? ""}`.trim();
  if (!landed && !attempt.note) {
    const seen = sinceReset(fixture.events).filter((event) => event.event !== "change" || event.control !== "fixture");
    attempt.note = seen.length
      ? `No error, wrong effect: ${seen.slice(0, 4).map((event) => `${event.control} ${event.event}`).join(", ")}.`
      : "No error, and the fixture saw nothing.";
  }
  return attempt;
}

async function dryRun(session: Session) {
  const { fixture } = session;
  await fixture.read();
  const report: Record<string, unknown> = {
    transport: session.client.transport,
    fixture: { pid: fixture.manifest.pid, windowNumber: fixture.manifest.windowNumber, overlay: fixture.manifest.overlay, active: fixture.state.active, onActiveSpace: fixture.state.onActiveSpace },
  };
  const apps = await call(session, "apps", { brief: true });
  report.fixtureListed = apps.ok && (apps.data as { pid: number }[]).some((app) => app.pid === fixture.manifest.pid);
  const windows = await call(session, "windows", { pid: fixture.manifest.pid });
  report.windows = windows.ok ? windows.data : windows.error;
  const seen = await observe(session, true);
  const fallback = seen.ok ? seen : await observe(session, false);
  report.observeMethod = session.hasObserve ? "observe" : "snapshot";
  if (!seen.ok && session.hasObserve) report.observeError = seen.error;
  if (fallback.ok) {
    const observation = fallback.data as Observation;
    await fixture.read();
    const found: Record<string, string> = {};
    for (const [name, role] of [["button", "button"], ["checkbox", "checkbox"], ["popup", "popup"], ["field", "field"], ["notes", "notes"], ["list", "list"], ["list", "row"], ["slider", "slider"], ["dragSource", "dragSource"], ["dropTarget", "dropTarget"]]) {
      const node = findNode(observation.nodes, screenRect(fixture.state.window, fixture.manifest.controls[name]), roles[role]);
      found[role] = node ? `${node.role} "${node.name}" [${(node.actions ?? []).join(", ")}]` : "not found";
    }
    const canvas = screenRect(fixture.state.window, fixture.manifest.controls.canvas);
    report.observation = {
      ms: Math.round(fallback.ms),
      scanMs: observation.scan?.milliseconds,
      nodes: observation.nodes.length,
      windowId: observation.windowId,
      windowOnScreen: observation.windowOnScreen,
      frame: observation.frame,
      imageScale: observation.imageScale,
      image: observation.image ? { mimeType: observation.image.mimeType, width: observation.image.width, height: observation.image.height, bytes: Math.floor(((observation.image.data?.length ?? 0) * 3) / 4) } : undefined,
      controls: found,
      nodesInsideCanvas: observation.nodes.filter((node) => node.frame && overlap(node.frame, canvas) > 0 && area(node.frame) <= area(canvas)).length,
    };
  } else report.observation = fallback.error;
  console.log(JSON.stringify(report, null, 2));
  console.log("Dry run: nothing was sent to the fixture.");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const matrix = expandMatrix({ conditions: options.conditions, policies: options.policies, only: options.only });
  if (options.list) {
    for (const item of matrix) console.log(item.id);
    return;
  }
  if (!matrix.length) throw new UsageError(`No case matches --only ${options.only}.`);
  if (process.platform !== "darwin") throw Error("The conformance suite needs macOS.");

  const client = options.driver ? spawnDriver(options.driver) : await connectSocket(options.socket ?? defaultSocket());
  const directory = await mkdtemp(join(tmpdir(), "cu-conformance-"));
  let fixture: FixtureProcess | undefined;
  const cleanUp = async () => {
    await fixture?.stop();
    client.close();
    await rm(directory, { recursive: true, force: true });
  };
  process.once("SIGINT", () => void cleanUp().finally(() => process.exit(130)));
  try {
    const statusReply = await client.request("status");
    if (!statusReply.ok) throw Error(`The helper did not answer status: ${statusReply.error.message}`);
    const status = statusReply.data as Record<string, unknown>;
    console.error(`Helper: ${client.transport}, protocol ${status.protocol ?? 1}, accessibility ${status.accessibility}, screen recording ${status.screenRecording}.`);
    console.error("Building the fixture...");
    const binary = buildFixture(directory);
    let launches = 0;
    let overlay = options.fixtureMode === "overlay";
    const launch = async () => {
      await fixture?.stop();
      fixture = await FixtureProcess.launch(binary, join(directory, `fixture-${++launches}.jsonl`), overlay);
      // A full-screen app owns this Space, so an ordinary window opened elsewhere.
      if (!overlay && options.fixtureMode === "auto" && !(await fixture.until((state) => state.onActiveSpace, 1000))) {
        console.error("The fixture window opened on another Space (a full-screen app is in front). Relaunching it as an overlay.");
        overlay = true;
        await fixture.stop();
        fixture = await FixtureProcess.launch(binary, join(directory, `fixture-${++launches}.jsonl`), overlay);
      }
      return fixture;
    };
    const session: Session = {
      client,
      options,
      fixture: await launch(),
      async relaunch() {
        if (launches > 20) throw Error("The fixture had to be relaunched more than 20 times.");
        console.error("The fixture stopped answering. Relaunching it.");
        session.fixture = await launch();
      },
    };

    if (options.startDelaySeconds) {
      console.error(`The fixture window is up. Starting in ${options.startDelaySeconds} s.`);
      await delay(options.startDelaySeconds * 1000);
    }
    if (options.dryRun) {
      console.log(JSON.stringify({ status }, null, 2));
      await dryRun(session);
      return;
    }
    if (status.accessibility !== true)
      throw Error("The helper has no Accessibility permission, so nothing can be observed or sent. Grant it in System Settings > Privacy & Security > Accessibility, then run again.");

    const startedAt = new Date();
    const attempts: Attempt[] = [];
    for (const item of matrix) {
      for (let number = 1; number <= options.repeat; number++) {
        const attempt = await runAttempt(session, item, number);
        attempts.push(attempt);
        // A build that lacks the action will lack it next time too.
        if (attempt.status === "unsupported") break;
      }
      const row = summarize([item], attempts)[0];
      console.error(`${passCell(row).padEnd(11)} ${item.id}${row.note && row.passes < row.attempts ? `  (${row.note})` : ""}`);
    }

    const summaries = summarize(matrix, attempts);
    const out = resolve(options.out ?? join(tmpdir(), `cu-mac-conformance-${startedAt.toISOString().replaceAll(":", "-")}`));
    await mkdir(out, { recursive: true });
    const markdown = [
      "# Mac conformance results",
      "",
      `Run ${startedAt.toISOString()} on macOS (Darwin ${release()}, ${arch()}) through ${client.transport}, protocol ${status.protocol ?? 1}. Each case was tried ${options.repeat} time(s).`,
      "",
      renderTotals(summaries),
      renderTable(summaries),
    ].join("\n");
    await writeFile(
      join(out, "results.json"),
      JSON.stringify(
        {
          startedAt: startedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          host: { darwin: release(), arch: arch() },
          helper: { transport: client.transport, status },
          options,
          fixture: session.fixture.manifest,
          summary: summaries,
          attempts,
        },
        null,
        2,
      ) + "\n",
    );
    await writeFile(join(out, "results.md"), markdown);
    console.log(markdown);
    console.error(`Wrote ${join(out, "results.json")} and ${join(out, "results.md")}.`);
  } finally {
    await cleanUp();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof UsageError ? `Usage: ${error.message}` : `Harness error: ${error instanceof Error ? error.message : error}`);
      process.exit(error instanceof UsageError ? 64 : 1);
    },
  );
}

/** Where this script lives, for documentation and tests that shell out to it. */
export const scriptDirectory = dirname(fileURLToPath(import.meta.url));
