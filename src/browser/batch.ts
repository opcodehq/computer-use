import type { ElementHandle, Frame, Locator, Page } from "playwright-core";

/** Known, dependent browser steps run inside one call, each waiting locally. */
export const batchLimits = { actions: 32, timeoutMs: 30_000, defaultTimeoutMs: 15_000 };
const readyMs = 5_000;
const pollMs = 50;
const settleMs = 1_000;
const textLimit = 16_000;
const readLimit = 500;

const kinds = ["navigate", "click", "fill", "select", "check", "key", "wait", "read"] as const;
const targetKeys = ["ref", "label", "role", "name", "testId", "text"] as const;
/** Anything else matches nothing, which a hidden wait would take for success. */
const roles = new Set((
  "alert alertdialog application article banner blockquote button caption cell checkbox code " +
  "columnheader combobox complementary contentinfo definition deletion dialog directory document " +
  "emphasis feed figure form generic grid gridcell group heading img insertion link list listbox " +
  "listitem log main marquee math meter menu menubar menuitem menuitemcheckbox menuitemradio navigation " +
  "none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader " +
  "scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch " +
  "tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem"
).split(" "));
type Kind = (typeof kinds)[number];
export type BatchTarget = Partial<Record<(typeof targetKeys)[number], string>>;
export type BatchAction = {
  action: Kind;
  target?: BatchTarget;
  text?: string;
  value?: string;
  checked?: boolean;
  key?: string;
  url?: string;
  state?: "visible" | "hidden";
};
export type Batch = { actions: BatchAction[]; timeoutMs: number };

const string = { type: "string" };
export const batchSchema = {
  actions: {
    type: "array", minItems: 1, maxItems: batchLimits.actions,
    description: "batch only: steps run in order. fill {target,text}; select {target,value}; check {target,checked}; click {target}; key {target,key}; navigate {url}; wait {target, optional state, text it contains, exact value, or checked} or wait {url} for an arriving page; read {target}.",
    items: {
      type: "object",
      properties: {
        action: { enum: kinds },
        target: {
          type: "object",
          description: "One of: label; role with exact accessible name; testId; ref from the batch's snapshotId; or, for wait/read only, exact text or a role alone. Must match exactly one element.",
          properties: Object.fromEntries(targetKeys.map((key) => [key, string])),
          additionalProperties: false,
        },
        text: { type: "string", maxLength: textLimit }, value: string, checked: { type: "boolean" },
        key: string, url: string, state: { enum: ["visible", "hidden"] },
      },
      required: ["action"], additionalProperties: false,
    },
  },
  timeoutMs: { type: "integer", minimum: 100, maximum: batchLimits.timeoutMs, description: "batch only: time for all steps, 15000 by default." },
};

const fields: Record<Kind, { required: string[]; optional?: string[] }> = {
  navigate: { required: ["url"] },
  click: { required: ["target"] },
  fill: { required: ["target", "text"] },
  select: { required: ["target", "value"] },
  check: { required: ["target", "checked"] },
  key: { required: ["target", "key"] },
  wait: { required: [], optional: ["target", "url", "state", "text", "value", "checked"] },
  read: { required: ["target"] },
};
const passive = (action: BatchAction) => action.action === "wait" || action.action === "read";

