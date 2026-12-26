import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { X11Backend } from "../src/desktop/backend.js";
import { DesktopController } from "../src/desktop/controller.js";
import { scopes } from "../src/desktop/protocol.js";

const width = 320,
  height = 240,
  frameBytes = width * height * 3;
/** A screen of one colour. */
class Screen extends X11Backend {
  color = 10;
  broken = false;
  override async geometry() {
    return { id: 1, x: 0, y: 0, width, height };
  }
  override async state() {
    return { focus: 1, x: 0, y: 0 };
  }
  override async quiet() {
    return { count: this.color, quietMs: 1000 };
  }
  override async capture() {
    if (this.broken) throw new Error("window closed");
    return {
      geometry: await this.geometry(),
      png: Buffer.from("png"),
      ppm: Buffer.concat([
        Buffer.from(`P6\n${width} ${height}\n255\n`),
        Buffer.alloc(frameBytes, this.color),
      ]),
      sample: Buffer.alloc(16, this.color),
    };
  }
}
/** Stands in for ffmpeg and stores the frames as they came, so a test can look at them. */
const encoder = `#!/bin/sh
for last; do :; done
case "$last" in
  -encoders) echo libx264 ;;
  *.final) cp "\${last%.final}.mp4" "$last" ;;
  *) exec cat ;;
esac
`;
type Reply = Record<string, any>;
async function service(
  use: (s: {
    c: DesktopController;
    screen: Screen;
    out: string;
    /** A new caller with these scopes. */
    caller: (allowed?: string[]) => {
      id: string;
      call: (method: string, args?: Reply) => Promise<Reply>;
    };
    restart: () => Promise<DesktopController>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "cu-walkthrough-")),
    store = join(root, "store"),
    out = join(root, "out"),
    before = process.env.CU_FFMPEG;
  await mkdir(out);
  await writeFile(join(root, "encoder"), encoder);
  await chmod(join(root, "encoder"), 0o700);
  process.env.CU_FFMPEG = join(root, "encoder");
  const screen = new Screen("", { DISPLAY: ":9" });
  const open = async () => {
    const c = new DesktopController(screen, randomUUID(), store);
    await c.init();
    return c;
  };
  let c = await open();
  try {
    await use({
      c,
      screen,
      out,
      caller: (allowed = [...scopes]) => {
        const grant = c.authority.issue("agent", allowed as any, 60000);
        return {
          id: grant.id,
          call: (method, args = {}) =>
            c.call(
              { id: randomUUID(), generation: c.generation, method, args },
              grant,
            ) as Promise<Reply>,
        };
      },
      restart: async () => {
        await c.close();
        return (c = await open());
      },
    });
  } finally {
    await c.close();
    if (before === undefined) delete process.env.CU_FFMPEG;
    else process.env.CU_FFMPEG = before;
    await rm(root, { recursive: true, force: true });
  }
}

