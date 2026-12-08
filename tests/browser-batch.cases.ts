import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseBatch } from "../src/browser/batch.js";
import { BrowserTools, browserReads } from "../src/browser/tools.js";
import { DriverSession } from "../src/tool/driver-session.js";

// Use Bun's runner while keeping the project's Node/DOM ambient types.
const { test } = createRequire(import.meta.url)("bun:test") as { test: typeof import("node:test").test };

const chrome = process.env.TEST_CHROME_PATH ?? "/usr/bin/google-chrome";
const real = (name: string, run: () => Promise<void>) => (existsSync(chrome) ? test : test.skip)(name, { timeout: 60_000 }, run);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const form = (id: string, next: string) => `<form action="${next}" method="get">
  <label>Name <input name="name-${id}"></label><button>Next</button></form>`;
const pages: Record<string, string> = {
  "/form": `<h1>Account</h1><form id="f"><label>Full name <input name="name"></label><label>Email <input name="email"></label>
    <textarea aria-label="Notes" name="notes"></textarea>
    <label>Plan <select name="plan"><option value="a">Free</option><option value="b">Team</option></select></label>
    <label><input type="checkbox" name="news"> Newsletter</label>
    <label>Password <input type="password" name="password" value="hunter2"></label>
    <button data-testid="save">Save account</button></form><p role="status">Waiting</p>
    <button disabled id="later">Later</button>
    <script>f.onsubmit=async e=>{e.preventDefault();await fetch('/save',{method:'POST',body:new URLSearchParams(new FormData(f))});
      setTimeout(()=>{document.querySelector('[role=status]').textContent='Saved';later.disabled=false},200)};
      later.onclick=()=>fetch('/hit?later',{method:'POST'})</script>`,
  "/twins": `<label>First <input id="first"></label><button>Delete</button><button>Delete</button><button onclick="fetch('/hit?after',{method:'POST'})">After</button>`,
  "/covered": `<label>First <input></label><button onclick="fetch('/hit?covered',{method:'POST'})">Go</button>
    <button style="position:relative;z-index:9" onclick="fetch('/hit?after',{method:'POST'})">After</button>
    <div id="cover" style="position:fixed;inset:0;z-index:5"></div><script>setTimeout(()=>cover.remove(),2500)</script>`,
  "/dialog": `<label>First <input></label><button onclick="if(confirm('Send it?'))fetch('/hit?sent',{method:'POST'})">Send</button><button onclick="fetch('/hit?after',{method:'POST'})">After</button>`,
  "/focus-dialog": `<label>Risky <input onfocus="if(!window.done){window.done=1;alert('Careful')}"></label>`,
  "/wedged": `<label>First <input></label><button onclick="fetch('/hit?wedged',{method:'POST'});for(;;);">Wedge</button><button onclick="fetch('/hit?after',{method:'POST'})">After</button>`,
  "/outer": `<label>Name <input id="outer"></label><iframe name="inner" src="/twins"></iframe>`,
  "/framed": `<iframe name="inner" src="/covered" width="600" height="400"></iframe>`,
  "/signin": `<h1>Sign in</h1><label>Password <input type="password" id="secret" autofocus></label>
    <label>Other <input id="other"></label><label>Jumpy <input id="jumpy" onfocus="other.focus()"></label>
    <label>Sly <input id="sly" onfocus="secret.focus()"></label><label>Turning <input id="turning" onfocus="this.type='password'"></label>
    <label>Fine <input id="fine"></label><iframe name="inner" src="/twins"></iframe><script>secret.focus()</script>`,
  "/busy": `<p role="status">Busy</p><button onclick="setTimeout(()=>location='/stream',100);document.querySelector('p').dataset.going=1">Next</button>`,
  "/spinner": `<p id="spin" role="status">Busy</p><button onclick="setTimeout(()=>document.querySelector('p').remove(),300)">Finish</button><button onclick="fetch('/hit?after',{method:'POST'})">After</button>`,
  "/long": `<button>Go</button><label>First <input></label><main></main><script>
    document.querySelector('main').textContent='word '.repeat(60000)+'THE END';
    const text=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'innerText');window.reads=0;
    Object.defineProperty(HTMLElement.prototype,'innerText',{...text,get(){window.reads++;return text.get.call(this)}})</script>`,
  "/one": form("one", "/two"),
  "/two": form("two", "/done"),
  "/done": `<h1>All done</h1>`,
};

