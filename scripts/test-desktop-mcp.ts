#!/usr/bin/env bun
/** The path an agent takes: the built broker attached to the display in DISPLAY, its MCP
 * tools, a real browser and a recorded walkthrough. The page's own reports decide what
 * landed. Needs firefox-esr (or CU_TEST_BROWSER) and FFmpeg. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cli = resolve("bin/cu.mjs"), display = process.env.DISPLAY!;
const out = process.env.CU_WALKTHROUGH_OUT ?? (await mkdtemp(join(tmpdir(), "cu-mcp-out-")));
const profile = await mkdtemp(join(tmpdir(), "cu-mcp-profile-"));
const page = `<!doctype html><title>Sign up</title><style>body{font:30px sans-serif;max-width:820px;margin:110px auto;background:#f6f5f0}input,select,button{display:block;width:100%;font:inherit;padding:12px;margin:10px 0;box-sizing:border-box}</style>
<h1>Create your account</h1><form><input id=first placeholder="First name"><input id=last placeholder="Last name"><input id=email placeholder=Email><button id=go>Create account</button></form><h2 id=done></h2>
<script>const say=(event,data)=>fetch("/"+event,{method:"POST",body:JSON.stringify(data)});
document.forms[0].onsubmit=e=>{e.preventDefault();const v=["first","last","email"].map(i=>document.getElementById(i).value);setTimeout(()=>{done.textContent="Welcome, "+v[0]+"!";say("submit",v)},250)};
const places=()=>{const p={};for(const e of document.querySelectorAll("input,button")){const r=e.getBoundingClientRect(),d=devicePixelRatio;p[e.id]={x:Math.round((mozInnerScreenX+r.x+r.width/2)*d),y:Math.round((mozInnerScreenY+r.y+r.height/2)*d)}}say("places",p)};setInterval(places,300)</script>`;
const said = new Map<string, any>();
const web = createServer((request, response) => {
  if (request.method !== "POST") return void response.setHeader("content-type", "text/html").end(page);
  let body = ""; request.on("data", (b) => (body += b)).on("end", () => { said.set(request.url!.slice(1), JSON.parse(body)); response.end(); });
});
await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(web.address() as { port: number }).port}/`;
const until = async (test: () => unknown, ms: number) => { const end = performance.now() + ms; while (!test()) { if (performance.now() > end) return false; await wait(20); } return true; };
let browser: ChildProcess | undefined, client: Client | undefined, held: string | undefined, walkthrough: string | undefined;
try {
  const authority = process.env.XAUTHORITY ?? join(homedir(), ".Xauthority");
  execFileSync("node", [cli, "desktop-api", "attach", "--display", display, "--generation", "test-1", "--authority", authority, "--helper", resolve(process.env.CU_BENCH_HELPER ?? "native/linux/build/cu-x11")], { stdio: ["ignore", "ignore", "inherit"], timeout: 30000 });
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: "node", args: [cli, "desktop-api", "mcp", "--display", display], env: process.env as Record<string, string> }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const name of ["observe", "batch", "walkthrough_start", "walkthrough_step", "walkthrough_check", "walkthrough_stop"]) assert.ok(names.includes("computer_" + name), name);
  const timings: Record<string, number> = {};
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const t = performance.now(), result = (await client!.callTool({ name: "computer_" + name, arguments: args })) as any;
    timings[name] = Math.round(performance.now() - t);
    const text = result.content.find((c: any) => c.type === "text")?.text ?? "{}";
    assert.ok(!result.isError, `${name}: ${text}`);
    return { ...JSON.parse(text), picture: result.content.find((c: any) => c.type === "image") };
  };
  browser = spawn(process.env.CU_TEST_BROWSER ?? "firefox-esr", ["--no-remote", "--profile", profile, "--kiosk", url], { stdio: "ignore" });
  assert.ok(await until(() => said.has("places"), 40000), "The page never loaded");
  await wait(2500); // First-run chrome moves the page.
  const at = (id: string) => said.get("places")[id];
  const lease = await call("acquire", { ttlMs: 60000 }), leaseId = lease.leaseId ?? lease.id;
  held = leaseId;
  const act = (action: unknown) => ({ action });
  const run = async (title: string, actions: unknown[]) => {
    await call("walkthrough_step", { id: walkthrough, title });
    const seen = await call("observe", { target: { kind: "display" } });
    assert.ok(seen.picture, "observe returned no picture");
    const done = await call("batch", { leaseId, observationId: seen.observationId, image: { maxEdge: 1280 }, steps: actions.map(act) });
    assert.equal(done.status, "completed", JSON.stringify(done.stopped));
    assert.ok(done.picture, "batch returned no picture");
  };
  walkthrough = (await call("walkthrough_start", { title: "Sign-up page: fill in the form and create an account" })).id;
  await call("walkthrough_step", { id: walkthrough, title: "Open the sign-up page" });
  await run("Enter a first and last name", [{ kind: "click", ...at("first") }, { kind: "text", text: "Ada" }, { kind: "click", ...at("last") }, { kind: "text", text: "Lovelace" }]);
  await run("Enter an email address", [{ kind: "click", ...at("email") }, { kind: "text", text: "ada@example.test" }]);
  await run("Create the account", [{ kind: "click", ...at("go") }]);
  await until(() => said.has("submit"), 3000);
  const passed = JSON.stringify(said.get("submit")) === JSON.stringify(["Ada", "Lovelace", "ada@example.test"]);
  await call("walkthrough_check", { id: walkthrough, passed, title: "Check the page greets Ada by name" });
  const done = await call("walkthrough_stop", { id: walkthrough, directory: out });
  assert.ok(passed, "The page received " + JSON.stringify(said.get("submit")));
  assert.equal(done.state, "completed", done.error);
  assert.deepEqual(done.chapters.map((c: any) => c.status), ["step", "step", "step", "step", "passed"]);
  assert.ok((await readFile(done.files.video)).length > 10000);
  for (const c of done.chapters) assert.ok(c.endSeconds - c.startSeconds >= 1.4, "Too short to watch");
  console.log(JSON.stringify({ status: "passed", videoSeconds: done.durationSeconds, chapters: done.chapters.map((c: any) => `${c.startSeconds.toFixed(1)}s ${c.status} ${c.title}`), callMs: timings, files: done.files }, null, 1));
} finally {
  if (walkthrough) await client?.callTool({ name: "computer_walkthrough_stop", arguments: { id: walkthrough } }).catch(() => {});
  if (held) await client?.callTool({ name: "computer_release", arguments: { leaseId: held } }).catch(() => {});
  await client?.close().catch(() => {});
  browser?.kill("SIGTERM");
  web.close();
  await wait(500);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
