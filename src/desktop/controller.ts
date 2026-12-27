import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { Authority, type Grant } from "./authority.js";
import type { DesktopBackend, Geometry } from "./backend.js";
import type { ImageOptions } from "../linux/capture.js";
import { Presence } from "./presence.js";
import {
  Action,
  type BatchStep,
  failure,
  type ImageRequest,
  methodArguments,
  type Observation,
  type Request,
  scopes,
  Target,
} from "./protocol.js";
import { copyWhile, Recorder } from "./recording.js";
import {
  type Chapter,
  chapterMetadata,
  close as closeChapters,
  playerPage,
  rippleMs,
  slug,
  summarize,
  type Walkthrough,
} from "./walkthrough.js";
const run = promisify(execFile);

type Lease = {
  id: string;
  grantId: string;
  participantId?: string;
  subject: string;
  owner: "human" | "agent";
  epoch: number;
  expiresAt: number;
};
type Frame = Awaited<ReturnType<DesktopBackend["capture"]>>;
type Stop = { index: number; code: string; message: string; delivery: string };
/** Which listed window a point lands on. The list runs back to front. */
function windowAt(windows: Geometry[], x: number, y: number) {
  const hit = [...windows]
    .reverse()
    .find(
      (w) => x >= w.x && y >= w.y && x < w.x + w.width && y < w.y + w.height,
    );
  return hit && [hit.id, hit.x, hit.y, hit.width, hit.height].join();
}
export class DesktopController {
  readonly authority: Authority;
  readonly recorder: Recorder;
  readonly presence: Presence;
  private epoch = 1;
  private geometryKey = "";
  private lease?: Lease;
  private fenced = false;
  private closed = false;
  private retryFenceAt = 0;
  private observations = new Map<
    string,
    {
      value: Observation;
      geometry: Geometry;
      focus: number;
      grantId: string;
      at: number;
      epoch: number;
      sample: Buffer;
    }
  >();
  private frame?: { key: string; value: Frame; at: number };
  private captureFlight?: Promise<Frame>;
  private captureKey = "";
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private active?: { abort: AbortController; done: Promise<unknown> };
  private heldKeys = new Set<string>();
  private heldButtons = new Set<number>();
  private cache = new Map<string, { hash: string; result: Promise<unknown> }>();
  private timer: ReturnType<typeof setInterval>;
  private recorderGrant?: string;
  private walkthrough?: Walkthrough;
  private walkthroughGrant?: string;
  private minChapterMs = 0;
  private finishing = false;
  private clicks: { x: number; y: number; at: number }[] = [];
  /** Where to draw the pointer in a recording. Captures do not include it. */
  private async pointer() {
    const now = performance.now();
    this.clicks = this.clicks.filter((c) => now - c.at < rippleMs);
    const { x, y } = await this.backend.state();
    return {
      x,
      y,
      clicks: this.clicks.map((c) => ({ x: c.x, y: c.y, ageMs: now - c.at })),
    };
  }
  /** Replaced whole, so a write that breaks off leaves the last good one. */
  private async saveWalkthrough(walkthrough: Walkthrough) {
    const path = join(this.directory, walkthrough.id + ".walkthrough.json"),
      draft = `${path}.${randomUUID()}`;
    try {
      await writeFile(draft, JSON.stringify(walkthrough, null, 1), {
        flag: "wx",
        mode: 0o600,
      });
      await rename(draft, path);
    } catch (error) {
      await unlink(draft).catch(() => {});
      throw error;
    }
  }
  /** Chapters say what someone was doing: for whoever started it, or may read recordings. */
  private mayReadWalkthrough(g: Grant, admin: boolean) {
    return (
      admin ||
      g.scopes.includes("recording-read") ||
      this.walkthroughGrant === g.id
    );
  }
  /** Exists until the walkthrough's files were handed over. */
  private openMark(id: string) {
    return join(this.directory, id + ".open");
  }
  /** How long a video is, when the service was killed before it wrote that down. */
  private async filmedSeconds(video: string) {
    const { stdout } = await run(
      process.env.CU_FFMPEG ?? "ffmpeg",
      // prettier-ignore
      ["-hide_banner", "-loglevel", "error", "-nostats", "-i", video, "-map", "0:v", "-c", "copy", "-progress", "pipe:1", "-f", "null", "-"],
      { timeout: 30000 },
    );
    const at = [...stdout.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1];
    return Number(at ?? 0) / 1e6;
  }
  /** One left open when the service stopped can still be finished by its id. */
  private async reopenWalkthrough() {
    for (const { id } of this.recorder.list()) {
      if (!(await stat(this.openMark(id)).catch(() => undefined))) continue;
      const saved = await readFile(
        join(this.directory, id + ".walkthrough.json"),
        "utf8",
      )
        .then((data) => JSON.parse(data) as Walkthrough)
        .catch(() => undefined);
      if (saved?.id === id) this.walkthrough = saved;
    }
  }
  private requireWalkthrough(id: string) {
    const walkthrough = this.walkthrough;
    if (walkthrough?.id !== id)
      throw failure(
        "not_found",
        "That walkthrough is not open. Use the id walkthrough.start returned, or start one.",
      );
    const recording = this.recorder.get(walkthrough.id);
    return { walkthrough, recording };
  }
  /** Agents act faster than people can watch, so a short chapter lingers on its result. */
  private async linger(walkthrough: Walkthrough) {
    const current = walkthrough.chapters[walkthrough.chapters.length - 1];
    if (current && this.minChapterMs)
      await this.recorder.hold(
        walkthrough.id,
        current.startSeconds + this.minChapterMs / 1000,
      );
  }
  private async finishWalkthrough(
    id: string,
    directory?: string,
    allowed = () => true,
  ) {
    const { walkthrough } = this.requireWalkthrough(id);
    if (this.finishing)
      throw failure("lease_conflict", "The walkthrough is being finished.");
    this.finishing = true;
    try {
      return await this.publishWalkthrough(walkthrough, directory, allowed);
    } finally {
      this.finishing = false;
    }
  }
  private async publishWalkthrough(
    walkthrough: Walkthrough,
    directory: string | undefined,
    allowed: () => boolean,
  ) {
    if (directory !== undefined) {
      const place = isAbsolute(directory)
        ? await lstat(directory).catch(() => undefined)
        : undefined;
      if (!place?.isDirectory() || place.uid !== process.getuid?.())
        throw failure(
          "invalid_request",
          "directory must be an existing absolute directory owned by this user.",
        );
    }
    await this.recorder.finalFrame(walkthrough.id);
    await this.linger(walkthrough);
    const recording = await this.recorder.stop(walkthrough.id);
    const base = join(this.directory, walkthrough.id),
      video = base + ".mp4",
      filmed = ((await stat(video).catch(() => undefined))?.size ?? 0) > 0;
    // Frames sent to an encoder that was killed may be missing from the video.
    const readable =
      filmed && recording.state === "interrupted"
        ? await this.filmedSeconds(video).catch(() => 0)
        : 0;
    walkthrough.durationSeconds =
      readable ||
      Math.max(
        recording.durationSeconds,
        walkthrough.chapters.at(-1)?.startSeconds ?? 0,
      );
    walkthrough.chapters = closeChapters(
      walkthrough.chapters.map((c) => ({
        ...c,
        startSeconds: Math.min(c.startSeconds, walkthrough.durationSeconds),
      })),
      walkthrough.durationSeconds,
    );
    walkthrough.summary = summarize(walkthrough.chapters);
    // A video that broke off is kept and can be watched, but it is not a completed one.
    const whole = recording.state === "completed" && filmed;
    walkthrough.state = whole ? "completed" : "failed";
    walkthrough.error =
      recording.error ?? (whole ? undefined : "The recording ended early.");
    if (filmed)
      try {
        // Chapters go into the file itself, and it becomes seekable from the start.
        await writeFile(base + ".chapters", chapterMetadata(walkthrough), {
          mode: 0o600,
        });
        await run(
          process.env.CU_FFMPEG ?? "ffmpeg",
          // prettier-ignore
          ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-f", "ffmetadata", "-i", base + ".chapters",
           "-map", "0:v", "-map_metadata", "1", "-map_chapters", "1", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", base + ".final"],
          { timeout: 60000 },
        );
        await chmod(base + ".final", 0o600);
        await rename(base + ".final", video);
      } catch {
        walkthrough.error ??=
          "Chapters could not be written into the video; they are in the JSON and the player.";
        await unlink(base + ".final").catch(() => {});
      } finally {
        await unlink(base + ".chapters").catch(() => {});
      }
    await this.saveWalkthrough(walkthrough);
    await writeFile(
      base + ".html",
      playerPage(walkthrough, walkthrough.id + ".mp4"),
      { mode: 0o600 },
    );
    let files = {
      video,
      chapters: base + ".walkthrough.json",
      player: base + ".html",
    };
    if (directory !== undefined) {
      const name = `${slug(walkthrough.title)}-${walkthrough.id.slice(0, 8)}`,
        out = join(directory, name);
      const copies = {
        video: out + ".mp4",
        chapters: out + ".json",
        player: out + ".html",
      };
      const check = () => {
        if (!allowed())
          throw failure("permission_denied", "Recording authority changed.");
      };
      // Written under new private names first, so nobody can have the file open already.
      // The grant may be withdrawn at any point here. Then nothing is left behind.
      const draft = join(directory, `.${name}-${randomUUID()}`),
        page = draft + ".page",
        made: string[] = [];
      const make = async (path: string, write: () => Promise<void>) => {
        made.push(path);
        await write();
        check();
      };
      const settle = async (from: string, to: string) => {
        await rename(from, to);
        made.push(to);
        check();
      };
      try {
        check();
        await make(draft, () => copyWhile(allowed, video, draft));
        await make(draft + ".json", () =>
          copyWhile(allowed, files.chapters, draft + ".json"),
        );
        await make(page, () =>
          writeFile(page, playerPage(walkthrough, name + ".mp4"), {
            flag: "wx",
            mode: 0o600,
          }),
        );
        await settle(draft, copies.video);
        await settle(draft + ".json", copies.chapters);
        await settle(page, copies.player);
      } catch (error) {
        for (const path of made) await unlink(path).catch(() => {});
        throw error;
      }
      files = copies;
    }
    // Kept until here, so a stop that could not write its files can be repeated.
    await unlink(this.openMark(walkthrough.id)).catch(() => {});
    this.walkthrough = undefined;
    this.walkthroughGrant = undefined;
    return { ...walkthrough, files };
  }
  constructor(
    readonly backend: DesktopBackend,
    generation: string,
    private directory: string,
  ) {
    this.authority = new Authority(generation);
    this.presence = new Presence(this.authority);
    this.recorder = new Recorder(directory, (t) => {
      // Recording wants each frame fresh, and only its pixels.
      if (this.frame && performance.now() - this.frame.at > 30)
        this.frame = undefined;
      return this.capture(t, { format: "raw" });
    });
    this.timer = setInterval(() => {
      this.presence.sweep();
      if (this.fenced && !this.fenceTask && Date.now() >= this.retryFenceAt)
        void this.fence().catch(() => {});
      if (
        this.lease &&
        (this.lease.expiresAt <= Date.now() ||
          !this.authority.valid(this.lease.grantId) ||
          (this.lease.participantId !== undefined &&
            !this.presence.has(this.lease.participantId)))
      )
        void this.fence().catch(() => {});
      if (this.recorderGrant && !this.authority.valid(this.recorderGrant)) {
        this.recorderGrant = undefined;
        void this.recorder.fence().catch(() => {});
      }
    }, 100);
    this.timer.unref();
  }
  get generation() {
    return this.authority.generation;
  }
  async init() {
    await this.recorder.init();
    await this.reopenWalkthrough();
    try {
      const held = JSON.parse(
        await readFile(join(this.directory, "held-input.json"), "utf8"),
      );
      for (const key of z
        .array(
          z
            .string()
            .regex(/^[a-zA-Z0-9_]+$/)
            .max(100),
        )
        .max(256)
        .parse(held.keys))
        this.heldKeys.add(key);
      for (const button of z
        .array(z.number().int().min(1).max(3))
        .max(3)
        .parse(held.buttons))
        this.heldButtons.add(button);
      await this.fence();
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
    await this.capture({ kind: "display" });
  }
  private async persistHeld() {
    const path = join(this.directory, "held-input.json");
    await writeFile(
      path + ".tmp",
      JSON.stringify({
        keys: [...this.heldKeys],
        buttons: [...this.heldButtons],
      }),
      { mode: 0o600 },
    );
    await rename(path + ".tmp", path);
  }

  async capture(target: Target, image?: ImageOptions): Promise<Frame> {
    const key = JSON.stringify(image ? { target, image } : target);
    if (this.frame?.key === key && performance.now() - this.frame.at < 100)
      return this.frame.value;
    if (this.captureFlight) {
      if (this.captureKey === key) return this.captureFlight;
      // Someone else's failed capture is not this one's.
      await this.captureFlight.catch(() => {});
      return this.capture(target, image);
    }
    this.captureKey = key;
    const task = this.backend.capture(target, image);
    this.captureFlight = task;
    try {
      const value = await task;
      const geometryKey = JSON.stringify(
        value.displayGeometry ??
          (await this.backend.geometry({ kind: "display" })),
      );
      if (this.geometryKey && geometryKey !== this.geometryKey) {
        this.epoch++;
        this.observations.clear();
      }
      this.geometryKey = geometryKey;
      this.frame = { key, value, at: performance.now() };
      return value;
    } finally {
      if (this.captureFlight === task) this.captureFlight = undefined;
    }
  }
  /** Waits until the screen stops changing. `before` is the change count from
   * just before the action; an app that never answers costs only `first`. */
  private async settle(
    before: number | undefined,
    wait: { quiet: number; first: number; most: number },
    signal?: AbortSignal,
  ) {
    const started = performance.now(),
      elapsed = () => performance.now() - started;
    if (wait.most <= 0) return;
    while (elapsed() < wait.most) {
      signal?.throwIfAborted();
      const now =
        before === undefined ? undefined : await this.backend.quiet?.();
      if (!now) {
        // Without change reports this is only a pause, not a readiness signal.
        await new Promise((r) => setTimeout(r, Math.min(wait.most, 150)));
        return;
      }
      if (
        now.count !== before
          ? now.quietMs >= wait.quiet
          : elapsed() >= wait.first
      )
        return;
      await new Promise((r) => setTimeout(r, 12));
    }
  }
  async observe(
    grant: Grant,
    target: Target,
    image?: ImageRequest,
  ): Promise<Observation> {
    const {
      png,
      mimeType,
      image: delivered,
      geometry,
      sample,
      focus: capturedFocus,
    } = await this.capture(target, image);
    const size = delivered ?? geometry;
    const focus = capturedFocus ?? (await this.backend.state()).focus;
    const value: Observation = {
      observationId: randomUUID(),
      runtimeGeneration: this.generation,
      displayId: this.backend.env.DISPLAY ?? "unknown",
      displayEpoch: this.epoch,
      target,
      capturedAt: new Date().toISOString(),
      capturedMonotonicMs: performance.now(),
      image: {
        mimeType: mimeType ?? "image/png",
        width: size.width,
        height: size.height,
        base64: png.toString("base64"),
      },
      desktopBounds: {
        x: geometry.x,
        y: geometry.y,
        width: geometry.width,
        height: geometry.height,
      },
      imageToDesktop: {
        scaleX: geometry.width / size.width,
        scaleY: geometry.height / size.height,
        offsetX: geometry.x,
        offsetY: geometry.y,
      },
      warnings: ["Raw pixels; no detector or accessibility enrichment."],
    };
    this.observations.set(value.observationId, {
      value: { ...value, image: { ...value.image, base64: "" } },
      geometry,
      focus,
      grantId: grant.id,
      at: performance.now(),
      epoch: this.epoch,
      sample,
    });
    // Bound each credential independently so one fast viewer cannot evict every
    // other participant's observation before their input reaches the broker.
    let grantCount = 0;
    for (const record of this.observations.values())
      if (record.grantId === grant.id) grantCount++;
    for (const [id, record] of this.observations) {
      if (
        performance.now() - record.at > 30000 ||
        (record.grantId === grant.id && grantCount > 8)
      ) {
        this.observations.delete(id);
        if (record.grantId === grant.id) grantCount--;
      }
    }
    while (this.observations.size > 512)
      this.observations.delete(this.observations.keys().next().value!);
    return value;
  }
  private fenceTask?: Promise<void>;
  async fence() {
    if (this.fenceTask) return this.fenceTask;
    this.fenced = true;
    this.retryFenceAt = Date.now() + 1000;
    this.epoch++;
    this.lease = undefined;
    this.observations.clear();
    this.active?.abort.abort();
    const task = (async () => {
      await this.active?.done.catch(() => {});
      const abort = new AbortController();
      const deadline = setTimeout(() => abort.abort(), 10000);
      try {
        for (const key of this.heldKeys) {
          if (abort.signal.aborted) break;
          try {
            await this.backend.input(
              { kind: "display" },
              { kind: "keyUp", key },
              abort.signal,
            );
            this.heldKeys.delete(key);
          } catch {
            /* Preserve failed releases in the recovery journal. */
          }
        }
        for (const button of this.heldButtons) {
          if (abort.signal.aborted) break;
          try {
            await this.backend.input(
              { kind: "display" },
              { kind: "buttonUp", button },
              abort.signal,
            );
            this.heldButtons.delete(button);
          } catch {
            /* Preserve failed releases in the recovery journal. */
          }
        }
        await this.persistHeld();
        if (this.heldKeys.size || this.heldButtons.size)
          throw failure(
            "input_cleanup_failed",
            "Held input could not be released. Control remains blocked until cleanup or service recovery succeeds.",
            "unknown",
          );
        this.fenced = false;
      } finally {
        clearTimeout(deadline);
      }
    })();
    this.fenceTask = task;
    try {
      await task;
    } finally {
      this.fenceTask = undefined;
    }
  }
  private requireLease(grant: Grant, id: unknown) {
    if (
      this.closed ||
      this.fenced ||
      !this.lease ||
      this.lease.id !== id ||
      this.lease.grantId !== grant.id ||
      !this.authority.valid(grant.id) ||
      this.lease.expiresAt <= Date.now() ||
      (this.lease.participantId !== undefined &&
        !this.presence.has(this.lease.participantId))
    )
      throw failure(
        "lease_revoked",
        "Acquire control and observe fresh state.",
      );
    return this.lease;
  }
  async action(grant: Grant, args: Record<string, unknown>) {
    const lease = this.requireLease(grant, args.leaseId);
    const admitted = lease.epoch;
    let action = Action.parse(args.action);
    const batch = args.batch as BatchStep[] | undefined;
    const sequence =
      batch?.map((step) => step.action) ??
      (args.sequenceActions as Action[] | undefined);
    const observationId = z.string().parse(args.observationId);
    if (this.queued >= 16) throw failure("overloaded", "Input queue is full.");
    this.queued++;
    const job = this.tail
      .catch(() => {})
      .then(async () => {
        this.authority.valid(grant.id) ||
          (() => {
            throw failure(
              "permission_denied",
              "Credential expired or revoked.",
            );
          })();
        const currentLease = this.requireLease(grant, args.leaseId);
        if (currentLease.epoch !== admitted)
          throw failure("lease_revoked", "Control changed before delivery.");
        const record = this.observations.get(observationId);
        if (
          !record ||
          record.grantId !== grant.id ||
          record.epoch !== this.epoch ||
          performance.now() - record.at > 30000
        )
          throw failure(
            "stale_observation",
            "Observe again with the current grant and lease.",
          );
        const validation = this.backend.validate
          ? await this.backend.validate(record.value.target)
          : undefined;
        const geometry =
          validation?.geometry ??
          (await this.backend.geometry(record.value.target));
        if (JSON.stringify(geometry) !== JSON.stringify(record.geometry))
          throw failure("stale_observation", "Target geometry changed.");
        this.frame = undefined;
        const fresh = validation ?? (await this.capture(record.value.target));
        if (
          validation &&
          JSON.stringify(validation.displayGeometry) !== this.geometryKey
        ) {
          this.epoch++;
          this.observations.clear();
          throw failure(
            "stale_observation",
            "Display geometry changed. Observe again.",
          );
        }
        let difference = 0;
        for (let i = 0; i < record.sample.length; i++)
          difference += Math.abs(record.sample[i]! - fresh.sample[i]!);
        if (difference / record.sample.length > 8)
          throw failure(
            "stale_observation",
            "Screen changed substantially. Observe again.",
          );
        if (
          (validation?.focus ?? (await this.backend.state()).focus) !==
          record.focus
        )
          throw failure(
            "stale_observation",
            "Keyboard focus changed. Observe again.",
          );
        const { width, height } = record.value.image,
          { scaleX, scaleY } = record.value.imageToDesktop;
        // Points arrive in the delivered image and leave in the target's own pixels.
        const place = (x: number, y: number) => {
          if (x < 0 || y < 0 || x >= width || y >= height)
            throw failure(
              "invalid_coordinates",
              "Coordinates must be inside the delivered image.",
            );
          return [
            scaleX === 1 ? x : Math.floor((Math.floor(x) + 0.5) * scaleX),
            scaleY === 1 ? y : Math.floor((Math.floor(y) + 0.5) * scaleY),
          ] as const;
        };
        const placed = (sequence ?? [action]).map((a) => {
          if (!("x" in a)) return a;
          const [x, y] = place(a.x, a.y);
          if (a.kind !== "drag") return { ...a, x, y };
          const [toX, toY] = place(a.toX, a.toY);
          return { ...a, x, y, toX, toY };
        });
        const actions = await Promise.all(
          placed.map((a) => this.backend.prepareAction(a)),
        );
        // Recheck after asynchronous preparation: takeover may have fenced this call.
        this.requireLease(grant, args.leaseId);
        if (admitted !== this.epoch)
          throw failure(
            "lease_revoked",
            "Input was cancelled before dispatch.",
          );
        this.observations.delete(observationId);
        const abort = new AbortController();
        let finish!: () => void;
        const done = new Promise<void>((resolve) => (finish = resolve));
        this.active = { abort, done };
        const deadline = setTimeout(
          () => abort.abort(),
          Math.max(
            1,
            Math.min(
              batch ? 60000 : 10000,
              currentLease.expiresAt - Date.now(),
            ),
          ),
        );
        const steps: { index: number; delivery: string }[] = [];
        let sequenceFocusWindow: number | undefined;
        // Refused before anything was sent, so control and state are still sound.
        let refused = false;
        const origin = record.value.imageToDesktop;
        let layout: Geometry[] = [];
        const beneath = new Map<string, string>();
        const ends = (step: Action) =>
          "x" in step
            ? [
                [step.x, step.y] as const,
                ...(step.kind === "drag"
                  ? [[step.toX, step.toY] as const]
                  : []),
              ].map(
                ([x, y]) => [x + origin.offsetX, y + origin.offsetY] as const,
              )
            : [];
        const under = async (x: number, y: number) =>
          (await this.backend.under?.(x, y))?.join() ?? "";
        try {
          if (batch)
            try {
              layout = await this.backend.windows();
              for (const at of actions.slice(1).flatMap(ends))
                beneath.set(at.join(), await under(...at));
            } catch {
              refused = true;
              throw failure(
                "stale_observation",
                "The windows changed while the batch was starting. Observe again.",
              );
            }
          if (sequence) {
            const state = await this.backend.state();
            if (state.focus !== record.focus)
              throw failure(
                "stale_observation",
                "Focus changed before text entry.",
              );
            sequenceFocusWindow =
              record.value.target.kind === "window"
                ? record.value.target.id
                : (state.focusWindow ?? state.focus);
          }
          for (const [index, prepared] of actions.entries()) {
            // An earlier step may have moved the keyboard to an app that pastes differently.
            const step =
              batch && index > 0 && prepared.kind === "text"
                ? await this.backend.prepareAction(placed[index]!)
                : prepared;
            this.requireLease(grant, args.leaseId);
            if (admitted !== this.epoch)
              throw failure("lease_revoked", "Sequence control changed.");
            abort.signal.throwIfAborted();
            const before = batch
              ? (await this.backend.quiet?.())?.count
              : undefined;
            if (batch && index > 0) {
              const stop = (message: string) => {
                refused = true;
                return failure("stale_observation", message);
              };
              if ("x" in step) {
                // The model chose this point from the first picture. It must still land on the same window.
                const now = await this.backend.windows();
                for (const at of ends(step)) {
                  if (
                    windowAt(now, ...at) !== windowAt(layout, ...at) ||
                    (await under(...at)) !== beneath.get(at.join())
                  )
                    throw stop(
                      "A window opened, closed or moved over the next point.",
                    );
                }
              } else {
                const state = await this.backend.state();
                if ((state.focusWindow ?? state.focus) !== sequenceFocusWindow)
                  throw stop("The keyboard moved to another window.");
              }
              this.requireLease(grant, args.leaseId);
              abort.signal.throwIfAborted();
            } else if (sequence && index > 0) {
              // Chromium/Firefox handle address-field focus asynchronously. This
              // bounded dispatch cadence is not an application-ready assertion.
              if (index === 1)
                await new Promise((resolve) => setTimeout(resolve, 50));
              abort.signal.throwIfAborted();
              const state = await this.backend.state();
              if ((state.focusWindow ?? state.focus) !== sequenceFocusWindow)
                throw failure(
                  "stale_observation",
                  "Focus left the authorized window during text entry.",
                );
              const nextGeometry = await this.backend.geometry(
                record.value.target,
              );
              if (
                ["id", "x", "y", "width", "height"].some(
                  (k) =>
                    nextGeometry[k as keyof Geometry] !==
                    record.geometry[k as keyof Geometry],
                )
              )
                throw failure(
                  "stale_observation",
                  "Geometry changed during text entry.",
                );
              this.requireLease(grant, args.leaseId);
              abort.signal.throwIfAborted();
            }
            action = step;
            const previouslyHeldKeys = new Set(this.heldKeys);
            const previouslyHeldButtons = new Set(this.heldButtons);
            if (action.kind === "keyDown") this.heldKeys.add(action.key);
            if (action.kind === "buttonDown")
              this.heldButtons.add(action.button);
            const transientButtons = ["click", "doubleClick", "drag"].includes(
              action.kind,
            )
              ? [1]
              : action.kind === "rightClick"
                ? [3]
                : [];
            const transientKeys =
              action.kind === "key"
                ? action.key.split("+")
                : action.kind === "text"
                  ? (action.pasteKey ?? "Control+v").split("+")
                  : [];
            for (const button of transientButtons) this.heldButtons.add(button);
            for (const key of transientKeys) this.heldKeys.add(key);
            try {
              await this.persistHeld();
              await this.backend.input(
                record.value.target,
                action,
                abort.signal,
              );
              for (const button of transientButtons)
                if (!previouslyHeldButtons.has(button))
                  this.heldButtons.delete(button);
              for (const key of transientKeys)
                if (!previouslyHeldKeys.has(key)) this.heldKeys.delete(key);
              if (action.kind === "keyUp") this.heldKeys.delete(action.key);
              if (action.kind === "buttonUp")
                this.heldButtons.delete(action.button);
              await this.persistHeld();
              if ("x" in action && action.kind !== "hover") {
                const end =
                  action.kind === "drag"
                    ? [action.toX, action.toY]
                    : [action.x, action.y];
                this.clicks.push({
                  x: end[0]! + record.geometry.x,
                  y: end[1]! + record.geometry.y,
                  at: performance.now(),
                });
              }
              steps.push({ index, delivery: "dispatchedUnverified" });
            } catch (error) {
              const known = error as { code?: string; delivery?: string };
              if (
                known.delivery === "notDispatched" &&
                ["stale_observation", "invalid_request"].includes(
                  known.code ?? "",
                )
              ) {
                refused = true;
                this.heldKeys = previouslyHeldKeys;
                this.heldButtons = previouslyHeldButtons;
                await this.persistHeld();
                throw error;
              }
              throw failure(
                "outcome_unknown",
                "Input may have been delivered. Observe before deciding what to do; do not replay automatically.",
                "unknown",
              );
            } finally {
              this.frame = undefined;
            }
            if (batch) {
              const last = index === actions.length - 1,
                most = batch[index]!.settleMs;
              // The app reads typing and the next step in order, so plain text needs no
              // wait. A line break may submit something, and does.
              const typed = step.kind === "text" && !/[\r\n]/.test(step.text);
              await this.settle(
                before,
                last
                  ? { quiet: 250, first: 400, most: most ?? 3000 }
                  : { quiet: 40, first: 40, most: most ?? (typed ? 0 : 1000) },
                abort.signal,
              );
              // A click may hand the keyboard to the window it landed on.
              if ("x" in step && !last) {
                const state = await this.backend.state(),
                  owner = state.focusWindow ?? state.focus;
                // Who was there when the click was sent, not what it opened.
                const clicked = windowAt(layout, ...ends(step)[0]!);
                if (clicked?.split(",")[0] === String(owner))
                  sequenceFocusWindow = owner;
              }
            }
          }
          return {
            delivery: "dispatchedUnverified",
            steps: sequence ? steps : undefined,
            next: "Observe to verify application outcome.",
          };
        } catch (error) {
          if (sequence)
            Object.assign(error as Error, {
              steps,
              failedStep: steps.length,
              failedStepDelivery:
                (error as { delivery?: string }).delivery ?? "unknown",
              ...(steps.length ? { delivery: "unknown" } : {}),
            });
          throw error;
        } finally {
          clearTimeout(deadline);
          finish();
          this.active = undefined;
          this.frame = undefined;
          if (
            abort.signal.aborted ||
            (steps.length !== actions.length &&
              !(refused && (batch || !sequence)))
          )
            await this.fence().catch(() => {});
        }
      })
      .finally(() => this.queued--);
    this.tail = job;
    return job;
  }
  async call(request: Request, grant: Grant, admin = false): Promise<unknown> {
    if (this.closed)
      throw failure("service_closed", "Desktop service is closing.");
    if (request.generation !== this.generation)
      throw failure("generation_mismatch", "Host rebind required.");
    if (!admin && !this.authority.valid(grant.id))
      throw failure("permission_denied", "Credential expired or revoked.");
    const methods: Record<string, (typeof scopes)[number]> = {
      health: "observe",
      apps: "observe",
      windows: "observe",
      observe: "observe",
      state: "viewer-read",
      "presence.list": "viewer-read",
      "presence.join": "presence",
      "presence.update": "presence",
      "presence.leave": "presence",
      acquire: "input-control",
      renew: "input-control",
      release: "input-control",
      takeover: "input-control",
      input: "input-control",
      sequence: "input-control",
      batch: "input-control",
      resize: "input-control",
      stop: "input-control",
      "recording.start": "recording-start",
      "recording.pause": "recording-start",
      "recording.resume": "recording-start",
      "recording.stop": "recording-start",
      "recording.list": "recording-read",
      "recording.delete": "recording-delete",
      "walkthrough.start": "recording-start",
      "walkthrough.step": "recording-start",
      "walkthrough.check": "recording-start",
      "walkthrough.stop": "recording-start",
    };
    const scope = methods[request.method];
    if (scope && !grant.scopes.includes(scope))
      throw failure("permission_denied", "Required scope: " + scope);
    if (!scope && !admin)
      throw failure("permission_denied", "Host authority required.");
    if (
      [
        "observe",
        "health",
        "state",
        "presence.list",
        "presence.update",
        "windows",
        "apps",
        "recording.list",
      ].includes(request.method)
    )
      return this.run(request, grant, admin);
    const key = grant.id + ":" + request.id,
      hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const previous = this.cache.get(key);
    if (previous) {
      if (previous.hash !== hash)
        throw failure(
          "invalid_request",
          "Request ID reused with different content.",
        );
      return previous.result;
    }
    const result = this.run(request, grant, admin);
    this.cache.set(key, { hash, result });
    if (request.method === "batch" || request.method === "sequence")
      // A repeated request gets its receipt back, not another copy of the pixels.
      void result
        .then((value) => {
          const { observation, ...receipt } = value as Record<string, unknown>;
          if (observation && this.cache.has(key))
            this.cache.set(key, {
              hash,
              result: Promise.resolve({
                ...receipt,
                observationError:
                  "This request already ran. Observe again for the current screen.",
              }),
            });
        })
        .catch(() => {});
    while (this.cache.size > 512)
      this.cache.delete(this.cache.keys().next().value!);
    return result;
  }
  private async run(r: Request, g: Grant, admin: boolean): Promise<unknown> {
    const schema = methodArguments[r.method as keyof typeof methodArguments];
    const a: Record<string, unknown> = schema ? schema.parse(r.args) : r.args;
    switch (r.method) {
      case "health": {
        const frame = await this.capture({ kind: "display" });
        return {
          protocol: 1,
          displayId: this.backend.env.DISPLAY ?? "unknown",
          generation: this.generation,
          displayEpoch: this.epoch,
          backend: this.backend.capabilities?.backend ?? "x11",
          mode: "attach",
          geometry: frame.geometry,
          rawCapture: true,
          perception: false,
          recording: await this.recorder.available(),
          input: true,
          multiplayer: {
            presence: true,
            cursorSpace: "normalized-target",
            maxParticipants: 64,
            heartbeatMs: 5000,
            participantTtlMs: 15000,
            inputOwners: 1,
          },
          resize: this.backend.capabilities?.resize ?? "randr-dependent",
          coordinateSpace: "image-pixels",
          limitations: this.backend.capabilities?.limitations ?? [
            "No Wayland, audio or synchronized multi-monitor.",
            "External X clients bypass application arbitration.",
          ],
        };
      }
      case "apps":
        return (await this.backend.apps()).map(({ id, name }) => ({
          id,
          name,
        }));
      case "windows":
        return this.backend.windows();
      case "observe":
        return this.observe(
          g,
          Target.parse(a.target ?? { kind: "display" }),
          a.image as ImageRequest | undefined,
        );
      case "presence.join":
        return this.presence.join(
          g,
          a.name as string | undefined,
          a.role as "human" | "agent",
        );
      case "presence.update":
        return this.presence.update(
          g,
          a.participantId as string,
          a.cursor as { x: number; y: number } | null | undefined,
        );
      case "presence.leave": {
        const id = a.participantId as string;
        this.presence.leave(g, id);
        if (this.lease?.participantId === id) await this.fence();
        return { left: true };
      }
      case "presence.list":
        return this.multiplayerState();
      case "state":
        return {
          ...this.multiplayerState(),
          lease: this.controllerState(),
          displayEpoch: this.epoch,
          recordings: this.recorder
            .list()
            .map(({ id, state }) => ({ id, state })),
        };
      case "acquire":
      case "takeover": {
        const participantId = a.participantId as string | undefined;
        if (participantId) this.presence.require(g, participantId);
        if (this.fenced)
          throw failure("lease_conflict", "Control transition is in progress.");
        if (
          this.lease &&
          r.method === "acquire" &&
          this.lease.expiresAt > Date.now()
        )
          throw failure("lease_conflict", "Display already has a controller.");
        await this.fence();
        if (this.closed || (!this.authority.valid(g.id) && !admin))
          throw failure(
            "permission_denied",
            "Credential expired during takeover.",
          );
        if (participantId) this.presence.require(g, participantId);
        this.lease = {
          participantId,
          id: randomUUID(),
          grantId: g.id,
          subject: g.subject,
          owner: r.method === "takeover" ? "human" : "agent",
          epoch: this.epoch,
          expiresAt: Math.min(
            g.expiresAt,
            Date.now() +
              z
                .number()
                .int()
                .min(1000)
                .max(60000)
                .parse(a.ttlMs ?? 30000),
          ),
        };
        return { ...this.lease };
      }
      case "renew": {
        const lease = this.requireLease(g, a.leaseId);
        lease.expiresAt = Math.min(g.expiresAt, Date.now() + 30000);
        return { ...lease };
      }
      case "release":
        this.requireLease(g, a.leaseId);
        await this.fence();
        return { released: true };
      case "stop":
        await this.fence();
        return { stopped: true };
      case "sequence": {
        if (this.backend.env.DISPLAY === "macos")
          throw failure(
            "unsupported",
            "Text-entry sequences currently require Linux X11.",
          );
        const sequenceActions: Action[] = [
          {
            kind: "key",
            key: a.field === "addressBar" ? "Control+l" : "Control+a",
          },
          { kind: "text", text: a.text as string, pasteKey: "Control+v" },
          ...(a.submit ? [{ kind: "key" as const, key: "Enter" }] : []),
        ];
        const target = this.observations.get(a.observationId as string)?.value
          .target;
        const result = await this.action(g, {
          ...a,
          action: sequenceActions[0],
          sequenceActions,
        });
        if (!a.finalObservation) return result;
        try {
          return {
            ...result,
            observation: await this.observe(g, target ?? { kind: "display" }),
          };
        } catch {
          return {
            ...result,
            observationError:
              "Final capture failed; observe again before continuing.",
          };
        }
      }
      case "batch": {
        if (this.backend.env.DISPLAY === "macos")
          throw failure(
            "unsupported",
            "Shared-display batches currently require Linux X11. Use desktop_batch on this Mac.",
          );
        const steps = a.steps as BatchStep[];
        const target = this.observations.get(a.observationId as string)?.value
          .target;
        let stopped: Stop | undefined,
          completed = steps.length;
        try {
          await this.action(g, {
            ...a,
            action: steps[0]!.action,
            batch: steps,
          });
        } catch (error) {
          const e = error as Error & {
            code?: string;
            steps?: unknown[];
            failedStepDelivery?: string;
          };
          // Nothing was sent: this is an ordinary refusal.
          if (!e.steps?.length && e.failedStepDelivery !== "unknown") throw e;
          completed = e.steps?.length ?? 0;
          stopped = {
            index: completed,
            code: e.code ?? "outcome_unknown",
            message: e.message,
            delivery: e.failedStepDelivery ?? "unknown",
          };
        }
        const held = this.lease?.id === a.leaseId;
        const result = {
          status: stopped ? "stopped" : "completed",
          completed,
          total: steps.length,
          ...(stopped ? { stopped } : {}),
          next: !stopped
            ? "Check the observation for the result."
            : (completed === steps.length
                ? "Every step was sent, then control was interrupted."
                : stopped.delivery === "notDispatched"
                  ? `Step ${completed} was not sent. Continue from it using the new observation.`
                  : `Step ${completed} may or may not have taken effect. Check the new observation first.`) +
              " Never replay the batch." +
              (held ? "" : " Control ended; acquire it again before acting."),
        };
        // The caller may have lost access while the steps ran, or during the capture.
        const allowed = () => admin || this.authority.valid(g.id);
        const withdrawn = {
          ...result,
          observationError: "Access was withdrawn; no picture is returned.",
        };
        if (!allowed()) return withdrawn;
        try {
          const observation = await this.observe(
            g,
            target ?? { kind: "display" },
            a.image as ImageRequest | undefined,
          );
          return allowed() ? { ...result, observation } : withdrawn;
        } catch {
          return {
            ...result,
            observationError:
              "Final capture failed; observe again before continuing.",
          };
        }
      }
      case "input":
        return this.action(g, a);
      case "resize": {
        this.requireLease(g, a.leaseId);
        await this.fence();
        const geometry = await this.backend.resize(
          z.number().int().min(320).max(4096).parse(a.width),
          z.number().int().min(240).max(4096).parse(a.height),
        );
        this.frame = undefined;
        return { geometry, next: "Acquire a new lease and observation." };
      }
      case "grant":
        if (!admin) break;
        return this.authority.issue(
          z.string().min(1).max(128).parse(a.subject),
          z.array(z.enum(scopes)).min(1).parse(a.scopes),
          z
            .number()
            .int()
            .min(1000)
            .max(3600000)
            .parse(a.ttlMs ?? 300000),
        );
      case "revoke":
        if (!admin) break;
        {
          const id = z.string().parse(a.id);
          this.authority.revoke(id);
          if (this.lease?.grantId === id) await this.fence();
          if (this.recorderGrant === id) await this.recorder.fence();
          return { revoked: true };
        }
      case "rebind":
        if (!admin) break;
        {
          const next = z.string().min(1).max(128).parse(a.generation);
          if (next === this.generation)
            throw failure(
              "generation_mismatch",
              "Rebind must use a new host lifecycle generation.",
            );
          await this.fence();
          await this.recorder.fence();
          this.authority.rebind(next);
          this.presence.clear();
          this.frame = undefined;
          this.cache.clear();
          return { generation: next };
        }
      case "recording.start": {
        const recording = await this.recorder.start(
          this.generation,
          Target.parse(a.target ?? { kind: "display" }),
          {
            fps: z
              .number()
              .int()
              .min(1)
              .max(30)
              .parse(a.fps ?? 10),
            maxBytes: z
              .number()
              .int()
              .min(1000000)
              .max(1073741824)
              .parse(a.maxBytes ?? 100000000),
            maxSeconds: z
              .number()
              .int()
              .min(1)
              .max(3600)
              .parse(a.maxSeconds ?? 300),
          },
        );
        if (!this.authority.valid(g.id) || g.generation !== this.generation) {
          await this.recorder.stop(recording.id);
          throw failure(
            "permission_denied",
            "Recording authority changed during startup.",
          );
        }
        this.recorderGrant = g.id;
        return recording;
      }
      case "walkthrough.start": {
        if (this.backend.env.DISPLAY === "macos")
          throw failure(
            "unsupported",
            "Walkthrough recording currently requires Linux X11.",
          );
        if (this.finishing)
          throw failure(
            "lease_conflict",
            "The previous walkthrough is still being finished.",
          );
        if (this.walkthrough) {
          // One that ended on its own (time or size limit) is closed before the next starts.
          const { id, title } = this.walkthrough;
          if (this.recorder.get(id).state === "recording")
            throw failure(
              "lease_conflict",
              `A walkthrough is already recording${this.mayReadWalkthrough(g, admin) ? `: "${title}"` : ""}. If it is yours or was left behind, call walkthrough.stop with id ${id} to finish and keep it, then start again.`,
            );
          // If that fails it stays open, so its stop can be repeated.
          await this.finishWalkthrough(id);
        }
        const recording = await this.recorder.start(
          this.generation,
          a.target as Target,
          {
            fps: a.fps as number,
            maxBytes: a.maxBytes as number,
            maxSeconds: a.maxSeconds as number,
            idleMs: a.idleMs as number,
            pointer: () => this.pointer(),
            changes: async () => {
              const now = await this.backend.quiet?.();
              return now && `${now.helper ?? 0}:${now.count}`;
            },
          },
        );
        if (!admin && !this.authority.valid(g.id)) {
          await this.recorder.stop(recording.id);
          throw failure(
            "permission_denied",
            "Recording authority changed during startup.",
          );
        }
        this.recorderGrant = g.id;
        const frame = await this.capture(a.target as Target, {
          format: "raw",
        }).catch(async (error) => {
          // Otherwise a recording nobody can name would block the next one.
          await this.recorder.stop(recording.id);
          await this.recorder.delete(recording.id).catch(() => {});
          throw error;
        });
        this.walkthrough = {
          id: recording.id,
          title: a.title as string,
          state: "recording",
          createdAt: recording.createdAt,
          durationSeconds: 0,
          width: frame.geometry.width,
          height: frame.geometry.height,
          fps: recording.fps,
          chapters: [],
          summary: { steps: 0, passed: 0, failed: 0 },
          judgedBy: "agent",
        };
        this.walkthroughGrant = g.id;
        this.minChapterMs = a.minChapterMs as number;
        // Written again at every chapter and at the end.
        await this.saveWalkthrough(this.walkthrough).catch(() => {});
        await writeFile(this.openMark(recording.id), "", { mode: 0o600 }).catch(
          () => {},
        );
        return {
          id: recording.id,
          recording: true,
          next: "Call walkthrough.step with a short title before each thing you do, walkthrough.check after looking at the result, and walkthrough.stop at the end. Pass this id to each.",
        };
      }
      case "walkthrough.step":
      case "walkthrough.check": {
        const { walkthrough, recording } = this.requireWalkthrough(
          a.id as string,
        );
        // Its marks are one agent's judgement, so nobody else may add or change any.
        if (!admin && this.walkthroughGrant !== g.id)
          throw failure(
            "permission_denied",
            "Only the one who started this walkthrough can mark it.",
          );
        const stillOpen = () => {
          if (this.finishing || recording.state !== "recording")
            throw failure(
              "invalid_request",
              "The recording has ended. Call walkthrough.stop to get the video.",
            );
        };
        stillOpen();
        const chapters = walkthrough.chapters;
        const open = async (title: string) => {
          await this.linger(walkthrough);
          stillOpen();
          if (chapters.length >= 200)
            throw failure(
              "invalid_request",
              "A walkthrough holds 200 chapters.",
            );
          chapters.push({
            index: chapters.length + 1,
            title,
            startSeconds: recording.durationSeconds,
            endSeconds: recording.durationSeconds,
            status: "step",
          });
          return chapters[chapters.length - 1]!;
        };
        let current: Chapter;
        if (r.method === "walkthrough.step")
          current = await open(a.title as string);
        else {
          if (a.chapter !== undefined && a.title !== undefined)
            throw failure(
              "invalid_request",
              "Pass chapter to judge one, or title to add one, not both.",
            );
          // A titled check is its own chapter; an untitled one is the verdict on the current step.
          const judged =
            a.chapter !== undefined
              ? chapters[(a.chapter as number) - 1]
              : a.title || !chapters.length
                ? await open((a.title as string | undefined) ?? "Check")
                : chapters[chapters.length - 1];
          if (!judged) throw failure("not_found", "No such chapter yet.");
          current = judged;
          current.status = a.passed ? "passed" : "failed";
          if (a.note) current.note = a.note as string;
        }
        walkthrough.summary = summarize(chapters);
        await this.saveWalkthrough(walkthrough);
        return {
          chapter: current.index,
          title: current.title,
          status: current.status,
          atSeconds: current.startSeconds,
        };
      }
      case "walkthrough.stop": {
        // A copy in a directory of the caller's choosing is a way to read the video.
        if (
          a.directory !== undefined &&
          !admin &&
          !g.scopes.includes("recording-read")
        )
          throw failure("permission_denied", "Required scope: recording-read");
        const readable = this.mayReadWalkthrough(g, admin);
        const done = await this.finishWalkthrough(
          a.id as string,
          a.directory as string | undefined,
          () => admin || this.authority.valid(g.id),
        );
        // Asked again: finishing takes a while, and access may have ended meanwhile.
        if (readable && (admin || this.authority.valid(g.id))) return done;
        const { id, state, durationSeconds } = done;
        return {
          id,
          state,
          durationSeconds,
          next: "Finished and kept. Its chapters and files need recording-read.",
        };
      }
      case "recording.pause":
        return this.recorder.pause(z.string().parse(a.id));
      case "recording.resume":
        return this.recorder.resume(z.string().parse(a.id));
      case "recording.stop":
        return this.recorder.stop(z.string().parse(a.id));
      case "recording.list":
        return this.recorder.list();
      case "recording.delete": {
        const id = z.string().parse(a.id);
        if (this.finishing && this.walkthrough?.id === id)
          throw failure("lease_conflict", "The walkthrough is being finished.");
        const deleted = await this.recorder.delete(id);
        if (this.walkthrough?.id === id) this.walkthrough = undefined;
        for (const extra of [".walkthrough.json", ".html", ".open"])
          await unlink(join(this.directory, id + extra)).catch(() => {});
        return deleted;
      }
    }
    throw failure("unsupported", "Unsupported desktop operation.");
  }
  private controllerState() {
    if (
      !this.lease ||
      this.lease.expiresAt <= Date.now() ||
      !this.authority.valid(this.lease.grantId) ||
      (this.lease.participantId !== undefined &&
        !this.presence.has(this.lease.participantId))
    )
      return null;
    const { owner, subject, participantId, expiresAt } = this.lease;
    return { owner, subject, participantId, expiresAt };
  }
  multiplayerState() {
    return {
      participants: this.presence.list(),
      controller: this.controllerState(),
    };
  }
  async cancelGrantInput(grantId: string) {
    if (this.lease?.grantId === grantId) await this.fence();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.presence.clear();
    await Promise.allSettled([this.fence(), this.recorder.fence()]);
    this.backend.close?.();
  }
}