async function site() {
  const saves: Record<string, string>[] = [], hits: string[] = [], visits: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (url.pathname === "/save") saves.push(Object.fromEntries(new URLSearchParams(body)));
      else hits.push(url.search.slice(1));
      res.end();
      return;
    }
    // Assert navigation order independently of browser asset requests.
    if (["document", "iframe"].includes(String(req.headers["sec-fetch-dest"]))) visits.push(url.pathname + url.search);
    if (url.pathname === "/hang") return;
    if (url.pathname === "/stream") {
      // Loading for a while before its own busy notice arrives.
      res.setHeader("Content-Type", "text/html");
      res.write(`<!doctype html><title>Fixture</title><h1>Next</h1>${" ".repeat(4096)}`);
      setTimeout(() => res.end(pages["/busy"]), 600);
      return;
    }
    if (url.pathname === "/two" || url.pathname === "/done") await sleep(400);
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Fixture</title><link rel="icon" href="data:,">${
      url.pathname === "/away" ? `<label>First <input></label><button onclick="location='http://localhost:${port}/twins'">Leave</button>` : (pages[url.pathname] ?? "")}`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return { saves, hits, visits, port, url: `http://127.0.0.1:${port}`,
    close: () => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); } };
}

async function withPage(path: string, run: (context: {
  browser: BrowserTools; pageId: string; site: Awaited<ReturnType<typeof site>>;
  batch: (actions: unknown[], more?: Record<string, unknown>, signal?: AbortSignal) => Promise<any>;
  value: (selector: string) => Promise<string>;
}) => Promise<void>) {
  const fixture = await site();
  const browser = new BrowserTools({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
  try {
    const pageId = ((await browser.call({ operation: "open" })) as any).tabs[0].id;
    await browser.call({ operation: "navigate", pageId, url: fixture.url + path });
    await run({ browser, pageId, site: fixture,
      batch: (actions, more = {}, signal) => browser.call({ operation: "batch", pageId, actions, ...more }, signal),
      // Independent of everything the batch reports.
      value: (selector) => (browser as any).pages.get(pageId).locator(selector).inputValue() });
  } finally {
    await browser.close();
    await fixture.close();
  }
}
async function failure(work: Promise<unknown>): Promise<any> {
  try { await work; } catch (error) { return error; }
  return assert.fail("expected the batch to fail");
}

test("a malformed batch is refused whole", () => {
  const target = { label: "Name" };
  const bad: [unknown, RegExp][] = [
    [[], /1–32/], [Array(33).fill({ action: "read", target }), /1–32/], ["click", /1–32/],
    [[{ action: "evaluate", text: "1" }], /action must be/],
    [[{ action: "upload", target }], /action must be/],
    [[{ action: "read", target }, { action: "fill", target }], /Action 2: fill needs text/],
    [[{ action: "click", target, url: "https://example.com" }], /does not take url/],
    [[{ action: "click", target: { label: "a", testId: "b" } }], /exactly one/],
    [[{ action: "click", target: { role: "button" } }], /role needs name/],
    [[{ action: "click", target: { text: "Save" } }], /only for wait and read/],
    [[{ action: "click", target: { css: "button" } }], /unknown target field/],
    [[{ action: "click", target: { label: " " } }], /1–2000/],
    [[{ action: "wait", target: { role: "alert dialog" }, state: "hidden" }], /unknown role/],
    [[{ action: "wait", target: { role: "spinner" }, state: "hidden" }], /unknown role/],
    [[{ action: "wait" }], /target or url/],
    [[{ action: "wait", target, state: "hidden", text: "x" }], /nothing else/],
    [[{ action: "navigate", url: "file:///etc/passwd" }], /HTTP/],
    [[{ action: "navigate", url: "javascript:alert(1)" }], /HTTP/],
  ];
  for (const [actions, message] of bad) assert.throws(() => parseBatch({ actions }), message, JSON.stringify(actions));
  for (const timeoutMs of [0, 99, 30_001, 1.5, "5000"]) assert.throws(() => parseBatch({ actions: [{ action: "read", target }], timeoutMs }), /timeoutMs/);
  assert.equal(parseBatch({ actions: [{ action: "fill", target, text: "" }], timeoutMs: 30_000 }).timeoutMs, 30_000);
  assert.ok(!browserReads.has("batch"), "a batch is always treated as input");
});

test("hosts are offered batches through the existing browser tool", { timeout: 30_000 }, async () => {
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("src/tool/cli.ts"), "mcp", "--no-preview"], env: { ...process.env, JEV_SETTINGS_PATH: "/nonexistent" } as Record<string, string>, stderr: "ignore" }));
    const tool = (await client.listTools()).tools.find(({ name }) => name === "desktop_browser")!;
    const { operation, actions, timeoutMs } = tool.inputSchema.properties as Record<string, any>;
    assert.ok(operation.enum.includes("batch") && operation.enum.includes("fill"));
    assert.deepEqual([actions.minItems, actions.maxItems, timeoutMs.maximum], [1, 32, 30_000]);
    assert.deepEqual(actions.items.properties.action.enum, ["navigate", "click", "fill", "select", "check", "key", "wait", "read"]);
    assert.deepEqual(Object.keys(actions.items.properties.target.properties), ["ref", "label", "role", "name", "testId", "text"]);
    assert.deepEqual([tool.inputSchema.required, actions.items.additionalProperties], [["operation"], false]);
    assert.match(tool.description!, /one batch/);
  } finally { await client.close(); }
});