/** Reject a malformed batch whole, before anything is sent. */
export function parseBatch(input: Record<string, unknown>): Batch {
  const { actions, timeoutMs = batchLimits.defaultTimeoutMs } = input;
  if (!Array.isArray(actions) || !actions.length || actions.length > batchLimits.actions)
    throw new Error(`Supply 1–${batchLimits.actions} actions.`);
  if (!Number.isInteger(timeoutMs) || Number(timeoutMs) < 100 || Number(timeoutMs) > batchLimits.timeoutMs)
    throw new Error(`timeoutMs must be 100–${batchLimits.timeoutMs}.`);
  const parsed = actions.map((raw: unknown, index) => {
    const fail = (message: string): never => {
      throw new Error(`Action ${index + 1}: ${message} Nothing was sent.`);
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("must be an object.");
    const step = raw as BatchAction;
    if (!kinds.includes(step.action)) return fail(`action must be one of ${kinds.join(", ")}.`);
    const { required, optional = [] } = fields[step.action];
    for (const key of Object.keys(step))
      if (key !== "action" && !required.includes(key) && !optional.includes(key)) fail(`${step.action} does not take ${key}.`);
    for (const key of required) if (step[key as keyof BatchAction] === undefined) fail(`${step.action} needs ${key}.`);
    for (const key of ["text", "value", "key", "url"] as const) {
      const value: unknown = step[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > (key === "key" ? 100 : textLimit)) fail(`${key} must be text within its limit.`);
      if (!value && (key === "key" || key === "url" || (key === "text" && step.action === "wait"))) fail(`${key} is empty.`);
    }
    if (step.checked !== undefined && typeof step.checked !== "boolean") fail("checked must be true or false.");
    if (step.state !== undefined && !["visible", "hidden"].includes(step.state)) fail("state must be visible or hidden.");
    if (step.action === "wait") {
      if ((step.target === undefined) === (step.url === undefined)) fail("wait needs either target or url.");
      const conditions = [step.text, step.value, step.checked].some((value) => value !== undefined);
      if (step.url !== undefined && (conditions || step.state !== undefined)) fail("a url wait takes no other condition.");
      if (step.state === "hidden" && conditions) fail("a hidden element has nothing else to match.");
    }
    if (step.action === "navigate") {
      const destination = URL.canParse(step.url!) ? new URL(step.url!) : undefined;
      if (!destination || !["http:", "https:"].includes(destination.protocol)) fail("Only HTTP(S) navigation is supported.");
    }
    if (step.target !== undefined) {
      const target = step.target;
      if (!target || typeof target !== "object" || Array.isArray(target)) return fail("target must be an object.");
      for (const [key, value] of Object.entries(target)) {
        if (!(targetKeys as readonly string[]).includes(key)) fail(`unknown target field ${key}.`);
        if (typeof value !== "string" || !value.trim() || value.length > 2000) fail(`target ${key} must be 1–2000 characters.`);
      }
      const ways = (["ref", "label", "role", "testId", "text"] as const).filter((key) => target[key] !== undefined);
      if (ways.length !== 1) fail("target needs exactly one of ref, label, role, testId or text.");
      if (target.role && !roles.has(target.role)) fail(`unknown role "${target.role.slice(0, 80)}".`);
      if (target.name !== undefined && !target.role) fail("target name needs role.");
      if (target.role && !target.name && !passive(step)) fail("target role needs name.");
      if (target.text && !passive(step)) fail("target text is only for wait and read.");
    }
    return step;
  });
  return { actions: parsed, timeoutMs: Number(timeoutMs) };
}

/** A batch that ended early. The message alone must say what was and was not done. */
export class BrowserBatchError extends Error {
  constructor(message: string, readonly code: string, readonly delivery: "notDispatched" | "unknown", readonly batch: unknown) {
    super(message);
  }
}

export type BatchScope = {
  page: Page;
  frame: Frame;
  pageId: string;
  attachedMac: boolean;
  signal?: AbortSignal;
  /** The exact element behind an observed ref. Asks the page, which may not answer. */
  resolve(ref: string): Promise<{ element: ElementHandle; frame: Frame; url: string }>;
  /** Resolves when any page opens a dialog. */
  dialog: Promise<void>;
  dialogs(): unknown[];
  /** Runs immediately before every mutation. */
  beforeInput(action: string): Promise<void>;
  /** Input blocked by a dialog; it ends once the dialog is answered. */
  blocked(execution: Promise<unknown>): void;
  close(): Promise<void>;
};
type Probe = {
  connected: boolean; visible: boolean; enabled: boolean; editable: boolean; secure: boolean;
  checked?: boolean; textMatches: boolean; valueMatches: boolean; text: string; truncated: boolean;
};
type Want = { text?: string; value?: string; limit: number };

/** Runs in the page. Matches there and returns at most `limit` characters, so page
 *  text stays put; never returns or compares the contents of a secure field. */
function probe(el: Element, want: Want): Probe {
  const input = el instanceof HTMLInputElement, area = el instanceof HTMLTextAreaElement, select = el instanceof HTMLSelectElement;
  const secure = input && (el.type === "password" || /password|one-time-code/.test(el.autocomplete));
  const field = input || area || select;
  const aria = el.getAttribute("aria-checked");
  const rect = el.getBoundingClientRect();
  const typed = input && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(el.type);
  const text = !want.limit && want.text === undefined ? ""
    : secure ? "[secure]"
    : select ? Array.from(el.selectedOptions, (option) => option.label).join(", ")
    : input || area ? el.value
    : (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).replace(/\s+/g, " ").trim();
  return {
    connected: el.isConnected,
    visible: rect.width > 0 && rect.height > 0 && el.checkVisibility({ visibilityProperty: true }),
    enabled: !el.matches(":disabled") && el.getAttribute("aria-disabled") !== "true",
    editable: typed || area ? !(el as HTMLInputElement).readOnly : el instanceof HTMLElement && el.isContentEditable,
    secure,
    checked: input && ["checkbox", "radio"].includes(el.type) ? el.checked : aria === null ? undefined : aria === "true",
    textMatches: want.text === undefined || (!secure && text.includes(want.text)),
    valueMatches: want.value === undefined || (field && !secure && el.value === want.value),
    text: text.slice(0, want.limit),
    truncated: text.length > want.limit,
  };
}
const stateOnly: Want = { limit: 0 };

/** Runs in the page. Whether keys sent to this document would reach this element. */
function focus(el: Element): "held" | "elsewhere" | "secure" {
  let active = el.ownerDocument.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active instanceof HTMLInputElement && (active.type === "password" || /password|one-time-code/.test(active.autocomplete))) return "secure";
  if (active === el) return "held";
  // Part of a rich text editor, whose outermost element takes the focus.
  return active instanceof HTMLElement && active.isContentEditable && el instanceof HTMLElement && el.isContentEditable && active.contains(el) ? "held" : "elsewhere";
}

