#!/usr/bin/env bun
/** Times the shared Linux desktop broker on a private Xvfb display: frames, drags and a
 * form filled one action at a time against one batch. A fixture's own log decides what
 * landed. CU_BENCH_ATTACH=1 uses the display already in DISPLAY. CU_BENCH_ROOT points at another checkout, so an older build runs the same work. */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
const root = resolve(process.env.CU_BENCH_ROOT ?? ".");
const helper = resolve(process.env.CU_BENCH_HELPER ?? join(root, "native/linux/build/cu-x11"));
const samples = Number(process.env.CU_BENCH_SAMPLES ?? 5);
const [w, h] = (process.env.CU_BENCH_SIZE ?? "1920x1080").split("x").map(Number) as [number, number];
const { DesktopController } = await import(join(root, "src/desktop/controller.ts"));
const { X11Backend } = await import(join(root, "src/desktop/backend.ts"));
const { methodArguments } = await import(join(root, "src/desktop/protocol.ts"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (v: number[]) => v.length ? Math.round([...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]! * 10) / 10 : null;
const children: ChildProcess[] = [];
const directory = await mkdtemp(join(tmpdir(), "cu-linux-bench-"));
let controller: any;
try {
  let env = process.env;
  if (process.env.CU_BENCH_ATTACH !== "1") {
    const xvfb = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", `${w}x${h}x24`, "-nolisten", "tcp"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(xvfb);
    const display = await new Promise<string>((done) => { let s = ""; xvfb.stdout!.on("data", (b) => { s += b; if (s.includes("\n")) done(s.trim()); }); });
    env = { ...process.env, DISPLAY: ":" + display };
    children.push(spawn("openbox", [], { env, stdio: "ignore" }));
    await wait(400);
  }
  const events: any[] = [];
  const app = spawn("python3", ["tests/fixtures/linux-form.py"], { env, stdio: ["ignore", "pipe", "ignore"] });
  children.push(app);
  let text = "";
  app.stdout!.on("data", (b) => { text += b; const lines = text.split("\n"); text = lines.pop()!; for (const line of lines) if (line) events.push(JSON.parse(line)); });
  const until = async (test: () => boolean, ms = 3000) => { const end = performance.now() + ms; while (!test()) { if (performance.now() > end) return false; await wait(5); } return true; };
  if (!(await until(() => events.some((e) => e.event === "ready"), 15000))) throw Error("Fixture did not start.");
  const { places, origin } = events.find((e) => e.event === "ready");
  const at = (name: string) => ({ x: places[name][0] + origin[0], y: places[name][1] + origin[1] });
  controller = new DesktopController(new X11Backend(helper, env), randomUUID(), directory);
  await controller.init();
  const grant = controller.authority.issue("bench", ["observe", "input-control"], 3600000);
  const call = (method: string, args: Record<string, unknown> = {}) => controller.call({ id: randomUUID(), method, generation: controller.generation, args }, grant, true);
  const lease = async () => (await call("acquire", { ttlMs: 60000 })) as any;
  const modern = "batch" in methodArguments;
  const report: Record<string, unknown> = { size: process.env.CU_BENCH_ATTACH === "1" ? "attached" : `${w}x${h}`, batch: modern };
  const frames = async (args: Record<string, unknown>) => {
    const ms: number[] = [], kb: number[] = [];
    for (let i = 0; i < samples * 2; i++) { await wait(110); const t = performance.now(); const o = await call("observe", args); ms.push(performance.now() - t); kb.push(o.image.base64.length / 1024); }
    return { medianMs: median(ms), medianKB: median(kb) };
  };
  report.frameFullPNG = await frames({});
  if (modern) { report.frameScaledPNG = await frames({ image: { maxEdge: 1280 } }); report.frameScaledJPEG = await frames({ image: { maxEdge: 1280, format: "jpeg" } }).catch((e) => ({ error: e.message })); }
  let held = await lease();
  const leaseId = held.leaseId ?? held.id;
  const act = async (action: unknown) => { const o = await call("observe"); return call("input", { leaseId, observationId: o.observationId, action }); };
  const drag: number[] = []; let dropped = 0;
  for (let i = 0; i < samples; i++) {
    const n = events.filter((e) => e.event === "drop").length, from = at("source"), to = at("drop");
    const o = await call("observe"); const t = performance.now();
    await call("input", { leaseId, observationId: o.observationId, action: { kind: "drag", ...from, toX: to.x, toY: to.y } });
    drag.push(performance.now() - t);
    if (await until(() => events.filter((e) => e.event === "drop").length > n, 1500)) dropped++;
    await call("renew", { leaseId }); await wait(150);
  }
  report.drag = { medianMs: median(drag), landed: `${dropped}/${samples}` };
  const names = ["First name", "Last name", "Email", "Company", "City"], values = ["Ada", "Lovelace", "ada@example.test", "Engines Ltd", "London"];
  const form = async (fill: () => Promise<unknown>) => {
    const ms: number[] = []; let good = 0; const failures: string[] = [];
    for (let i = 0; i < samples; i++) {
      await act({ kind: "click", ...at("clear") }); await wait(150); events.length = 0;
      const t = performance.now();
      try { await fill(); } catch (e) { failures.push((e as Error).message); }
      ms.push(performance.now() - t);
      await until(() => events.some((e) => e.event === "submit"), 1500);
      if (JSON.stringify(events.find((e) => e.event === "submit")?.values) === JSON.stringify(values)) good++;
      await wait(300); await call("renew", { leaseId });
    }
    return { medianMs: median(ms), correct: `${good}/${samples}`, ...(failures.length ? { failures } : {}) };
  };
  const actions = names.flatMap((n, i) => [{ kind: "click", ...at(n) }, { kind: "text", text: values[i] }]).concat([{ kind: "click", ...at("submit") }] as any);
  report.formOneByOne = { ...(await form(async () => { for (const a of actions) await act(a); await call("observe"); })), calls: actions.length * 2 + 1 };
  if (modern) {
    let shown = 0;
    report.formBatch = { ...(await form(async () => { const o = await call("observe"); const done = await call("batch", { leaseId, observationId: o.observationId, steps: actions.map((action) => ({ action })), image: { maxEdge: 1280 } }); if (done.observation && events.some((e) => e.event === "shown")) shown++; })), calls: 2, resultShownBeforeReturn: `${shown}/${samples}` };
  }
  console.log(JSON.stringify(report, null, 1));
} finally {
  await controller?.close?.().catch?.(() => {});
  for (const child of children.reverse()) child.kill("SIGTERM");
  await rm(directory, { recursive: true, force: true });
}