test("a pause reports how far a batch got", async () => {
  const { BrowserBatchError } = await import("../src/browser/batch.js");
  let begin!: () => void;
  const begun = new Promise<void>((done) => { begin = done; });
  const session = new DriverSession((_method, _args, signal) => new Promise((_done, reject) => {
    begin();
    signal!.addEventListener("abort", () => reject(new BrowserBatchError("Stopped at step 2 of 3.", "Cancelled", "unknown", { completed: 1 })));
  }), async () => undefined);
  const call = session.call("browser", { operation: "batch" });
  await begun;
  session.stop();
  const error = await failure(call);
  assert.match(error.message, /Stopped at step 2 of 3/);
  assert.deepEqual([error.code, error.delivery, error.batch], ["UserStopped", "unknown", { completed: 1 }]);
});

real("one call fills a form, submits it, waits and verifies what was saved", () => withPage("/form", async ({ browser, batch, site, value }) => {
  let snapshots = 0;
  const snapshot = (browser as any).snapshot;
  (browser as any).snapshot = (...args: unknown[]) => { snapshots++; return snapshot.apply(browser, args); };
  const result = await batch([
    { action: "fill", target: { label: "Full name" }, text: "Ada Lovelace" },
    { action: "fill", target: { role: "textbox", name: "Email" }, text: "ada@example.test" },
    { action: "fill", target: { label: "Notes" }, text: "Line one\nLine two" },
    { action: "select", target: { label: "Plan" }, value: "Team" },
    { action: "check", target: { label: "Newsletter" }, checked: true },
    { action: "click", target: { testId: "save" } },
    { action: "wait", target: { role: "status" }, text: "Saved" },
    { action: "click", target: { role: "button", name: "Later" } },
    { action: "read", target: { role: "status" } },
  ]);
  assert.deepEqual([result.status, result.completed, result.total, result.verified], ["completed", 9, 9, true]);
  assert.deepEqual(result.verification, [{ step: 7, matched: true, text: "Saved" }, { step: 9, text: "Saved", visible: true }]);
  assert.ok(JSON.stringify(result).length < 600, JSON.stringify(result));
  assert.equal(snapshots, 0);
  assert.equal(site.saves.length, 1);
  const { password: _, ...saved } = site.saves[0]!;
  assert.deepEqual(saved, { name: "Ada Lovelace", email: "ada@example.test", notes: "Line one\nLine two", plan: "b", news: "on" });
  assert.equal(await value("[name=email]"), "ada@example.test");
  const unchecked = await batch([{ action: "fill", target: { label: "Full name" }, text: "" }]);
  assert.deepEqual([unchecked.verified, await value("[name=name]")], [false, ""]);
}));

