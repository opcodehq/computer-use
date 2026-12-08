import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopTool } from '../src/tool/service.js';

const base = { id: 's', source: 'ax', pid: 42, title: 'Log', truncated: false };
const text = (value: string) => ({ ...base, nodes: [{ ref: 's:0', role: 'AXStaticText', name: '', value, enabled: true, actions: [], depth: 0 }] });
type Driver = (method: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
function waiter(driver: Driver) {
  const calls: string[] = [];
  const tool = new DesktopTool(async (method, args = {}, signal) => {
    calls.push(method);
    if (method === 'apps') return [{ pid: 42, name: 'Log' }];
    return driver(method, args, signal);
  });
  const reads = () => calls.filter(method => method === 'snapshot').length;
  return { tool, calls, reads, wait: (timeoutMs: number, signal?: AbortSignal) => tool.call('wait', { app: 'Log', waitText: 'done', timeoutMs }, signal) as Promise<any> };
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('text that never appears is an ordinary result, on time', async () => {
  const { wait, reads, calls } = waiter(async method => { if (method === 'snapshot') return text('working'); throw new Error('unsupported'); });
  const started = performance.now();
  const result = await wait(1500);
  const elapsed = performance.now() - started;
  assert.deepEqual([result.status, result.dispatched, result.snapshot.id], ['notObserved', false, 's']);
  assert.ok(elapsed >= 1450 && elapsed < 2200, String(elapsed));
  assert.ok(reads() >= 3 && reads() <= 6, `${reads()} reads`);
  assert.ok(!calls.includes('execute'));
});

test('an immediate match reads once and watches nothing', async () => {
  const { wait, calls } = waiter(async () => text('done'));
  assert.equal((await wait(30_000)).status, 'matched');
  assert.deepEqual(calls, ['apps', 'snapshot']);
});

test('an announced change is read at once', async () => {
  let count = 0, value = 'working';
  const { wait, reads, calls } = waiter(async (method, args) => {
    if (method === 'snapshot') return text(value);
    if (args.stop) return { stopped: true };
    for (const until = performance.now() + Number(args.timeoutMs ?? 0); args.after !== undefined && count <= Number(args.after) && performance.now() < until;) await sleep(5);
    return { count, watching: true };
  });
  setTimeout(() => { value = 'done'; count++; }, 1500);
  const started = performance.now();
  const result = await wait(30_000);
  assert.equal(result.status, 'matched');
  assert.ok(performance.now() - started < 2100, 'well before the next scheduled read');
  assert.ok(reads() <= 6, `${reads()} reads`);
  await sleep(10);
  assert.ok(calls.at(-1) === 'changes', 'the watch is closed');
});

test('text appearing unannounced, even at the very end, is found', async () => {
  let value = 'working';
  const { wait } = waiter(async method => method === 'snapshot' ? text(value) : { count: 0, watching: true });
  setTimeout(() => { value = 'done'; }, 950);
  assert.equal((await wait(1000)).status, 'matched');
});

test('a busy app is not read back to back, however much it announces', async () => {
  let count = 0;
  const { wait, reads } = waiter(async method => {
    if (method === 'snapshot') { await sleep(300); return text('working'); }
    return { count: ++count, watching: true };
  });
  await wait(2400);
  assert.ok(reads() <= 5, `${reads()} reads of 300ms in 2400ms`);
});

test('cancelling ends the wait at once and frees the session', async () => {
  const controller = new AbortController();
  const { wait, tool, reads } = waiter(async method => { if (method === 'snapshot') return text('working'); throw new Error('unsupported'); });
  const started = performance.now();
  setTimeout(() => controller.abort(), 400);
  await assert.rejects(wait(30_000, controller.signal), error => error instanceof Error && error.name === 'AbortError');
  assert.ok(performance.now() - started < 800);
  const before = reads();
  await sleep(400);
  assert.equal(reads(), before, 'no reads continue in the background');
  assert.equal((await tool.call('observe', { app: 'Log' }) as any).id, 's');
});

test('momentary read failures are waited out; lost targets are not', async () => {
  const fail = (code: string) => Object.assign(new Error(code), { code, delivery: 'notDispatched' });
  let failures = 2;
  const recovering = waiter(async method => { if (method === 'snapshot') { if (failures-- > 0) throw fail('DriverBusy'); return text('done'); } throw new Error('unsupported'); });
  assert.equal((await recovering.wait(5000)).status, 'matched');
  const stuck = waiter(async () => { throw fail('DriverTimeout'); });
  const result = await stuck.wait(300);
  assert.deepEqual([result.status, result.dispatched, result.observationError, 'snapshot' in result], ['notObserved', false, 'DriverTimeout', false]);
  const gone = waiter(async () => { throw fail('AppClosed'); });
  await assert.rejects(gone.wait(5000), /AppClosed/);
});
