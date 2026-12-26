import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopTool, pointAction } from '../src/tool/service.js';
import { present } from '../src/tool/present.js';

// Bun ignores the skip option of node:test, so choose the function instead.
const macTest = process.platform === 'darwin' ? test : test.skip;
const pixels = { data: 'AAAA', mimeType: 'image/jpeg', width: 1280, height: 800, current: true };
const nodes = [
  { ref: 's1:0', role: 'AXButton', name: 'Save', value: '', enabled: true, actions: ['AXPress'], depth: 1, frame: { x: 0, y: 0, width: 10, height: 10 } },
  { ref: 's1:1', role: 'AXTextField', name: 'Name', value: '', enabled: true, actions: ['focus', 'setValue'], depth: 1 },
  { ref: 's1:2', role: 'AXSecureTextField', name: 'Password', value: '[secure]', enabled: true, actions: ['focus'], depth: 1 },
];
const shot = (id: string) => ({ id, source: 'ax', pid: 42, title: 'Canvas', truncated: false, nodes: nodes.map(node => ({ ...node, ref: node.ref.replace('s1', id) })) });

function fixture(options: { nativeBatch?: boolean; batch?: (args: Record<string, unknown>) => unknown } = {}) {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  let count = 0;
  const tool = new DesktopTool(async (method, args = {}) => {
    calls.push({ method, args });
    if (method === 'apps') return [{ pid: 42, name: 'Canvas' }];
    if (method === 'snapshot') return shot(`s${++count}`);
    if (method === 'observe') return { ...shot(`s${++count}`), image: pixels, imageScale: 0.5 };
    if (method === 'execute') return { status: 'dispatchedUnverified', route: 'background' };
    if (method === 'batch' && options.batch) return options.batch(args);
    throw new Error(method);
  }, undefined, undefined, undefined, { nativeBatch: options.nativeBatch });
  return { tool, calls };
}
const get = (value: unknown, key: string) => Reflect.get(value as object, key);

test('point actions translate to helper actions and reject malformed input', () => {
  assert.deepEqual(pointAction({ kind: 'click', x: 3, y: 4 }), { kind: 'clickPoint', x: 3, y: 4 });
  assert.deepEqual(pointAction({ kind: 'doubleClick', x: 3, y: 4 }), { kind: 'clickPoint', x: 3, y: 4, count: 2 });
  assert.deepEqual(pointAction({ kind: 'rightClick', x: 3, y: 4 }), { kind: 'clickPoint', x: 3, y: 4, button: 'right' });
  assert.deepEqual(pointAction({ kind: 'drag', x: 1, y: 2, toX: 3, toY: 4 }), { kind: 'dragPoint', x: 1, y: 2, toX: 3, toY: 4 });
  assert.deepEqual(pointAction({ kind: 'scroll', x: 1, y: 2, dy: 3 }), { kind: 'scrollPoint', x: 1, y: 2, dx: 0, dy: 3 });
  assert.deepEqual(pointAction({ kind: 'key', key: 'Meta+a' }), { kind: 'pressKey', key: 'Meta+a' });
  for (const bad of [{ kind: 'click', x: 1 }, { kind: 'click', x: NaN, y: 1 }, { kind: 'type', text: '' }, { kind: 'key', key: 'rm -rf' }, { kind: 'tap' }, null])
    assert.throws(() => pointAction(bad));
});

macTest('an image observation returns pixels with the same snapshot', async () => {
  const { tool, calls } = fixture();
  const result = await tool.call('observe', { app: 'Canvas', image: true });
  assert.equal(get(get(result, 'snapshot'), 'id'), 's1');
  assert.deepEqual(get(result, 'image'), { base64: 'AAAA', mimeType: 'image/jpeg', width: 1280, height: 800 });
  assert.deepEqual(calls.map(call => call.method), ['apps', 'observe']);
  // What the model reads keeps the picture and compacts the controls.
  const shown = present('desktop_observe', result, { app: 'Canvas', image: true });
  assert.equal(get(get(shown, 'image'), 'base64'), 'AAAA');
  assert.ok(Array.isArray(get(get(shown, 'snapshot'), 'controls')));
});