real("dependent steps cross pages that reuse the same names", () => withPage("/one", async ({ batch, site }) => {
  const result = await batch([
    { action: "fill", target: { label: "Name" }, text: "first" },
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "wait", url: "/two" },
    { action: "fill", target: { label: "Name" }, text: "second" },
    { action: "key", target: { label: "Name" }, key: "Enter" },
    { action: "wait", target: { role: "heading", name: "All done" } },
  ]);
  assert.deepEqual([result.status, result.verified], ["completed", true]);
  assert.deepEqual(site.visits.filter((visit) => visit.includes("?")), ["/two?name-one=first", "/done?name-two=second"]);
  // A navigation the click itself starts is awaited even without an explicit wait.
  await batch([
    { action: "navigate", url: site.url + "/one" },
    { action: "fill", target: { label: "Name" }, text: "third" },
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "fill", target: { label: "Name" }, text: "fourth" },
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "wait", target: { text: "All done" } },
  ]);
  assert.deepEqual(site.visits.slice(-2), ["/two?name-one=third", "/done?name-two=fourth"]);
}));

real("an ambiguous target stops the batch before it and everything after it", () => withPage("/twins", async ({ batch, site, value }) => {
  const error = await failure(batch([
    { action: "fill", target: { label: "First" }, text: "kept" },
    { action: "click", target: { role: "button", name: "Delete" } },
    { action: "click", target: { role: "button", name: "After" } },
  ]));
  assert.equal(error.code, "AmbiguousTarget");
  assert.match(error.message, /2 elements match.*step 2 of 3 \(click\), which was not sent/);
  assert.deepEqual([error.delivery, error.batch.completed, error.batch.stoppedAt.delivery], ["unknown", 1, "notDispatched"]);
  await sleep(200);
  assert.deepEqual([site.hits, await value("#first")], [[], "kept"]);
  const first = await failure(batch([{ action: "click", target: { role: "button", name: "Delete" } }]));
  assert.equal(first.delivery, "notDispatched");
  // Names are matched whole, never by prefix.
  const prefix = await failure(batch([{ action: "click", target: { role: "button", name: "Aft" } }], { timeoutMs: 300 }));
  assert.match(prefix.message, /no element matches/);
}));

real("a failed step ends the batch with its completed prefix", () => withPage("/form", async ({ batch, site, value }) => {
  const error = await failure(batch([
    { action: "fill", target: { label: "Full name" }, text: "Ada" },
    { action: "fill", target: { role: "button", name: "Save account" }, text: "nonsense" },
    { action: "click", target: { testId: "save" } },
  ]));
  assert.equal(error.code, "TargetNotReady");
  assert.deepEqual([error.batch.completed, error.batch.stoppedAt.step, error.batch.stoppedAt.delivery], [1, 2, "notDispatched"]);
  await sleep(200);
  assert.deepEqual([site.saves, await value("[name=name]")], [[], "Ada"]);
}));

real("secure fields are neither filled nor read", () => withPage("/form", async ({ batch, value }) => {
  const target = { label: "Password" };
  for (const step of [{ action: "fill", target, text: "x" }, { action: "key", target, key: "x" }, { action: "wait", target, value: "hunter2" }])
    assert.equal((await failure(batch([step]))).code, "SecureField");
  const read = await batch([{ action: "read", target }]);
  assert.ok(!JSON.stringify(read).includes("hunter2"));
  assert.equal(await value("[name=password]"), "hunter2");
}));

real("time running out sends nothing further, then or later", () => withPage("/covered", async ({ batch, site }) => {
  const waiting = performance.now();
  const missed = await failure(batch([
    { action: "fill", target: { label: "First" }, text: "x" },
    { action: "wait", target: { text: "Never" } },
    { action: "click", target: { role: "button", name: "After" } },
  ], { timeoutMs: 400 }));
  assert.ok(performance.now() - waiting < 2_000);
  assert.deepEqual([missed.code, missed.batch.completed, missed.batch.stoppedAt.delivery], ["BatchTimeout", 1, "notDispatched"]);
  // Under way when time ran out, so its outcome is not claimed either way.
  const blocked = await failure(batch([
    { action: "click", target: { role: "button", name: "Go" } },
    { action: "click", target: { role: "button", name: "After" } },
  ], { timeoutMs: 400 }));
  assert.deepEqual([blocked.code, blocked.batch.completed, blocked.batch.stoppedAt.delivery], ["BatchTimeout", 0, "unknown"]);
  await sleep(3_000); // The cover is gone by now; a surviving retry would land.
  assert.deepEqual(site.hits, []);
  assert.equal((await batch([{ action: "click", target: { role: "button", name: "Go" } }])).completed, 1);
}));

