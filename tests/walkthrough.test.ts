import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chapterMetadata,
  close,
  drawPointer,
  playerPage,
  slug,
  summarize,
  type Chapter,
  type Walkthrough,
} from "../src/desktop/walkthrough.js";
import { letterbox } from "../src/desktop/recording.js";

const chapter = (
  title: string,
  startSeconds: number,
  status: Chapter["status"] = "step",
): Chapter => ({ index: 0, title, startSeconds, endSeconds: 0, status });
const walkthrough = (chapters: Chapter[], title = "Demo"): Walkthrough => ({
  id: "id",
  title,
  state: "completed",
  createdAt: "2026-01-01T00:00:00.000Z",
  durationSeconds: 10,
  width: 640,
  height: 480,
  fps: 12,
  chapters,
  summary: summarize(chapters),
  judgedBy: "agent",
});

test("chapters are contiguous and never pass the end of the video", () => {
  const done = close([chapter("a", 0), chapter("b", 4), chapter("c", 12)], 10);
  assert.deepEqual(
    done.map((c) => [c.index, c.startSeconds, c.endSeconds]),
    [
      [1, 0, 4],
      [2, 4, 10],
      [3, 10, 10],
    ],
  );
});
test("embedded chapters escape titles and never have zero length", () => {
  const text = chapterMetadata(
    walkthrough(close([chapter("a=b\;c#d\ne", 10, "passed")], 10)),
  );
  assert.ok(text.includes("title=✓ a\\=b\\;c\\#d e"));
  assert.ok(text.includes("START=10000\nEND=10001"));
});
test("the player page cannot be broken out of by a title", () => {
  const evil = "</script><img src=x onerror=alert(1)>";
  const page = playerPage(walkthrough([chapter(evil, 0)], evil), '"><b>.mp4');
  assert.ok(!page.includes("<img"));
  assert.equal(page.match(/<\/script>/g)?.length, 1);
  assert.ok(!page.includes('"><b>.mp4'));
});
test("file names stay plain", () => {
  assert.equal(slug("../Sign up: Ünïcode & more!"), "sign-up-n-code-more");
  assert.equal(slug("???"), "walkthrough");
});
test("the pointer is clipped at every edge", () => {
  const blank = Buffer.alloc(40 * 30 * 3, 128);
  for (const [x, y, visible] of [
    [0, 0, true],
    [39, 29, true],
    [-50, -50, false],
    [500, 500, false],
  ] as const) {
    const pixels = Buffer.from(blank);
    drawPointer(pixels, 40, 30, { x, y, clicks: [{ x, y, ageMs: 0 }] });
    assert.equal(!pixels.equals(blank), visible);
  }
});
test("a resized window is fitted into the video's fixed frame", () => {
  const wide = Buffer.alloc(8 * 2 * 3, 200);
  const out = letterbox(wide, 8, 2, 4, 4);
  assert.equal(out.length, 4 * 4 * 3);
  const rows = [0, 1, 2, 3].map((y) => out[(y * 4 + 1) * 3]);
  assert.deepEqual(rows, [0, 200, 0, 0]);
  assert.equal(letterbox(wide, 8, 2, 8, 2), wide);
});
