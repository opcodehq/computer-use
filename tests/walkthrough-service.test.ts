import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { X11Backend } from "../src/desktop/backend.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Recorder } from "../src/desktop/recording.js";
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
  -) echo out_time_us=7500000 ;;
  *.final) cp "\${last%.final}.mp4" "$last" ;;
  *) exec cat ;;
esac
`;
/** One file for all tests: macOS can take seconds to start a script it has not seen before. */
let tools: string, encoderPath: string;
before(async () => {
  tools = await mkdtemp(join(tmpdir(), "cu-encoder-"));
  encoderPath = join(tools, "encoder");
  await writeFile(encoderPath, encoder, { mode: 0o700 });
  await promisify(execFile)(encoderPath, ["-encoders"]);
});
after(() => rm(tools, { recursive: true, force: true }));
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
    ffmpeg = process.env.CU_FFMPEG;
  await mkdir(out);
  process.env.CU_FFMPEG = encoderPath;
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
    if (ffmpeg === undefined) delete process.env.CU_FFMPEG;
    else process.env.CU_FFMPEG = ffmpeg;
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
    for (const [method, args] of [
      ["check", { passed: false }],
      ["step", { title: "Not mine" }],
    ] as const)
      await assert.rejects(
        other.call("walkthrough." + method, { id, ...args }),
        { code: "permission_denied" },
      );
    const ended = await other.call("walkthrough.stop", { id });
    assert.equal(ended.state, "completed");
    assert.doesNotMatch(
      JSON.stringify([refused, ended]),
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
      if (g === grantId && readdirSync(out).length) {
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
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Long one",
      minChapterMs: 0,
    });
    await call("walkthrough.step", { id, title: "Before" });
    await restart();
    const done = await caller().call("walkthrough.stop", { id });
    assert.deepEqual(
      done.chapters.map((c: Reply) => c.title),
      ["Before"],
    );
    assert.ok((await readFile(done.files.video)).length > 0);
  });
});
test("an export that failed can be repeated after a restart, but not once it worked", async () => {
  await service(async ({ restart, out, caller }) => {
    const { id } = await caller().call("walkthrough.start", {
      title: "Retry",
      minChapterMs: 0,
    });
    // A folder with the video's name: the copy cannot be put in place, even by root.
    const inTheWay = join(out, `retry-${id.slice(0, 8)}.mp4`);
    await mkdir(inTheWay);
    await assert.rejects(
      caller().call("walkthrough.stop", { id, directory: out }),
    );
    assert.deepEqual(await readdir(out), [inTheWay.split("/").pop()]);
    await rm(inTheWay, { recursive: true });
    await restart();
    const done = await caller().call("walkthrough.stop", {
      id,
      directory: out,
    });
    assert.equal(done.state, "completed");
    await restart();
    await assert.rejects(caller().call("walkthrough.stop", { id }), {
      code: "not_found",
    });
  });
});
test("a recording cut off by a kill gets its length from the video", async () => {
  await service(async ({ c, caller, restart }) => {
    const { id } = await caller().call("walkthrough.start", {
      title: "Killed",
    });
    const store = c.recorder.directory;
    const early = await readFile(join(store, id + ".json"), "utf8");
    assert.equal(JSON.parse(early).durationSeconds, 0);
    const save = c.close.bind(c);
    c.close = async () => {
      await save();
      await writeFile(join(store, id + ".json"), early); // As a kill leaves it.
    };
    await restart();
    const done = await caller().call("walkthrough.stop", { id });
    assert.equal(done.state, "failed");
    assert.equal(done.durationSeconds, 7.5);
  });
});
test("chapters past the end of a cut-off video end with it", async () => {
  await service(async ({ c, caller, restart }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Killed late",
      minChapterMs: 0,
    });
    await call("walkthrough.step", { id, title: "Lost" });
    const store = c.recorder.directory,
      saved = join(store, id + ".walkthrough.json"),
      early = await readFile(join(store, id + ".json"), "utf8"),
      save = c.close.bind(c);
    c.close = async () => {
      await save();
      await writeFile(join(store, id + ".json"), early);
      const late = JSON.parse(await readFile(saved, "utf8"));
      late.chapters[0].startSeconds = 9;
      await writeFile(saved, JSON.stringify(late));
    };
    await restart();
    const done = await caller().call("walkthrough.stop", { id });
    assert.equal(done.durationSeconds, 7.5);
    assert.equal(done.chapters[0].startSeconds, 7.5);
  });
});
test("a walkthrough that could not be finished is not lost to the next one", async () => {
  await service(async ({ c, caller }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "First",
      minChapterMs: 0,
    });
    await c.recorder.stop(id);
    const page = join(c.recorder.directory, id + ".html");
    await mkdir(page); // Its player page cannot be written.
    await assert.rejects(call("walkthrough.start", { title: "Second" }));
    await rm(page, { recursive: true });
    assert.equal((await call("walkthrough.stop", { id })).title, "First");
  });
});
test("chapters asked for at once still stop at 200, and saves leave no drafts", async () => {
  await service(async ({ c, caller }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", {
      title: "Many",
      minChapterMs: 0,
    });
    for (let i = 0; i < 198; i++)
      await call("walkthrough.step", { id, title: "Step" });
    const tried = await Promise.allSettled(
      [1, 2, 3, 4].map(() => call("walkthrough.step", { id, title: "Last" })),
    );
    assert.equal(tried.filter((t) => t.status === "fulfilled").length, 2);
    const kept = (await readdir(c.recorder.directory)).filter((f) =>
      f.includes(".walkthrough.json"),
    );
    assert.deepEqual(kept, [id + ".walkthrough.json"]);
  });
});
test("an export replaces a readable file instead of writing into it", async () => {
  await service(async ({ out, caller }) => {
    const { call } = caller();
    const { id } = await call("walkthrough.start", { title: "Shared" });
    const path = join(out, `shared-${id.slice(0, 8)}.mp4`);
    await writeFile(path, "", { mode: 0o644 });
    const { open } = await import("node:fs/promises");
    const reader = await open(path, "r");
    try {
      await call("walkthrough.stop", { id, directory: out });
      assert.equal((await reader.stat()).size, 0);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await readdir(out)).length, 3);
    } finally {
      await reader.close();
    }
  });
});
test("an encoder that was missing at first is found once it is there", async () => {
  await service(async ({ c, out }) => {
    const late = join(out, "ffmpeg"),
      recorder = new Recorder(c.recorder.directory, async () => ({}) as any, late);
    assert.equal(await recorder.available(), false);
    await symlink(encoderPath, late);
    assert.equal(await recorder.available(), true);
  });
});
// Longer than the recorder waits for a stuck encoder, so that a stall is reported as one
// instead of as a timeout, after which Bun also fails every test file that follows.
test("a last frame that fails once is tried again, and a lost one is reported", { timeout: 20000 }, async () => {
  for (const forGood of [false, true])
    await service(async ({ screen, caller }) => {
      const { call } = caller();
      const { id } = await call("walkthrough.start", {
        title: "Ending",
        fps: 2,
        minChapterMs: 0,
      });
      await new Promise((done) => setTimeout(done, 100));
      screen.color = 200;
      screen.broken = true;
      if (!forGood) setTimeout(() => (screen.broken = false), 120);
      const done = await call("walkthrough.stop", { id });
      const last = (await readFile(done.files.video)).at(-1);
      assert.equal(last === 200, !forGood);
      assert.equal(done.state, "completed", done.error);
      assert.equal(done.error === undefined, !forGood, done.error);
    });
});
test("losing access while a walkthrough is finished hides its chapters", async () => {
  await service(async ({ c, caller }) => {
    const { call, id: grantId } = caller();
    const { id } = await call("walkthrough.start", { title: "Payroll" });
    const stop = c.recorder.stop.bind(c.recorder);
    c.recorder.stop = async (...args) => {
      c.authority.revoke(grantId);
      return stop(...args);
    };
    const done = await call("walkthrough.stop", { id });
    assert.doesNotMatch(JSON.stringify(done), /Payroll|\.mp4/);
  });
});