real("a page that stops responding is closed rather than left with input pending", () => withPage("/wedged", async ({ browser, batch, site }) => {
  const owned = (browser as any).owned;
  const started = performance.now();
  const error = await failure(batch([
    { action: "click", target: { role: "button", name: "Wedge" } },
    { action: "click", target: { role: "button", name: "After" } },
  ], { timeoutMs: 1_000 }));
  assert.equal(error.code, "BatchTimeout");
  assert.ok(performance.now() - started < 7_000, "wedged input must stop within its deadline and cleanup grace");
  assert.equal(owned.isConnected(), false);
  assert.equal(error.batch.completed, 0);
  assert.equal(error.batch.stoppedAt.step, 1);
  await sleep(300);
  assert.ok(site.hits.includes("wedged"), "the fixture must enter its infinite renderer loop");
  assert.ok(!site.hits.includes("after"));
  // Usable at once: whatever was blocked cannot act any more.
  assert.ok(((await browser.call({ operation: "open" })) as any).tabs.length > 0);
}));

real("cancelling stops at once and only discards the browser for input under way", () => withPage("/covered", async ({ browser, batch, site }) => {
  const idle = new AbortController();
  const waiting = batch([{ action: "wait", target: { text: "Never" } }, { action: "click", target: { role: "button", name: "After" } }], {}, idle.signal);
  await sleep(50);
  await assert.rejects(browser.call({ operation: "tabs" }), /busy/);
  setTimeout(() => idle.abort(), 200);
  const quiet = await failure(waiting);
  assert.deepEqual([quiet.code, quiet.delivery, quiet.batch.completed], ["Cancelled", "notDispatched", 0]);
  assert.equal(((await browser.call({ operation: "tabs" })) as any).length, 1);

  const active = new AbortController();
  const acting = batch([
    { action: "fill", target: { label: "First" }, text: "x" },
    { action: "click", target: { role: "button", name: "Go" } },
    { action: "click", target: { role: "button", name: "After" } },
  ], {}, active.signal);
  setTimeout(() => active.abort(), 600);
  const cut = await failure(acting);
  assert.deepEqual([cut.code, cut.delivery, cut.batch.completed, cut.batch.stoppedAt.delivery], ["Cancelled", "unknown", 1, "unknown"]);
  await assert.rejects(browser.call({ operation: "tabs" }), /not open/);
  await sleep(2_500);
  assert.deepEqual(site.hits, []);
}));

real("a dialog hands control back without sending later steps", () => withPage("/dialog", async ({ browser, pageId, batch, site }) => {
  const steps = [
    { action: "fill", target: { label: "First" }, text: "x" },
    { action: "click", target: { role: "button", name: "Send" } },
    { action: "click", target: { role: "button", name: "After" } },
  ];
  const result = await batch(steps, { timeoutMs: 1_000 });
  assert.deepEqual([result.status, result.completed, result.stoppedAt.step, result.stoppedAt.delivery], ["dialogPending", 1, 2, "unknown"]);
  assert.equal(result.dialogs[0].message, "Send it?");
  await assert.rejects(batch(steps), /pending dialog/);
  await sleep(1_200); // Answering late must still work.
  await browser.call({ operation: "dialog", pageId, dialogId: result.dialogs[0].id, accept: true });
  await sleep(200);
  assert.deepEqual(site.hits, ["sent"]);
  assert.equal((await batch([{ action: "click", target: { role: "button", name: "After" } }])).status, "completed");
  await sleep(200);
  assert.deepEqual(site.hits, ["sent", "after"]);

  await browser.call({ operation: "navigate", pageId, url: site.url + "/focus-dialog" });
  const focus = await batch([{ action: "fill", target: { label: "Risky" }, text: "typed" }]);
  assert.equal(focus.status, "dialogPending");
  await browser.call({ operation: "dialog", pageId, dialogId: focus.dialogs[0].id, accept: true });
  await sleep(200);
  assert.deepEqual((await batch([{ action: "read", target: { label: "Risky" } }])).verification[0].text, "");
}));

