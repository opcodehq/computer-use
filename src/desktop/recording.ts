import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import {
  mkdir,
  writeFile,
  rename,
  readdir,
  readFile,
  stat,
  unlink,
  lstat,
  open,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { failure, type Target } from "./protocol.js";
import { parsePPM } from "../linux/capture.js";
import { drawPointer, type Pointer } from "./walkthrough.js";
export type Recording = {
  id: string;
  generation: string;
  target: Target;
  state: "recording" | "paused" | "completed" | "failed" | "interrupted";
  createdAt: string;
  fps: number;
  frames: number;
  dropped: number;
  maxBytes: number;
  maxSeconds: number;
  bytes: number;
  error?: string;
  durationSeconds: number;
};
type Frame = {
  png: Buffer;
  ppm?: Buffer;
  geometry: { width: number; height: number; x?: number; y?: number };
};
export type RecordingOptions = {
  fps: number;
  maxBytes: number;
  maxSeconds: number;
  /** Stop writing frames once the screen has been still this long, so time the
   * agent spends thinking is not in the video. Needs uncompressed frames. */
  idleMs?: number;
  /** Where the pointer is, in desktop coordinates, to draw it into each frame. */
  pointer?: () => Promise<Pointer | undefined>;
  /** A value that changes when the screen does. Lets a still screen go uncaptured. */
  changes?: () => Promise<string | undefined>;
};
/** Copies a private file, giving up as soon as the reader may no longer have it. */
export async function copyWhile(
  allowed: () => boolean,
  from: string,
  to: string,
) {
  await pipeline(
    createReadStream(from),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        if (!allowed())
          throw failure("permission_denied", "Recording authority changed.");
        yield chunk;
      }
    },
    createWriteStream(to, { flags: "wx", mode: 0o600 }),
  );
}
/** The encoder's frame size is fixed at the start, so a resized window is fitted into it. */
export function letterbox(
  pixels: Buffer,
  width: number,
  height: number,
  toWidth: number,
  toHeight: number,
) {
  if (width === toWidth && height === toHeight) return pixels;
  const scale = Math.min(toWidth / width, toHeight / height);
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale));
  const left = (toWidth - w) >> 1,
    top = (toHeight - h) >> 1;
  const out = Buffer.alloc(toWidth * toHeight * 3);
  for (let y = 0; y < h; y++) {
    const from = Math.floor((y * height) / h) * width;
    let at = ((top + y) * toWidth + left) * 3;
    for (let x = 0; x < w; x++) {
      const i = (from + Math.floor((x * width) / w)) * 3;
      out[at++] = pixels[i]!;
      out[at++] = pixels[i + 1]!;
      out[at++] = pixels[i + 2]!;
    }
  }
  return out;
}
/** The longest a recording that cuts still time may stay open. */
const wallLimitMs = 2 * 60 * 60 * 1000;
export class Recorder {
  private active?: {
    info: Recording;
    process: ChildProcessWithoutNullStreams;
    timer?: ReturnType<typeof setTimeout>;
    started: number;
    /** The newest frame, drawn without click rings, to hold a picture longer. */
    last?: () => Buffer;
    /** Looks once more, now, and stops looking. */
    finalFrame?: () => Promise<void>;
    busy: boolean;
    exit: Promise<void>;
    stopping: boolean;
  };
  private saving: Promise<void> = Promise.resolve();
  private starting = false;
  private startingTask?: Promise<Recording>;
  private encoderCheck?: Promise<boolean>;
  /** Only a yes is remembered: a slow first start, or ffmpeg installed later, must
   * not turn recording off until the service restarts. */
  async available() {
    const check = (this.encoderCheck ??= new Promise<boolean>((resolve) =>
      execFile(
        this.encoder,
        ["-encoders"],
        { timeout: 3000 },
        (error, stdout) => resolve(!error && stdout.includes("libx264")),
      ),
    ));
    const found = await check;
    if (!found && this.encoderCheck === check) this.encoderCheck = undefined;
    return found;
  }
  private items = new Map<string, Recording>();
  constructor(
    readonly directory: string,
    private capture: (target: Target) => Promise<Frame>,
    private encoder = process.env.CU_FFMPEG ?? "ffmpeg",
  ) {}
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const dir = await lstat(this.directory);
    if (
      !dir.isDirectory() ||
      dir.isSymbolicLink() ||
      dir.uid !== process.getuid?.() ||
      dir.mode & 0o077
    )
      throw failure(
        "permission_denied",
        "Recording directory must be private and owned by this user.",
      );
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        const file = join(this.directory, name);
        if ((await stat(file)).size > 64000) continue;
        const r: Recording = JSON.parse(await readFile(file, "utf8"));
        if (r.id + ".json" !== name) continue;
        if (!["completed", "failed", "interrupted"].includes(r.state)) {
          r.state = "interrupted";
          r.error = "Daemon stopped before finalization.";
          await this.save(r);
        }
        this.items.set(r.id, r);
      } catch {}
    }
  }
  private save(r: Recording) {
    const path = join(this.directory, r.id + ".json"),
      data = JSON.stringify(r);
    const task = this.saving
      .catch(() => {})
      .then(async () => {
        await writeFile(path + ".tmp", data, { mode: 0o600 });
        await rename(path + ".tmp", path);
      });
    this.saving = task;
    return task;
  }
  list() {
    return [...this.items.values()].map((r) => ({ ...r }));
  }
  get(id: string) {
    const r = this.items.get(id);
    if (!r) throw failure("not_found", "Recording not found.");
    return r;
  }
  path(id: string) {
    this.get(id);
    return join(this.directory, id + ".mp4");
  }
  async start(generation: string, target: Target, opts: RecordingOptions) {
    if (this.active || this.starting)
      throw failure("lease_conflict", "A recorder is already active.");
    this.starting = true;
    try {
      this.startingTask = this.begin(generation, target, opts);
      return await this.startingTask;
    } finally {
      this.starting = false;
      this.startingTask = undefined;
    }
  }
  private async begin(
    generation: string,
    target: Target,
    opts: RecordingOptions,
  ) {
    if (!(await this.available()))
      throw failure(
        "encoder_unavailable",
        "Install ffmpeg with libx264 or set CU_FFMPEG.",
      );
    const first = await this.capture(target);
    const width = Math.ceil(first.geometry.width / 2) * 2,
      height = Math.ceil(first.geometry.height / 2) * 2;
    // Uncompressed frames skip a PNG encode and decode per frame, and can be compared and drawn on.
    const raw = first.ppm?.length ? parsePPM(first.ppm) : undefined;
    const info: Recording = {
      id: randomUUID(),
      generation,
      target,
      state: "recording",
      createdAt: new Date().toISOString(),
      fps: opts.fps,
      maxBytes: opts.maxBytes,
      maxSeconds: opts.maxSeconds,
      frames: 0,
      dropped: 0,
      bytes: 0,
      durationSeconds: 0,
    };
    const output = await open(
      join(this.directory, info.id + ".mp4"),
      "wx",
      0o600,
    );
    const process = spawn(
      this.encoder,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        ...(raw
          ? [
              "-f",
              "rawvideo",
              "-pix_fmt",
              "rgb24",
              "-video_size",
              `${raw.width}x${raw.height}`,
              "-framerate",
              String(info.fps),
            ]
          : [
              "-f",
              "image2pipe",
              "-framerate",
              String(info.fps),
              "-vcodec",
              "png",
            ]),
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
        "-c:v",
        "libx264",
        "-preset",
        raw ? "veryfast" : "ultrafast",
        "-tune",
        "zerolatency",
        "-g",
        String(info.fps),
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      process.once("spawn", resolve);
      process.once("error", () =>
        reject(
          failure("encoder_unavailable", "Install ffmpeg or set CU_FFMPEG."),
        ),
      );
    }).catch(async (error) => {
      await output.close();
      throw error;
    });
    const writing = (async () => {
      let bytes = 0;
      try {
        for await (const chunk of process.stdout) {
          const remaining = info.maxBytes - bytes;
          const data = chunk.subarray(0, Math.max(0, remaining));
          let offset = 0;
          while (offset < data.length) {
            const written = await output.write(
              data,
              offset,
              data.length - offset,
            );
            if (!written.bytesWritten) throw new Error("Output write stalled");
            offset += written.bytesWritten;
          }
          bytes += data.length;
          info.bytes = bytes;
          if (chunk.length > remaining) {
            info.state = "failed";
            info.error =
              "Recording size limit reached; final fragment may be incomplete.";
            process.kill("SIGTERM");
            break;
          }
        }
      } catch {
        info.state = "failed";
        info.error ??= "Recording output failed.";
        process.kill("SIGTERM");
      } finally {
        await output.close();
      }
    })();
    process.stderr.resume();
    process.stdin.on("error", () => {});
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => (exited = resolve));
    const active = {
      info,
      process,
      started: Date.now(),
      busy: false,
      exit,
      stopping: false,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      last: undefined as (() => Buffer) | undefined,
      finalFrame: undefined as (() => Promise<void>) | undefined,
    };
    this.active = active;
    this.items.set(info.id, info);
    process.once("exit", (code) => {
      clearTimeout(active.timer);
      if (info.state !== "failed")
        info.state = active.stopping && code === 0 ? "completed" : "failed";
      if (info.state === "failed")
        info.error ??=
          "Encoder exited or output limit reached. Partial fragmented MP4 may be recoverable.";
      if (this.active === active) this.active = undefined;
      void writing
        .then(() => this.finishMetadata(info))
        .catch(() => {
          info.state = "failed";
          info.error = "Cannot persist recording metadata.";
        })
        .finally(exited);
    });
    try {
      await this.save(info);
    } catch {
      info.state = "failed";
      info.error = "Cannot create recording metadata.";
      process.kill("SIGTERM");
      await exit;
      throw failure("quota_exceeded", "Cannot create recording metadata.");
    }
    let nextTick = performance.now();
    let previous: Buffer | undefined,
      older: Buffer | undefined,
      previousPointer = "",
      previousSize = "",
      changedAt = performance.now(),
      missedSince: number | undefined,
      still: { count: string; pointer: string } | undefined;
    const pointerKey = (p: Pointer | undefined) =>
      p
        ? `${Math.round(p.x)},${Math.round(p.y)},${p.clicks.map((c) => Math.round(c.ageMs / 40)).join()}`
        : "";
    /** One uncompressed frame, or nothing when the screen has been still too long. */
    const compose = (frame: Frame, pointer: Pointer | undefined) => {
      const { width, height, pixels } = parsePPM(frame.ppm!);
      const fit = (picture: Buffer) =>
        letterbox(picture, width, height, raw!.width, raw!.height);
      const at = pointer
        ? {
            x: pointer.x - (frame.geometry.x ?? 0),
            y: pointer.y - (frame.geometry.y ?? 0),
            clicks: pointer.clicks.map((c) => ({
              ...c,
              x: c.x - (frame.geometry.x ?? 0),
              y: c.y - (frame.geometry.y ?? 0),
            })),
          }
        : undefined;
      const key = pointerKey(pointer);
      // A blinking text caret flips the screen between two states forever. That is
      // not activity; anything new, or the pointer moving, is.
      if (!previous || !pixels.equals(previous)) {
        if (!previous || !older || !pixels.equals(older))
          changedAt = performance.now();
        older = previous;
        previous = pixels;
      }
      const size = `${width}x${height}`;
      if (key !== previousPointer || size !== previousSize)
        changedAt = performance.now();
      previousPointer = key;
      previousSize = size;
      if (opts.idleMs && performance.now() - changedAt > opts.idleMs)
        return undefined;
      active.last = () => {
        const held = Buffer.from(pixels);
        if (at) drawPointer(held, width, height, { ...at, clicks: [] });
        return fit(held);
      };
      const drawn = Buffer.from(pixels);
      if (at) drawPointer(drawn, width, height, at);
      return fit(drawn);
    };
    let looking: Promise<void> = Promise.resolve(),
      ending = false;
    const tick = (initial?: Frame) => (looking = look(initial));
    active.finalFrame = async () => {
      ending = true;
      clearTimeout(active.timer);
      await looking;
      await tick();
    };
    /** There is no next frame to make up for the last one, so that one is tried again. */
    const capture = async () => {
      const until = performance.now() + 1000;
      for (;;)
        try {
          return await this.capture(target);
        } catch (error) {
          if (!ending || performance.now() > until) throw error;
          await new Promise((done) => setTimeout(done, 50));
        }
    };
    const look = async (initial?: Frame) => {
      if (this.active !== active || active.stopping) return;
      // With still time cut, the limit is on the video: an agent may think for longer than it films.
      if (
        info.durationSeconds >= info.maxSeconds ||
        Date.now() - active.started >=
          (opts.idleMs ? wallLimitMs : info.maxSeconds * 1000)
      ) {
        void this.stop(info.id);
        return;
      }
      try {
        if (info.state === "recording") {
          active.busy = true;
          // Ask what changed before looking: a still screen then costs no capture.
          const pointer = raw
              ? await opts.pointer?.().catch(() => undefined)
              : undefined,
            count =
              raw && opts.idleMs
                ? await opts.changes?.().catch(() => undefined)
                : undefined;
          const unchanged =
            still !== undefined &&
            still.count === count &&
            still.pointer === pointerKey(pointer);
          const frame = unchanged
            ? undefined
            : (initial ??
              (await capture().catch((error) => {
                if (ending) {
                  info.error ??= "The last moment could not be filmed.";
                  return undefined;
                }
                // One missed frame is not the end of the recording; a dead display is.
                missedSince ??= performance.now();
                if (performance.now() - missedSince > 2000) throw error;
                info.dropped++;
                return undefined;
              })));
          if (frame) missedSince = undefined;
          if (
            frame &&
            this.active === active &&
            !active.stopping &&
            info.state === "recording"
          ) {
            const data = raw ? compose(frame, pointer) : frame.png;
            still =
              raw && !data && count !== undefined
                ? { count, pointer: pointerKey(pointer) }
                : undefined;
            if (!data) {
              /* Still screen: nothing to add. */
            } else if (
              !ending &&
              process.stdin.writableLength > data.length * 2
            )
              info.dropped++;
            else {
              process.stdin.write(data);
              info.frames++;
              info.durationSeconds = info.frames / info.fps;
            }
          }
        }
        const file = await stat(this.path(info.id)).catch(() => undefined);
        info.bytes = file?.size ?? 0;
        if (info.bytes >= info.maxBytes) {
          info.error = "Recording size limit reached.";
          void this.stop(info.id);
          return;
        }
      } catch {
        info.state = "failed";
        info.error = "Capture or storage failed.";
        void this.stop(info.id);
        return;
      } finally {
        active.busy = false;
      }
      nextTick += 1000 / info.fps;
      if (nextTick < performance.now() - 1000 / info.fps) {
        info.dropped++;
        nextTick = performance.now();
      }
      if (!active.stopping && !ending)
        active.timer = setTimeout(
          () => void tick(),
          Math.max(0, nextTick - performance.now()),
        );
    };
    void tick(first);
    return { ...info };
  }
  private async finishMetadata(info: Recording) {
    info.bytes =
      (await stat(this.path(info.id)).catch(() => undefined))?.size ?? 0;
    await this.save(info);
  }
  async pause(id: string) {
    const r = this.get(id);
    if (r.state === "recording") r.state = "paused";
    await this.save(r);
    return { ...r };
  }
  async resume(id: string) {
    const r = this.get(id);
    if (r.state === "paused") r.state = "recording";
    await this.save(r);
    return { ...r };
  }
  /** Films the screen as it is now, then no more, so that a change made just before
   * the end is in the video. Call `stop` next. */
  async finalFrame(id: string) {
    if (this.active?.info.id === id) await this.active.finalFrame?.();
  }
  /** Repeats the newest frame until the video reaches `seconds`. This takes encoding
   * time only, so whoever is recording does not wait for it to play. */
  async hold(id: string, seconds: number) {
    const r = this.get(id),
      active = this.active;
    if (active?.info.id !== id || !active.last) return;
    const frame = active.last(),
      input = active.process.stdin;
    while (
      r.state === "recording" &&
      !active.stopping &&
      input.writable &&
      r.durationSeconds < Math.min(seconds, r.maxSeconds)
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const written = await Promise.race([
        new Promise<boolean>((done) => input.write(frame, (e) => done(!e))),
        active.exit.then(() => false),
        new Promise<boolean>(
          (done) => (timer = setTimeout(() => done(false), 3000)),
        ),
      ]);
      clearTimeout(timer);
      if (!written) return; // A stuck encoder must not hold up the caller.
      r.frames++;
      r.durationSeconds = r.frames / r.fps;
    }
  }
  async stop(id: string) {
    const r = this.get(id),
      active = this.active;
    if (!active || active.info.id !== id) return { ...r };
    if (!active.stopping) {
      active.stopping = true;
      clearTimeout(active.timer);
      active.process.stdin.end();
      const timer = setTimeout(() => active.process.kill("SIGKILL"), 5000);
      active.exit.finally(() => clearTimeout(timer));
    }
    await active.exit;
    return { ...r };
  }
  async fence() {
    await this.startingTask?.catch(() => {});
    if (this.active) await this.stop(this.active.info.id);
  }
  async delete(id: string) {
    const r = this.get(id);
    if (this.active?.info.id === id)
      throw failure("lease_conflict", "Stop the recording before deleting it.");
    await unlink(this.path(id)).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    await unlink(join(this.directory, id + ".json"));
    this.items.delete(id);
    return { deleted: true };
  }
}
