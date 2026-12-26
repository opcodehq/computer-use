import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
declare const JEV_COMPILED: boolean;
export const compiled = typeof JEV_COMPILED !== 'undefined' && JEV_COMPILED;
export function cliInvocation(entry: string, runtime = process.execPath) {
  return { command: runtime, args: compiled ? [] : [process.env.CU_PACKAGE_LAUNCHER ?? entry] };
}
export function resourcePaths(entry: string) {
  const root = dirname(dirname(compiled ? realpathSync(process.execPath) : entry));
  return {
    installer: join(root, 'download.sh'),
    preview: process.env.CU_NATIVE_DIR ? join(process.env.CU_NATIVE_DIR, 'task-preview') : join(root, compiled ? 'libexec/task-preview' : `native/${process.platform === 'linux' ? 'linux' : 'macos'}/build/task-preview`),
    driver: process.env.CU_NATIVE_DIR ? join(process.env.CU_NATIVE_DIR, 'desktop-driver') : join(root, compiled ? 'libexec/desktop-driver' : `native/${process.platform === 'linux' ? 'linux' : 'macos'}/build/desktop-driver`),
    skill: join(root, compiled ? 'share/jev/skill' : '.agents/skills/jev-desktop'),
  };
}
export function shellQuote(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

/** Wire protocol the Mac helper must report in its status reply. Helpers built before the field existed report none. */
export const HELPER_PROTOCOL = 2;
export function helperProtocol(status: unknown) {
  const value = (status as { protocol?: unknown } | undefined)?.protocol;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}
export function helperOutdated(status: unknown) {
  const found = helperProtocol(status);
  return found !== undefined && found >= HELPER_PROTOCOL ? undefined
    : `The installed Mac helper is older than this CLI (helper protocol ${found ?? 'unreported'}, CLI expects ${HELPER_PROTOCOL}). Run cu install, then retry.`;
}

export type DriverEntry = { kind: 'missing' | 'binary' } | { kind: 'shim'; missing: string[] };
/** The installed driver is a shell shim around the helper proxy. Report the files it runs that no longer exist. */
export function inspectDriver(path: string): DriverEntry {
  let text: string;
  try { text = readFileSync(path).subarray(0, 4096).toString('utf8'); } catch { return { kind: 'missing' }; }
  if (!text.startsWith('#!')) return { kind: 'binary' };
  // Current shims run the copy beside them; shims written before that named a checkout path directly.
  const legacy = /^exec '([^']+)' '([^']+)'$/m.exec(text);
  const needed = legacy ? [legacy[1]!, legacy[2]!] : [join(dirname(path), 'helper-proxy.mjs')];
  return { kind: 'shim', missing: needed.filter(file => !existsSync(file)) };
}
export function driverRepair(path: string, entry = inspectDriver(path)) {
  return entry.kind === 'shim' && entry.missing.length
    ? `The driver entry ${path} runs ${entry.missing.join(' and ')}, which no longer exist${entry.missing.length === 1 ? 's' : ''}. Run cu install --shim-only to rewrite it without rebuilding the helper app.`
    : undefined;
}