real("a batch stays on its page, frame and site", () => withPage("/away", async ({ browser, pageId, batch, site, value }) => {
  const error = await failure(batch([
    { action: "click", target: { role: "button", name: "Leave" } },
    { action: "wait", target: { role: "button", name: "After" } },
    { action: "fill", target: { label: "First" }, text: "leaked" },
  ]));
  assert.equal(error.code, "ScopeChanged");
  assert.equal(await value("#first"), "");
  await browser.call({ operation: "navigate", pageId, url: site.url + "/away" });
  // Naming the destination is the caller's decision to go there.
  const followed = await batch([
    { action: "click", target: { role: "button", name: "Leave" } },
    { action: "wait", url: `http://localhost:${site.port}/twins` },
    { action: "fill", target: { label: "First" }, text: "expected" },
    { action: "read", target: { label: "First" } },
  ]);
  assert.deepEqual([followed.status, followed.verification[1].text], ["completed", "expected"]);

  await browser.call({ operation: "navigate", pageId, url: site.url + "/outer" });
  const frames = (await browser.call({ operation: "frames", pageId })) as any[];
  const frameId = frames.find((frame) => !frame.main).id;
  assert.match((await failure(batch([{ action: "fill", target: { label: "First" }, text: "x" }], { timeoutMs: 300 }))).message, /no element matches/);
  await batch([{ action: "fill", target: { label: "First" }, text: "inside" }], { frameId });
  assert.equal((await batch([{ action: "read", target: { label: "First" } }], { frameId })).verification[0].text, "inside");
  await assert.rejects(batch([{ action: "navigate", url: site.url }], { frameId }), /Omit frameId/);

  const seen = (await browser.call({ operation: "observe", pageId })) as any;
  const inner = seen.nodes.find((node: any) => node.frameId === frameId && node.role === "input").ref;
  const snapshotId = seen.snapshotId;
  await assert.rejects(batch([{ action: "fill", target: { ref: inner }, text: "x" }], { snapshotId }), /another frame/);
  await batch([{ action: "fill", target: { ref: inner }, text: "by ref" }, { action: "wait", target: { ref: inner }, value: "by ref" }], { frameId, snapshotId });
  await assert.rejects(batch([{ action: "fill", target: { ref: inner }, text: "again" }], { frameId, snapshotId }), /Stale/);
}));

real("an abandoned navigation does not replace the page later", () => withPage("/twins", async ({ browser, pageId, batch, site, value }) => {
  const error = await failure(batch([{ action: "navigate", url: site.url + "/hang" }, { action: "fill", target: { label: "First" }, text: "x" }], { timeoutMs: 500 }));
  assert.deepEqual([error.code, error.batch.stoppedAt.delivery], ["BatchTimeout", "unknown"]);
  assert.equal(await value("#first"), "");
  const [tab] = (await browser.call({ operation: "tabs" })) as any[];
  assert.deepEqual([tab.id, tab.url], [pageId, site.url + "/twins"]);
}));

const pageOf = (browser: BrowserTools, pageId: string) => (browser as any).pages.get(pageId);
const refOf = async (browser: BrowserTools, pageId: string, role: string) => {
  const seen = (await browser.call({ operation: "observe", pageId })) as any;
  return { snapshotId: seen.snapshotId as string, target: { ref: seen.nodes.find((node: any) => node.role === role).ref as string } };
};

real("a hidden wait needs the page to say so", () => withPage("/busy", async ({ browser, pageId, batch, site }) => {
  // The next page shows the same notice, after a moment with nothing on it.
  const loading = await failure(batch([
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "wait", url: "/stream" },
    { action: "wait", target: { role: "status" }, state: "hidden" },
    { action: "click", target: { role: "button", name: "Next" } },
  ], { timeoutMs: 2_000 }));
  assert.deepEqual([loading.code, loading.batch.completed], ["BatchTimeout", 2]);
  assert.match(loading.message, /still visible/);
  await browser.call({ operation: "navigate", pageId, url: site.url + "/busy" });
  const unstated = await failure(batch([
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "wait", target: { role: "status" }, state: "hidden" },
  ], { timeoutMs: 2_000 }));
  assert.deepEqual([unstated.code, unstated.batch.completed], ["BatchTimeout", 1]);

  // Lookups that fail outright, as after a crash, are not answers either.
  await browser.call({ operation: "navigate", pageId, url: site.url + "/spinner" });
  const frame = pageOf(browser, pageId).mainFrame();
  let failures = 0;
  frame.getByRole = () => ({ elementHandles: async () => { failures++; throw new Error("Target crashed"); } });
  const broken = await failure(batch([{ action: "wait", target: { role: "status" }, state: "hidden" }], { timeoutMs: 400 }));
  delete frame.getByRole;
  assert.ok(failures > 1);
  assert.deepEqual([broken.code, broken.batch.verification], ["BatchTimeout", []]);
  assert.match(broken.message, /could not be checked/);
  const gone = await batch([
    { action: "click", target: { role: "button", name: "Finish" } },
    { action: "wait", target: { role: "status" }, state: "hidden" },
  ]);
  assert.deepEqual([gone.verified, gone.verification], [true, [{ step: 2, matched: true, hidden: true }]]);
}));