test("a walkthrough that cannot start leaves no recording behind", async () => {
  await service(async ({ c, screen, caller }) => {
    const { call } = caller();
    const start = c.recorder.start.bind(c.recorder);
    c.recorder.start = async (...args) => {
      const recording = await start(...args);
      screen.broken = true;
      (c as any).frame = undefined;
      return recording;
    };
    await assert.rejects(call("walkthrough.start", { title: "One" }));
    assert.deepEqual(c.recorder.list(), []);
    screen.broken = false;
    c.recorder.start = start;
    const { id } = await call("walkthrough.start", { title: "Two" });
    assert.equal((await call("walkthrough.stop", { id })).state, "completed");
  });
});
test("a late call cannot mark or end the walkthrough that came after", async () => {
  await service(async ({ caller }) => {
    const { call } = caller();
    const first = await call("walkthrough.start", { title: "First" });
    await call("walkthrough.stop", { id: first.id });
    const { id } = await call("walkthrough.start", {
      title: "Second",
      minChapterMs: 0,
    });
    for (const [method, args] of [
      ["step", { title: "Late" }],
      ["check", { passed: false }],
      ["stop", {}],
    ] as const) {
      const late = { id: first.id, ...args };
      await assert.rejects(call("walkthrough." + method, late), {
        code: "not_found",
      });
      await assert.rejects(call("walkthrough." + method, args));
    }
    const { chapter } = await call("walkthrough.step", { id, title: "Save" });
    await call("walkthrough.step", { id, title: "Close" });
    await call("walkthrough.check", { id, chapter, passed: true });
    await assert.rejects(
      call("walkthrough.check", { id, chapter: 9, passed: true }),
      { code: "not_found" },
    );
    const done = await call("walkthrough.stop", { id });
    assert.deepEqual(
      done.chapters.map((c: Reply) => [c.title, c.status]),
      [
        ["Save", "passed"],
        ["Close", "step"],
      ],
    );
  });
});
test("chapters and files are only for the one who started it or may read recordings", async () => {
  await service(async ({ caller }) => {
    const owner = caller(["recording-start"]),
      other = caller(["recording-start"]);
    const begin = () =>
      owner.call("walkthrough.start", { title: "Payroll", minChapterMs: 0 });
    let { id } = await begin();
    await owner.call("walkthrough.step", { id, title: "Open salaries" });
    const refused = await other
      .call("walkthrough.start", { title: "Mine" })
      .catch((e: Error) => e.message);
    assert.ok(String(refused).includes(id));
    const checked = await other.call("walkthrough.check", { id, passed: true });
    const ended = await other.call("walkthrough.stop", { id });
    assert.equal(ended.state, "completed");
    assert.doesNotMatch(
      JSON.stringify([refused, checked, ended]),
      /Payroll|salaries|\.mp4|chapters"/i,
    );
    ({ id } = await begin());
    await owner.call("walkthrough.step", { id, title: "Open salaries" });
    const mine = await owner.call("walkthrough.stop", { id });
    assert.equal(mine.chapters[0].title, "Open salaries");
  });
});
test("withdrawing access while files are copied out leaves none of them", async () => {
  await service(async ({ c, screen, out, caller }) => {
    const { call, id: grantId } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Export",
      fps: 30,
      idleMs: 0,
      minChapterMs: 0,
    });
    await new Promise((done) => setTimeout(done, 300));
    screen.color = 20;
    const valid = c.authority.valid.bind(c.authority);
    let begun = false;
    c.authority.valid = (g) => {
      if (g === grantId && existsSync(out + `/export-${id.slice(0, 8)}.mp4`)) {
        begun = true;
        c.authority.revoke(grantId);
      }
      return valid(g);
    };
    await assert.rejects(call("walkthrough.stop", { id, directory: out }), {
      code: "permission_denied",
    });
    assert.ok(begun, "Access must be withdrawn after copying began");
    assert.deepEqual(await readdir(out), []);
    // Nothing is lost: someone who still has access can finish it.
    const done = await caller().call("walkthrough.stop", {
      id,
      directory: out,
    });
    assert.equal(done.state, "completed");
    assert.equal((await readdir(out)).length, 3);
  });
});
test("the last thing to happen before the end is in the video", async () => {
  await service(async ({ screen, caller }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Ending",
      fps: 2,
      minChapterMs: 0,
    });
    await new Promise((done) => setTimeout(done, 100));
    screen.color = 200;
    const { files } = await call("walkthrough.stop", { id });
    const video = await readFile(files.video);
    assert.equal(video.length % frameBytes, 0);
    assert.equal(video.at(-1), 200);
  });
});
test("a video that broke off is reported as failed, with what was filmed", async () => {
  await service(async ({ c, caller }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Cut short",
      fps: 30,
      idleMs: 0,
    });
    await new Promise((done) => setTimeout(done, 200));
    (c.recorder as any).active.process.kill("SIGKILL");
    const done = await call("walkthrough.stop", { id });
    assert.equal(done.state, "failed");
    assert.ok(done.error);
    assert.ok((await readFile(done.files.video)).length > 0);
    assert.ok((await readFile(done.files.player, "utf8")).includes(done.error));
  });
});
test("a walkthrough left open by a restart can still be finished", async () => {
  await service(async ({ restart, caller }) => {
    const { id } = await caller().call("walkthrough.start", {
      title: "Long one",
      minChapterMs: 0,
    });
    await caller().call("walkthrough.step", { id, title: "Before" });
    await restart();
    const done = await caller().call("walkthrough.stop", { id });
    assert.deepEqual(
      done.chapters.map((c: Reply) => c.title),
      ["Before"],
    );
    assert.ok((await readFile(done.files.video)).length > 0);
  });
});