const halted = Symbol("halted");
const lookupFailed = Symbol("lookupFailed");
class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
/** Page messages and library call logs can carry field contents; keep the first line. */
const brief = (error: unknown) =>
  (error instanceof Error ? error.message : "Browser action failed")
    .replace(/\u001b\[[0-9;]*m/g, "").split("\n")[0]!.slice(0, 300);
const originOf = (href: string) => (URL.canParse(href) ? new URL(href).origin : "null");
const describe = (target: BatchTarget) =>
  Object.entries(target).map(([key, value]) => `${key} "${value.slice(0, 80)}"`).join(", ");

export async function runBatch(batch: Batch, scope: BatchScope): Promise<unknown> {
  const { page, frame, signal } = scope;
  const started = performance.now();
  const deadline = started + batch.timeoutMs;
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const opened: Page[] = [];
  const onPage = (other: Page) => { opened.push(other); };
  const refs = new Map<string, { element: ElementHandle; url: string }>();
  const verification: Record<string, unknown>[] = [];
  let origin = originOf(frame.url());
  let completed = 0, inputs = 0, dispatched = false, verifiedAt = 0, waitingFor = "";

  // The first reason wins. Every local wait races it, so nothing starts after it.
  let reason: "aborted" | "timeout" | "dialog" | undefined;
  let wake!: () => void;
  const stopping = new Promise<typeof halted>((resolve) => { wake = () => resolve(halted); });
  const halt = (why: NonNullable<typeof reason>) => { reason ??= why; wake(); };
  const onAbort = () => halt("aborted");
  const timer = setTimeout(() => halt("timeout"), batch.timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  void scope.dialog.then(() => halt("dialog"));
  page.context().on("page", onPage);

  const check = () => {
    if (reason) throw halted;
    if (page.isClosed()) throw new Refusal("PageClosed", "The page closed.");
    if (frame.isDetached()) throw new Refusal("FrameDetached", "The frame went away.");
  };
  /** For work that sends nothing: it can be abandoned the moment the batch stops. */
  const watch = async <T>(work: Promise<T>): Promise<T> => {
    work.catch(() => {});
    const result = await Promise.race([work, stopping]);
    if (result === halted) throw halted;
    return result as T;
  };
  const pause = () => {
    let timer: ReturnType<typeof setTimeout>;
    return watch(new Promise<void>((resolve) => { timer = setTimeout(resolve, pollMs); })).finally(() => clearTimeout(timer));
  };
  /** After input ran out of time: cancel any load it started, and if the page
   *  cannot answer, close it so that queued input is never delivered. */
  const quiet = async () => {
    /** False only for no answer in time; a refusal is still an answer. */
    const answered = async (work: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout>;
      const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), settleMs); });
      try { return await Promise.race([work.then(() => true, () => true), late]); }
      finally { clearTimeout(timer!); }
    };
    if (page.isClosed() || signal?.aborted) return;
    await answered((async () => {
      const session = await page.context().newCDPSession(page);
      try { await session.send("Page.stopLoading"); } finally { await session.detach().catch(() => {}); }
    })());
    const alive = await Promise.all([...new Set([page.mainFrame(), frame])].map((each) => answered(each.evaluate(() => 0))));
    if (alive.includes(false)) await scope.close();
  };
  /** For input: never report a stop while it could still be delivered. */
  const send = async (action: string, run: () => Promise<unknown>) => {
    check();
    try { await watch(scope.beforeInput(action)); }
    catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      throw typeof code === "string" ? new Refusal(code, brief(error)) : error;
    }
    check();
    dispatched = true;
    inputs++;
    const execution = run();
    const settled = execution.then(() => {}, () => {});
    try { if ((await Promise.race([execution, stopping])) !== halted) return; }
    catch (error) {
      // The library gave up at the deadline, just before the timer here.
      if (performance.now() >= deadline - 5) await quiet();
      throw error;
    }
    if (reason === "dialog") {
      scope.blocked(settled);
      throw halted;
    }
    if (reason === "timeout") {
      let grace: ReturnType<typeof setTimeout>;
      const done = await Promise.race([
        execution.then(() => "sent" as const, () => "failed" as const),
        new Promise<"stuck">((resolve) => { grace = setTimeout(() => resolve("stuck"), settleMs); }),
      ]);
      clearTimeout(grace!);
      if (done === "sent") return;
      if (done === "failed") {
        await quiet();
        throw halted;
      }
    }
    await scope.close();
    await settled;
    throw halted;
  };

  const locate = (target: BatchTarget): Locator =>
    // A label wrapped around a list or text area also contains its contents, so
    // match the accessible name too. One element found both ways is one match.
    target.label ? (["combobox", "listbox", "textbox"] as const).reduce(
      (found, role) => found.or(frame.getByRole(role, { name: target.label, exact: true })), frame.getByLabel(target.label, { exact: true }))
    : target.testId ? frame.getByTestId(target.testId)
    : target.text ? frame.getByText(target.text, { exact: true })
    : frame.getByRole(target.role as Parameters<Frame["getByRole"]>[0], target.name ? { name: target.name, exact: true } : {});
  const inScope = () => {
    if (originOf(frame.url()) !== origin)
      throw new Refusal("ScopeChanged", `The page moved to ${originOf(frame.url())}. Check it before continuing.`);
  };
  /** Exactly one current element, undefined when there is none, or lookupFailed
   *  when the page could not say, as while its document is being replaced. */
  const find = async (target: BatchTarget): Promise<ElementHandle | undefined | typeof lookupFailed> => {
    check();
    if (target.ref) {
      const bound = refs.get(target.ref)!;
      if (frame.url() !== bound.url) throw new Refusal("StaleTarget", "The observed ref is stale: the page changed.");
      return bound.element;
    }
    let found: ElementHandle[];
    try { found = await watch(locate(target).elementHandles()); }
    catch (error) {
      if (error === halted) throw error;
      check();
      return lookupFailed;
    }
    if (found.length === 1) return found[0];
    release(...found);
    if (found.length > 1) throw new Refusal("AmbiguousTarget", `${found.length} elements match ${describe(target)}.`);
    return undefined;
  };
  const release = (...handles: ElementHandle[]) => {
    for (const handle of handles) void handle.dispose().catch(() => {});
  };
  /** The loaded document, or undefined while one is loading or cannot answer. */
  const settled = () => watch(frame.evaluate(() => (document.readyState === "loading" ? undefined : performance.timeOrigin)))
    .catch((error) => { if (error === halted) throw error; return undefined; });
  /** Poll a fresh unique element until `accept` finds nothing left to wait for.
   *  With `absent`, not being there counts, but only in one loaded document. */
  const until = async (
    target: BatchTarget, limitMs: number, want: Want,
    accept: (state: Probe | undefined) => string | undefined, absent = false,
  ): Promise<{ element?: ElementHandle; state?: Probe }> => {
    const end = Math.min(deadline, performance.now() + limitMs);
    for (;;) {
      const before = absent ? await settled() : undefined;
      const found = await find(target);
      const element = found === lookupFailed ? undefined : found;
      let state: Probe | undefined, known = found !== lookupFailed;
      if (element) {
        try { state = await watch(element.evaluate(probe, want)); }
        catch (error) { if (error === halted) throw error; known = false; }
      }
      if (target.ref && (!known || (!state?.connected && !absent))) {
        check(); // A closed page or frame says more.
        throw new Refusal("StaleTarget", "The observed ref is stale.");
      }
      if (state && !state.connected) {
        if (target.ref) state = undefined; // Exactly the element waited for, removed.
        else known = false;
      }
      let why = "the page could not be checked";
      if (known) {
        inScope();
        why = accept(state) ?? "";
        if (!why && absent && (before === undefined || (await settled()) !== before)) why = "the page is loading";
        if (!why) return { element, state };
      }
      waitingFor = `${describe(target)}: ${why}`;
      if (element && !target.ref) release(element);
      if (performance.now() >= end) throw new Refusal("TargetNotReady", `${waitingFor}.`);
      await pause();
    }
  };
  /** Keys go to whatever has focus, so make sure that is the target, and not secret. */
  const confirmFocus = async (target: ElementHandle) => {
    let held = await target.evaluate(focus);
    for (let inner = frame; held === "held" && inner.parentFrame(); inner = inner.parentFrame()!) {
      const owner = await inner.frameElement();
      held = await owner.evaluate(focus);
      release(owner);
    }
    // A stop may have been reported meanwhile, such as for a dialog.
    check();
    if (held === "held") return;
    dispatched = false;
    throw held === "secure" ? new Refusal("SecureField", "A secure field has the focus. Let the user sign in.")
      : new Refusal("TargetNotFocused", "The target does not hold keyboard focus, so typing would go elsewhere.");
  };
  const ready = async (step: BatchAction) =>
    (await until(step.target!, readyMs, stateOnly, (state) => {
      if (!state) return "no element matches";
      const types = step.action === "fill" || step.action === "key";
      if (types && state.secure) throw new Refusal("SecureField", "Secure fields are not filled by a batch. Let the user sign in.");
      if (!state.visible) return "not visible";
      if (!state.enabled) return "disabled";
      if (step.action === "fill" && !state.editable) return "not an editable text field";
      if (step.action === "check" && state.checked === undefined) return "not a checkbox, radio or switch";
      return undefined;
    }));

  const perform = async (step: BatchAction, number: number): Promise<void> => {
    check();
    if (step.action === "navigate") {
      const destination = new URL(step.url!);
      await send("navigate", () => page.goto(destination.href, { waitUntil: "domcontentloaded", timeout: remaining() }));
      origin = destination.origin;
      return;
    }
    if (step.action === "wait" && step.url !== undefined) {
      if (!URL.canParse(step.url, origin === "null" ? undefined : origin)) throw new Refusal("InvalidUrl", "wait url is not a valid address.");
      const wanted = new URL(step.url, origin === "null" ? undefined : origin);
      const arrived = () => {
        if (!URL.canParse(frame.url())) return false;
        const now = new URL(frame.url());
        return now.origin === wanted.origin && now.pathname === wanted.pathname &&
          (!wanted.search || now.search === wanted.search) && (!wanted.hash || now.hash === wanted.hash);
      };
      waitingFor = `the page to reach ${wanted.origin}${wanted.pathname}`;
      for (check(); !arrived(); check()) await pause();
      await watch(frame.waitForLoadState("domcontentloaded", { timeout: remaining() }).catch(() => {}));
      check();
      if (!arrived()) throw new Refusal("ScopeChanged", "The page moved on while loading.");
      origin = wanted.origin; // Declared by the caller, so it is in scope.
      verification.push({ step: number, reached: frame.url() });
      verifiedAt = inputs;
      return;
    }
    if (step.action === "wait") {
      const { element, state } = await until(step.target!, batch.timeoutMs, { text: step.text, value: step.value, limit: step.state === "hidden" ? 0 : readLimit }, (state) => {
        if (step.state === "hidden") return state?.visible ? "still visible" : undefined;
        if (!state) return "no element matches";
        if (state.secure && (step.text !== undefined || step.value !== undefined)) throw new Refusal("SecureField", "Secure fields cannot be read.");
        if (!state.visible) return "not visible";
        if (!state.textMatches) return "text does not match";
        if (!state.valueMatches) return "value does not match";
        if (step.checked !== undefined && state.checked !== step.checked) return "checked state does not match";
        return undefined;
      }, step.state === "hidden");
      if (element && !step.target!.ref) release(element);
      verification.push({ step: number, matched: true, ...(step.state === "hidden" ? { hidden: true } : { text: state!.text }) });
      verifiedAt = inputs;
      return;
    }
    if (step.action === "read") {
      const { element, state } = await until(step.target!, readyMs, { limit: readLimit }, (state) => (state ? undefined : "no element matches"));
      if (element && !step.target!.ref) release(element);
      verification.push({
        step: number, text: state!.text, visible: state!.visible,
        ...(state!.truncated ? { truncated: true } : {}),
        ...(state!.checked === undefined ? {} : { checked: state!.checked }),
      });
      verifiedAt = inputs;
      return;
    }
    const { element, state } = await ready(step);
    const target = element!;
    const timeout = () => ({ timeout: remaining() });
    const press = () => target.evaluate((el) => {
      if (!(el instanceof HTMLElement)) throw new Error("Unsupported DOM target.");
      el.click();
    });
    try {
      if (step.action === "click") await send("click", () => (scope.attachedMac ? press() : target.click(timeout())));
      else if (step.action === "check") {
        if (state!.checked === step.checked) return;
        await send("check", () => (scope.attachedMac ? press() : target.setChecked(step.checked!, timeout())));
        const after = await watch(target.evaluate(probe, stateOnly));
        if (after.checked !== step.checked) throw new Error("The control did not change to the requested state.");
      } else if (step.action === "select") await send("select", () => target.selectOption(step.value!, timeout()));
      else if (step.action === "key") {
        await send("key", () => target.focus());
        await send("key", async () => { await confirmFocus(target); await target.press(step.key!, timeout()); });
      } else if (scope.attachedMac)
        await send("fill", () => target.evaluate((el, text) => {
          if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.disabled || el.readOnly || (el instanceof HTMLInputElement && el.type === "password")) throw new Error("Unsupported DOM text field.");
          const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(el, text);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, step.text!));
      else {
        // Focus can open a dialog; surface it before any text is sent.
        await send("fill", () => target.focus());
        check();
        await send("fill", async () => { await confirmFocus(target); await target.fill(step.text!, timeout()); });
      }
    } finally { if (!step.target!.ref) release(target); }
  };

  const summary = () => ({
    completed, total: batch.actions.length, pageId: scope.pageId, url: page.isClosed() ? undefined : page.url(), verification,
    ...(opened.length ? { openedTabs: opened.length } : {}),
    timingMs: Math.round(performance.now() - started),
  });
  try {
    // Every ref is checked before anything is sent, within the same limits.
    for (const { target } of batch.actions) {
      if (!target?.ref || refs.has(target.ref)) continue;
      check();
      waitingFor = "the observed refs";
      let bound;
      try { bound = await watch(scope.resolve(target.ref)); }
      catch (error) {
        if (error === halted) throw error;
        throw new Refusal("StaleTarget", brief(error));
      }
      if (bound.frame !== frame) throw new Refusal("StaleTarget", "A ref belongs to another frame. Pass its frameId.");
      refs.set(target.ref, bound);
    }
    for (const [index, step] of batch.actions.entries()) {
      dispatched = false;
      waitingFor = "";
      await perform(step, index + 1);
      completed++;
    }
    // Everything ran, so a deadline passing now changes nothing.
    if (reason === "aborted" || reason === "dialog") throw halted;
    const verified = verification.length > 0 && verifiedAt === inputs;
    return {
      status: "completed", ...summary(), verified,
      inputRoute: scope.attachedMac ? "dom-event-untrusted" : "browser-protocol",
      ...(verified ? {} : { next: "Nothing was checked after the last input. Verify the result." }),
    };
  } catch (caught) {
    // The library and local polls share this deadline; report it as one thing.
    const late = caught !== halted && performance.now() >= deadline - 5 &&
      (!(caught instanceof Refusal) || caught.code === "TargetNotReady");
    const error = late ? halted : caught;
    if (late) reason ??= "timeout";
    const step = batch.actions[completed];
    const uncertain = Boolean(step) && dispatched;
    const why = error !== halted ? brief(error)
      : reason === "aborted" ? "Cancelled."
      : reason === "dialog" ? "The page opened a dialog."
      : `The ${batch.timeoutMs} ms limit passed${waitingFor && !uncertain ? `, waiting for ${waitingFor}` : ""}.`;
    const stoppedAt = step && { step: completed + 1, action: step.action, delivery: uncertain ? "unknown" : "notDispatched", reason: why };
    const result = { ...summary(), ...(stoppedAt ? { stoppedAt } : {}) };
    if (error === halted && reason === "dialog")
      return { status: "dialogPending", ...result, dialogs: scope.dialogs(), next: "Answer the dialog, then check the page. Remaining steps were not sent; do not repeat the completed ones." };
    const message = !step ? `${why} All ${completed} steps had completed.`
      : `${why} Stopped at step ${completed + 1} of ${batch.actions.length} (${step.action}), which ${uncertain ? "may have taken effect" : passive(step) ? "sends no input" : "was not sent"}. ` +
        `${completed ? `Steps before it completed (${completed})` : "No steps completed"}; later steps were not sent. Do not replay the batch: check the page first.`;
    throw new BrowserBatchError(
      message,
      error instanceof Refusal ? error.code : error !== halted ? "BrowserActionFailed" : reason === "aborted" ? "Cancelled" : "BatchTimeout",
      inputs ? "unknown" : "notDispatched",
      result,
    );
  } finally {
    clearTimeout(timer);
    wake();
    signal?.removeEventListener("abort", onAbort);
    page.context().off("page", onPage);
  }
}