real("an observed element can be waited for until it is removed, but not across pages", () => withPage("/spinner", async ({ browser, pageId, batch, site }) => {
  const first = await refOf(browser, pageId, "status");
  const result = await batch([
    { action: "click", target: { role: "button", name: "Finish" } },
    { action: "wait", target: first.target, state: "hidden" },
  ], { snapshotId: first.snapshotId });
  assert.deepEqual(result.verification, [{ step: 2, matched: true, hidden: true }]);

  await browser.call({ operation: "navigate", pageId, url: site.url + "/busy" });
  const second = await refOf(browser, pageId, "status");
  const error = await failure(batch([
    { action: "click", target: { role: "button", name: "Next" } },
    { action: "wait", target: second.target, state: "hidden" },
  ], { snapshotId: second.snapshotId }));
  assert.equal(error.code, "StaleTarget");
}));

real("looking up refs keeps to the time limit, cancellation and dialogs", () => withPage("/spinner", async ({ browser, pageId, batch, site }) => {
  const stall = (then: string) => pageOf(browser, pageId).evaluate((then: string) => {
    setTimeout(() => { for (const start = Date.now(); Date.now() - start < 2_500;); if (then) alert(then); }, 20);
  }, then).then(() => sleep(60));
  const steps = (target: unknown) => [{ action: "click", target: { role: "button", name: "After" } }, { action: "read", target }];

  let seen = await refOf(browser, pageId, "status");
  await stall("");
  let started = performance.now();
  const late = await failure(batch(steps(seen.target), { snapshotId: seen.snapshotId, timeoutMs: 300 }));
  assert.ok(performance.now() - started < 1_000);
  assert.deepEqual([late.code, late.delivery, late.batch.completed], ["BatchTimeout", "notDispatched", 0]);
  assert.deepEqual(await browser.call({ operation: "dialogs" }), []); // Not left busy.

  await sleep(2_700);
  seen = await refOf(browser, pageId, "status");
  await stall("");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  started = performance.now();
  const cut = await failure(batch(steps(seen.target), { snapshotId: seen.snapshotId }, controller.signal));
  assert.ok(performance.now() - started < 1_000);
  assert.deepEqual([cut.code, cut.delivery], ["Cancelled", "notDispatched"]);

  await sleep(2_700);
  seen = await refOf(browser, pageId, "status");
  await stall("Wait");
  const asked = await batch(steps(seen.target), { snapshotId: seen.snapshotId });
  assert.deepEqual([asked.status, asked.completed, asked.stoppedAt.delivery], ["dialogPending", 0, "notDispatched"]);
  await browser.call({ operation: "dialog", pageId, dialogId: asked.dialogs[0].id, accept: true });

  // A ref that is already stale stops the steps before it too.
  seen = await refOf(browser, pageId, "status");
  await pageOf(browser, pageId).evaluate(() => document.querySelector("p")!.remove());
  const stale = await failure(batch(steps(seen.target), { snapshotId: seen.snapshotId }));
  assert.deepEqual([stale.code, stale.delivery], ["StaleTarget", "notDispatched"]);
  await sleep(200);
  assert.deepEqual(site.hits, []);
}));

