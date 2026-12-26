#!/usr/bin/env bun
/** Records a real walkthrough of a GTK form on a private display (or the display
 * already in DISPLAY when CU_WALKTHROUGH_ATTACH=1) and checks the files it yields. */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { DesktopController } from "../src/desktop/controller.ts";
import { X11Backend } from "../src/desktop/backend.ts";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const attach = process.env.CU_WALKTHROUGH_ATTACH === "1";
const out = resolve(process.env.CU_WALKTHROUGH_OUT ?? (await mkdtemp(join(tmpdir(), "cu-walkthrough-out-"))));
const directory = await mkdtemp(join(tmpdir(), "cu-walkthrough-"));
const children: ChildProcess[] = [];
let controller: DesktopController | undefined;
try {
  let env = process.env;
  if (!attach) {
    const xvfb = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(xvfb);
    const display = await new Promise<string>((done) => xvfb.stdout!.on("data", (b) => done(String(b).trim())));
    env = { ...process.env, DISPLAY: ":" + display };
    children.push(spawn("openbox", [], { env, stdio: "ignore" }));
    await wait(400);
  }
  const events: any[] = [];
  const app = spawn("python3", ["tests/fixtures/linux-form.py"], { env, stdio: ["ignore", "pipe", "ignore"] });
  children.push(app);
  let text = "";
  app.stdout!.on("data", (b) => { text += b; const lines = text.split("\n"); text = lines.pop()!; for (const line of lines) if (line) events.push(JSON.parse(line)); });
  const until = async (test: () => boolean, ms: number) => { const end = performance.now() + ms; while (!test()) { if (performance.now() > end) return false; await wait(10); } return true; };
  assert.ok(await until(() => events.some((e) => e.event === "ready"), 15000), "Fixture did not start");
  const { places, origin } = events.find((e) => e.event === "ready");
  const at = (name: string) => ({ x: places[name][0] + origin[0], y: places[name][1] + origin[1] });
  controller = new DesktopController(new X11Backend(resolve("native/linux/build/cu-x11"), env), randomUUID(), directory);
  await controller.init();
  const grant = controller.authority.issue("agent", ["observe", "input-control", "recording-start", "recording-read", "recording-delete"], 600000);
  const call = (method: string, args: Record<string, unknown> = {}) => controller!.call({ id: randomUUID(), method, generation: controller!.generation, args }, grant) as Promise<any>;
  const lease = await call("acquire", { ttlMs: 60000 });
  const batch = async (actions: unknown[]) => { const seen = await call("observe"); const done = await call("batch", { leaseId: lease.id, observationId: seen.observationId, steps: actions.map((action) => ({ action })) }); assert.equal(done.status, "completed", JSON.stringify(done.stopped)); };
  const started = performance.now();
  const { id } = await call("walkthrough.start", { title: "Sign-up form: fill, submit and drag the card", minChapterMs: 0 });
  await assert.rejects(call("walkthrough.start", { title: "second" }), { code: "lease_conflict", message: /Sign-up form.*walkthrough\.stop/ });
  await call("walkthrough.step", { id, title: "Fill in the name fields" });
  await batch([{ kind: "click", ...at("First name") }, { kind: "text", text: "Ada" }, { kind: "click", ...at("Last name") }, { kind: "text", text: "Lovelace" }]);
  await wait(3000); // The agent thinking. None of this should be in the video.
  await call("walkthrough.step", { id, title: "Enter the email address" });
  await batch([{ kind: "click", ...at("Email") }, { kind: "text", text: "ada@example.test" }]);
  await call("walkthrough.step", { id, title: "Submit the form" });
  await batch([{ kind: "click", ...at("submit") }]);
  const submitted = events.some((e) => e.event === "submit");
  await call("walkthrough.check", { id, passed: submitted, note: "The status line reads Submitted." });
  await wait(3000);
  await call("walkthrough.step", { id, title: "Drag the card onto the drop area" });
  const from = at("source"), to = at("drop");
  await batch([{ kind: "drag", ...from, toX: to.x, toY: to.y }]);
  await call("walkthrough.check", { id, passed: events.some((e) => e.event === "drop"), title: "The drop area received the card" });
  await call("walkthrough.check", { id, passed: false, title: "A check that fails on purpose", note: "Shown so a failure is visible in the player." });
  const real = (performance.now() - started) / 1000;
  const result = await call("walkthrough.stop", { id, directory: out });
  assert.equal(result.state, "completed", result.error);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.chapters.map((c: any) => c.status), ["step", "step", "passed", "step", "passed", "failed"]);
  assert.deepEqual(result.summary, { steps: 6, passed: 2, failed: 1 });
  for (const [i, c] of result.chapters.entries()) {
    assert.ok(c.endSeconds >= c.startSeconds);
    if (i) assert.equal(c.startSeconds, result.chapters[i - 1].endSeconds);
  }
  assert.ok(result.chapters[1].startSeconds > 0.3, "A chapter that follows real activity must start later in the video");
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_chapters", "-show_format", "-show_streams", "-of", "json", result.files.video], { encoding: "utf8" }));
  const seconds = Number(probe.format.duration);
  assert.equal(probe.chapters.length, 6);
  assert.equal(probe.chapters[2].tags.title, "✓ Submit the form");
  assert.equal(probe.format.tags.title, "Sign-up form: fill, submit and drag the card");
  assert.ok(Math.abs(seconds - result.durationSeconds) < 0.5, `duration ${seconds} vs ${result.durationSeconds}`);
  assert.ok(seconds < real - 3, `Five seconds of thinking should be cut: video ${seconds}s, real ${real}s`);
  const page = await readFile(result.files.player, "utf8");
  assert.ok(page.includes("Enter the email address") && page.includes(result.files.video.split("/").pop()));
  assert.ok((await stat(result.files.chapters)).size > 200);
  // Starting again works, and deleting removes every file.
  const again = await call("walkthrough.start", { title: "Second run", idleMs: 0 });
  await wait(400);
  await call("walkthrough.step", { id: again.id, title: "Quick one" });
  const asked = performance.now();
  await call("walkthrough.check", { id: again.id, passed: true, title: "Quick two" });
  const lingered = performance.now() - asked;
  const second = await call("walkthrough.stop", { id: again.id });
  assert.equal(second.state, "completed");
  for (const c of second.chapters) assert.ok(c.endSeconds - c.startSeconds >= 1.4, `Too short to watch: ${JSON.stringify(c)}`);
  assert.ok(lingered < 1200, `The caller waited ${lingered} ms`);
  await call("recording.delete", { id: again.id });
  await assert.rejects(stat(second.files.player));
  console.log(JSON.stringify({ status: "passed", lingerMs: Math.round(lingered), realSeconds: +real.toFixed(1), videoSeconds: +seconds.toFixed(1), sizeKB: Math.round(Number(probe.format.size) / 1024), frame: `${probe.streams[0].width}x${probe.streams[0].height}`, chapters: result.chapters.map((c: any) => `${c.startSeconds.toFixed(1)}s ${c.status} ${c.title}`), files: result.files }, null, 1));
} finally {
  await controller?.close().catch(() => {});
  for (const child of children.reverse()) child.kill("SIGTERM");
  await rm(directory, { recursive: true, force: true });
}
