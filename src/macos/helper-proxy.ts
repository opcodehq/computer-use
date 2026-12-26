import { connect, type Socket } from 'node:net';
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { helperOutdated } from '../tool/runtime.js';

const directory = `/tmp/opcode-cu-${process.getuid!()}`;
await mkdir(directory, { mode: 0o700, recursive: true });
const metadata = await lstat(directory);
if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid!() || (metadata.mode & 0o077)) throw new Error('Unsafe helper socket directory.');
const endpoint = join(directory, 'driver.sock');
const open = () => new Promise<Socket>((resolve, reject) => {
  const socket = connect(endpoint);
  socket.once('error', reject);
  socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
});
let socket: Socket | undefined;
try { socket = await open(); } catch {}
if (!socket && process.argv.includes('--shutdown')) process.exit(0);
if (!socket) {
  const app = join(homedir(), 'Library/Application Support/Opcode/CU Driver.app');
  const result = spawnSync('/usr/bin/open', ['-g', '-a', app], { stdio: 'ignore' });
  if (result.status !== 0) throw new Error('Install the Mac helper with cu install.');
  for (let i = 0; i < 100 && !socket; i++) { await delay(100); try { socket = await open(); } catch {} }
}
if (!socket) throw new Error('Mac helper did not start. Run cu install, then check permissions for Opcode.');
socket.on('error', () => { console.error('Mac helper disconnected; delivery may be unknown. Observe before retrying.'); process.exitCode = 1; });
if (process.argv.includes('--shutdown')) {
  const timer = setTimeout(() => { socket!.destroy(); process.exitCode = 1; }, 5000);
  socket.on('data', () => { process.exitCode = 1; socket!.destroy(); }); // Successful shutdown exits without a reply; a reply is a refusal.
  socket.once('close', () => clearTimeout(timer));
  socket.end(JSON.stringify({ id: 'shutdown', method: 'helperShutdown' }) + '\n');
}
else {
  const relayed = socket;
  // A helper older than this CLI fails new methods in confusing ways, so ask it once which protocol it speaks
  // before relaying anything. Its reply is taken out of the stream; every other line passes through untouched.
  const handshake = `cu-proxy-handshake-${process.pid}-${Date.now()}`;
  let waiting = process.env.CU_SKIP_HELPER_PROTOCOL !== '1';
  let held = Buffer.alloc(0);
  let settle: (status: unknown) => void = () => {};
  const answered = new Promise<unknown>(resolve => { settle = resolve; });
  relayed.on('data', (chunk: Buffer) => {
    if (!waiting) return void process.stdout.write(chunk);
    held = Buffer.concat([held, chunk]);
    for (let end = held.indexOf(10); end >= 0 && waiting; end = held.indexOf(10)) {
      const line = held.subarray(0, end + 1);
      held = held.subarray(end + 1);
      if (!line.includes(handshake)) { process.stdout.write(line); continue; }
      waiting = false;
      try { const reply = JSON.parse(line.toString('utf8')); settle(reply.ok ? reply.data : undefined); } catch { settle(undefined); }
    }
    if (!waiting && held.length) { process.stdout.write(held); held = Buffer.alloc(0); }
  });
  relayed.once('close', () => { process.stdin.destroy(); settle(undefined); });
  for (const name of ['SIGTERM', 'SIGINT'] as const) process.once(name, () => { relayed.destroy(); process.exit(0); });
  let outdated: string | undefined;
  if (waiting) {
    relayed.write(JSON.stringify({ id: handshake, method: 'status' }) + '\n');
    // No answer, or a busy helper, proves nothing about its version, so only a real status reply can refuse.
    const status = await Promise.race([answered, delay(5000, undefined, { ref: false })]);
    if (status !== undefined) outdated = helperOutdated(status);
  }
  if (!outdated) process.stdin.pipe(relayed);
  else {
    console.error(outdated);
    // Status still goes through so cu doctor can show what is installed; nothing else reaches the old helper.
    const lines = createInterface({ input: process.stdin });
    lines.on('line', line => {
      let request: { id?: unknown; method?: unknown } = {};
      try { request = JSON.parse(line); } catch {}
      if (request.method === 'status') relayed.write(line + '\n');
      else process.stdout.write(JSON.stringify({ id: typeof request.id === 'string' ? request.id : '', ok: false, error: { code: 'HelperOutdated', message: outdated, delivery: 'notDispatched' } }) + '\n');
    });
    lines.once('close', () => relayed.end());
  }
}