real("typing only reaches the target itself", () => withPage("/signin", async ({ browser, pageId, batch, value }) => {
  const page = pageOf(browser, pageId);
  const refuse = async (step: unknown, code: string) => {
    const error = await failure(batch([step]));
    assert.deepEqual([error.code, error.batch.stoppedAt.delivery], [code, "notDispatched"], JSON.stringify(step));
  };
  // Nothing about a heading takes focus, so a key would land in whatever has it.
  const heading = { role: "heading", name: "Sign in" };
  await refuse({ action: "key", target: heading, key: "x" }, "SecureField");
  await page.focus("#other");
  await refuse({ action: "key", target: heading, key: "x" }, "TargetNotFocused");
  for (const typing of [{ action: "key", key: "x" }, { action: "fill", text: "x" }]) {
    await refuse({ ...typing, target: { label: "Jumpy" } }, "TargetNotFocused");
    await refuse({ ...typing, target: { label: "Sly" } }, "SecureField");
  }
  await refuse({ action: "key", target: { label: "Turning" }, key: "x" }, "SecureField");
  for (const id of ["secret", "other", "jumpy", "sly", "turning"]) assert.equal(await value("#" + id), "", id);

  await batch([{ action: "key", target: { label: "Fine" }, key: "x" }]);
  assert.equal(await value("#fine"), "x");
  // Within a frame, the frame itself must be where the page sends keys.
  const frameId = ((await browser.call({ operation: "frames", pageId })) as any[]).find((frame) => !frame.main).id;
  await page.focus("#other");
  const inside = await batch([{ action: "key", target: { label: "First" }, key: "y" }, { action: "wait", target: { label: "First" }, value: "y" }], { frameId });
  assert.deepEqual([inside.verified, await value("#other")], [true, ""]);
}));

real("page text is matched in the page and only its start is returned", () => withPage("/long", async ({ browser, pageId, batch }) => {
  const page = pageOf(browser, pageId);
  const prototype = Object.getPrototypeOf(await page.$("main"));
  const evaluate = prototype.evaluate;
  let largest = 0;
  prototype.evaluate = async function (...args: unknown[]) {
    const result = await evaluate.apply(this, args);
    largest = Math.max(largest, JSON.stringify(result ?? null).length);
    return result;
  };
  try {
    await batch([
      { action: "click", target: { role: "button", name: "Go" } },
      { action: "fill", target: { label: "First" }, text: "x" },
    ]);
    assert.equal(await page.evaluate("window.reads"), 0);
    const result = await batch([
      { action: "wait", target: { role: "main" }, text: "THE END" },
      { action: "read", target: { role: "main" } },
    ]);
    assert.deepEqual(result.verification.map((each: any) => [each.text.length, each.truncated]), [[500, undefined], [500, true]]);
    const missing = await failure(batch([{ action: "wait", target: { role: "main" }, text: "NOT HERE" }], { timeoutMs: 300 }));
    assert.equal(missing.code, "BatchTimeout");
  } finally { prototype.evaluate = evaluate; }
  assert.ok(largest > 500 && largest < 1_000, `${largest} characters`);
}));

real("a frame removed as time runs out does not cost the other tabs", () => withPage("/framed", async ({ browser, pageId, batch }) => {
  const other = ((await browser.call({ operation: "newTab" })) as any).pageId;
  const frameId = ((await browser.call({ operation: "frames", pageId })) as any[]).find((frame) => !frame.main).id;
  const page = pageOf(browser, pageId), context = page.context(), connect = context.newCDPSession;
  let removed = false;
  context.newCDPSession = async (...args: unknown[]) => {
    await page.evaluate(() => document.querySelector("iframe")!.remove());
    removed = true;
    return connect.apply(context, args);
  };
  const error = await failure(batch([{ action: "click", target: { role: "button", name: "Go" } }], { frameId, timeoutMs: 600 }));
  assert.deepEqual([removed, error.code, error.delivery], [true, "BatchTimeout", "unknown"]);
  assert.deepEqual(((await browser.call({ operation: "tabs" })) as any[]).map((tab) => tab.id), [pageId, other]);
}));

real("losing the display mid-batch keeps its reason", () => withPage("/form", async ({ browser, batch, value }) => {
  let checks = 0;
  // Asked once for the call, then before focusing and filling the first field.
  (browser as any).checkDisplayOwner = async () => {
    if (++checks > 3) throw Object.assign(new Error("This display has a shared controller."), { code: "LeaseConflict", delivery: "notDispatched" });
  };
  const error = await failure(batch([
    { action: "fill", target: { label: "Full name" }, text: "Ada" },
    { action: "fill", target: { label: "Email" }, text: "ada@example.test" },
  ]));
  assert.deepEqual([error.code, error.delivery, error.batch.completed, error.batch.stoppedAt.delivery], ["LeaseConflict", "unknown", 1, "notDispatched"]);
  assert.match(error.message, /shared controller/);
  assert.deepEqual([await value("[name=name]"), await value("[name=email]")], ["Ada", ""]);
}));
