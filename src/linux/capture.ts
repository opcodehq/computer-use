import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
const { deflateSync } = zlib;
const deflate = promisify(zlib.deflate);
const exec = promisify(execFile);
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});
// Node 22.2 and later have a native checksum; older versions use the table.
const nativeCRC = (zlib as { crc32?: (data: Buffer) => number }).crc32;
export function crc32(bytes: Buffer) {
  if (nativeCRC) return nativeCRC(bytes) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    crc = (crc >>> 8) ^ table[(crc ^ bytes[i]!) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(kind: string, data: Buffer) {
  const type = Buffer.from(kind);
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  type.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
  return result;
}
export function parsePPM(raw: Buffer) {
  const header = /^P6\n(\d+) (\d+)\n255\n/.exec(raw.toString("ascii", 0, 80));
  if (!header) throw new Error("Invalid native frame.");
  const width = Number(header[1]),
    height = Number(header[2]);
  if (
    width < 1 ||
    height < 1 ||
    width > 8192 ||
    height > 8192 ||
    raw.length - header[0].length !== width * height * 3
  )
    throw new Error("Invalid frame dimensions.");
  return { width, height, pixels: raw.subarray(header[0].length) };
}
export function samplePPM(raw: Buffer, columns = 64, rows = 48) {
  const { width, height, pixels } = parsePPM(raw),
    sample = Buffer.alloc(columns * rows * 3);
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < columns; x++) {
      const offset =
        (Math.floor((y * height) / rows) * width +
          Math.floor((x * width) / columns)) *
        3;
      pixels.copy(sample, (y * columns + x) * 3, offset, offset + 3);
    }
  return sample;
}
function pngRows(raw: Buffer) {
  const { width, height, pixels } = parsePPM(raw);
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++)
    pixels.copy(
      rows,
      y * (width * 3 + 1) + 1,
      y * width * 3,
      (y + 1) * width * 3,
    );
  const info = Buffer.alloc(13);
  info.writeUInt32BE(width);
  info.writeUInt32BE(height, 4);
  info[8] = 8;
  info[9] = 2;
  return { rows, info };
}
const png = (info: Buffer, data: Buffer) =>
  Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", info),
    chunk("IDAT", data),
    chunk("IEND", Buffer.alloc(0)),
  ]);
export function ppmToPNG(raw: Buffer) {
  const { rows, info } = pngRows(raw);
  return png(info, deflateSync(rows, { level: 1 }));
}
/** `raw` skips encoding: the caller only wants the pixels. */
export type ImageOptions = {
  maxEdge?: number;
  format?: "png" | "jpeg" | "raw";
};
/** Encodes off the main thread, so viewers and input are served meanwhile.
 * JPEG needs the optional sharp package; without it the reply is a PNG and says so. */
export async function encodeFrame(
  raw: Buffer,
  format: "png" | "jpeg" = "png",
): Promise<{ data: Buffer; mimeType: "image/png" | "image/jpeg" }> {
  if (format === "jpeg") {
    const sharp = await import("sharp").then(
      (module) => module.default,
      () => undefined,
    );
    if (sharp) {
      const { width, height, pixels } = parsePPM(raw);
      const data = await sharp(pixels, { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 82, chromaSubsampling: "4:4:4" })
        .toBuffer();
      return { data, mimeType: "image/jpeg" };
    }
  }
  const { rows, info } = pngRows(raw);
  return {
    data: png(info, await deflate(rows, { level: 1 })),
    mimeType: "image/png",
  };
}
export async function captureWindow(helper: string, windowId: number) {
  const { stdout } = await exec(helper, ["capture", String(windowId)], {
    encoding: "buffer",
    timeout: 5000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return ppmToPNG(stdout);
}
