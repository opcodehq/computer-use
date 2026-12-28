#!/usr/bin/env bun
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { X11Session } from "../src/linux/x11-session.ts";
import { parsePPM, samplePPM } from "../src/linux/capture.ts";
const dir = await mkdtemp(join(tmpdir(), "cu-x11-runtime-"));
execFileSync("cc", [
  "tests/fixtures/desktop-scene.c",
  "-lX11",
  "-o",
  join(dir, "scene"),
]);
await writeFile(
  join(dir, "keys.c"),
  "#include <X11/Xlib.h>\n#include <X11/keysym.h>\nint main(){Display*d=XOpenDisplay(0);char keys[32];XQueryKeymap(d,keys);int k=XKeysymToKeycode(d,XK_Shift_L);XCloseDisplay(d);return (keys[k/8]>>(k%8))&1;}",
);
execFileSync("cc", [join(dir, "keys.c"), "-lX11", "-o", join(dir, "keys")]);
const xvfb = spawn(
  process.env.TEST_XVFB ?? "Xvfb",
  ["-displayfd", "1", "-screen", "0", "1280x900x24", "-nolisten", "tcp"],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let session, app;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const number = await new Promise((r, j) => {
    let s = "";
    const t = setTimeout(() => j(Error("Display deadline")), 5000);
    xvfb.once("error", j);
    xvfb.stdout.on("data", (b) => {
      s += b;
      if (s.includes("\n")) {
        clearTimeout(t);
        r(s.trim());
      }
    });
  });
  const env = { ...process.env, DISPLAY: ":" + number };
  app = spawn(join(dir, "scene"), [], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let log = "";
  app.stdout.on("data", (b) => (log += b));
  session = new X11Session(resolve(process.env.TEST_X11_HELPER??"native/linux/build/cu-x11"), env);
  let windows = [];
  for (let i = 0; i < 100; i++) {
    windows = JSON.parse((await session.request(["list"])).toString());
    if (windows.length) break;
    await wait(20);
  }
  assert.ok(windows.length);
  const id = String(windows[0].id);
  const full = await session.request(["frame", "root"]),
    sample = await session.request(["sample", "root"]);
  const line = full.indexOf(10),
    meta = JSON.parse(full.subarray(0, line).toString());
  assert.equal(meta.geometry.width, 1280);
  assert.deepEqual(
    sample.subarray(sample.indexOf(10) + 1),
    samplePPM(full.subarray(line + 1)),
  );
  // A scaled reply leads with the same full-resolution grid, then the smaller image.
  const small = await session.request(["frame", "root", "640"]),
    body = small.subarray(small.indexOf(10) + 1);
  assert.deepEqual(body.subarray(0, 9216), samplePPM(full.subarray(line + 1)));
  const image = parsePPM(body.subarray(9216));
  assert.deepEqual([image.width, image.height], [640, 450]);
  // One refused request must not end the session for everyone after it.
  await assert.rejects(session.request(["frame", "99999999"]), { code: "stale_observation" });
  await assert.rejects(session.request(["key", "root", "NoSuchKey"]), { code: "invalid_request" });
  await session.request(["display"]);
  await session.request(["focus", id]);
  const changes = async () => JSON.parse((await session.request(["changes"])).toString());
  const still = await changes();
  await session.request(["type", id, "Unicode hello 🦊 café", "Control_L+v"]);
  for (let i = 0; i < 100 && !log.includes("Unicode hello 🦊 café"); i++)
    await wait(10);
  assert.ok(log.includes("Unicode hello 🦊 café"), log);
  if (still.supported) {
    await wait(60);
    const changed = await changes();
    assert.ok(changed.count > still.count, "Redrawing must be reported as a change");
    await wait(120);
    assert.ok((await changes()).quietMs >= 100, "A still screen must be reported as quiet");
    // The helper's idle loop reads reports too. It must not swallow the ones that follow.
    for (let round = 0; round < 3; round++) {
      const before = (await changes()).count;
      await session.request(["type", id, "café " + round, "Control_L+v"]);
      await wait(250);
      assert.ok((await changes()).count > before, "Changes must keep being reported, round " + round);
    }
    // A recorder skips captures while the count stands still. A replaced helper saw
    // nothing of the gap, so its first count must never equal the last one.
    const last = (await changes()).count;
    session.interrupt(new Error("replaced"));
    assert.ok((await changes()).count > last, "A new helper must not repeat the count of the old one");
  }
  const beforeKeys=log.length;
  const printable='AZaz09 !@#[]';
  await session.request(["type",id,printable,"Control_L+v"]);
  for(let i=0;i<100;i++) {
    const typed=[...log.slice(beforeKeys).matchAll(/^typed (\d+)$/gm)].map(m=>String.fromCharCode(Number(m[1]))).join('');
    if(typed===printable)break;
    await wait(10);
  }
  assert.equal([...log.slice(beforeKeys).matchAll(/^typed (\d+)$/gm)].map(m=>String.fromCharCode(Number(m[1]))).join(''),printable);
  assert.ok(!log.slice(beforeKeys).includes('text '),'Printable text should not request clipboard contents');
  // A menu inside the window is not in the list, but it covers what is under it.
  const at = JSON.parse((await session.request(["list"])).toString()).find((w) => String(w.id) === id);
  const under = async () => JSON.parse((await session.request(["under", String(at.x + 150), String(at.y + 130)])).toString());
  const plain = await under();
  assert.ok(plain.includes(Number(id)), "The window under a point must be found");
  await session.request(["rightClick", id, "20", "20"]);
  await wait(150);
  assert.equal((await under()).length, plain.length + 1, "An open menu must be found over the window");
  await session.request(["keyDown", "root", "Shift_L"]);
  let down = false;
  try {
    execFileSync(join(dir, "keys"), [], { env });
  } catch (e) {
    assert.equal(e.status, 1);
    down = true;
  }
  assert.ok(down, "Persistent keyDown must remain held");
  // Interrupting one request releases held input and leaves the display usable.
  const abort = new AbortController();
  const drag = session.request(["drag", "root", "600", "600", "700", "700"], abort.signal);
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(drag, { code: "cancelled" });
  await session.request(["display"]);
  execFileSync(join(dir, "keys"), [], { env });
  await session.request(["keyDown", "root", "Shift_L"]);
  session.close();
  await wait(150);
  execFileSync(join(dir, "keys"), [], { env });
  await assert.rejects(session.request(["display"]));
  console.log(
    JSON.stringify({
      status: "passed",
      frameSampleParity: true,
      unicodeClipboard: true,
      printableKeyboard: true,
      heldKeyReleaseOnDisconnect: true,
      noAutomaticReplay: true,
      scaledFrames: true,
      survivesRefusalAndInterruption: true,
      changeReports: still.supported,
    }),
  );
} finally {
  session?.close();
  app?.kill("SIGTERM");
  xvfb.kill("SIGTERM");
  await rm(dir, { recursive: true, force: true });
}