macTest('a pointer point action needs an image observation and dispatches once', async () => {
  const { tool, calls } = fixture();
  const plain = await tool.call('observe', { app: 'Canvas' }) as { id: string };
  await assert.rejects(tool.call('point', { app: 'Canvas', snapshotId: plain.id, action: { kind: 'click', x: 5, y: 6 } }), /image=true/);
  assert.ok(!calls.some(call => call.method === 'execute'));
  const seen = await tool.call('observe', { app: 'Canvas', image: true });
  const id = get(get(seen, 'snapshot'), 'id');
  const result = await tool.call('point', { app: 'Canvas', snapshotId: id, image: true, policy: 'takeover', action: { kind: 'click', x: 5, y: 6 } });
  const sent = calls.filter(call => call.method === 'execute');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.args, { snapshotId: id, action: { kind: 'clickPoint', x: 5, y: 6 }, policy: 'takeover' });
  assert.equal(get(result, 'status'), 'dispatchedUnverified');
  assert.equal(get(get(result, 'image'), 'mimeType'), 'image/jpeg');
  // The old image is spent: its pixels no longer describe the window.
  await assert.rejects(tool.call('point', { app: 'Canvas', snapshotId: id, action: { kind: 'click', x: 5, y: 6 } }));
});

macTest('keyboard point actions work without pixels', async () => {
  const { tool, calls } = fixture();
  const seen = await tool.call('observe', { app: 'Canvas' }) as { id: string };
  await tool.call('point', { app: 'Canvas', snapshotId: seen.id, action: { kind: 'key', key: 'Enter' } });
  assert.deepEqual(calls.find(call => call.method === 'execute')!.args.action, { kind: 'pressKey', key: 'Enter' });
});

test('a helper-side batch is one request and adopts the returned observation', async () => {
  let sent: Record<string, unknown> | undefined;
  const { tool, calls } = fixture({ nativeBatch: true, batch: args => { sent = args; return { status: 'completed', completed: 3, total: 3, steps: [{ index: 0, kind: 'focus' }], snapshot: { ...shot('s9'), image: pixels } }; } });
  const seen = await tool.call('observe', { app: 'Canvas' }) as { id: string };
  const result = await tool.call('batch', { app: 'Canvas', snapshotId: seen.id, steps: [
    { tool: 'execute', ref: 's1:1', operation: 'setValue', text: 'Ada' },
    { tool: 'click', ref: 's1:0' },
    { tool: 'point', action: { kind: 'key', key: 'Enter' }, settleMs: 400 },
  ] });
  assert.equal(calls.filter(call => call.method === 'batch').length, 1);
  assert.ok(!calls.some(call => call.method === 'execute'));
  assert.deepEqual(sent!.steps, [
    { kind: 'setValue', ref: 's1:1', text: 'Ada' },
    { kind: 'backgroundClick', ref: 's1:0' },
    { kind: 'pressKey', key: 'Enter', settleMs: 400 },
  ]);
  assert.equal(get(result, 'status'), 'completed');
  assert.equal(get(get(result, 'snapshot'), 'id'), 's9');
  assert.equal(get(result, 'image'), undefined);
  // The returned observation is the one the next call must name.
  const next = await tool.call('batch', { app: 'Canvas', snapshotId: 's9', steps: [{ tool: 'click', ref: 's9:0' }] });
  assert.equal(get(next, 'status'), 'completed');
});

test('a helper-side batch refuses bad steps before anything is sent', async () => {
  const { tool, calls } = fixture({ nativeBatch: true, batch: () => ({ status: 'completed', completed: 1, total: 1, steps: [] }) });
  const seen = await tool.call('observe', { app: 'Canvas' }) as { id: string };
  const run = (steps: unknown[]) => tool.call('batch', { app: 'Canvas', snapshotId: seen.id, steps });
  await assert.rejects(run([{ tool: 'type', ref: 's1:2', text: 'secret' }]), /non-secure/);
  await assert.rejects(run([{ tool: 'click', ref: 'nope' }]));
  await assert.rejects(run([{ tool: 'point', action: { kind: 'click', x: 1, y: 2 } }]), /image=true/);
  await assert.rejects(run(Array.from({ length: 17 }, () => ({ tool: 'click', ref: 's1:0' }))));
  await assert.rejects(tool.call('batch', { app: 'Canvas', snapshotId: 'stale', steps: [{ tool: 'click', ref: 's1:0' }] }));
  assert.ok(!calls.some(call => call.method === 'batch'));
});

test('a helper-side batch that fails mid-request is never reported as not sent', async () => {
  const { tool } = fixture({ nativeBatch: true, batch: () => { throw Object.assign(new Error('Helper timed out'), { delivery: 'unknown' }); } });
  const seen = await tool.call('observe', { app: 'Canvas' }) as { id: string };
  const result = await tool.call('batch', { app: 'Canvas', snapshotId: seen.id, steps: [{ tool: 'click', ref: 's1:0' }] });
  assert.equal(get(result, 'status'), 'stopped');
  assert.equal(get(result, 'delivery'), 'unknown');
  // Refs are spent until a fresh observation.
  await assert.rejects(tool.call('batch', { app: 'Canvas', snapshotId: seen.id, steps: [{ tool: 'click', ref: 's1:0' }] }));
});
