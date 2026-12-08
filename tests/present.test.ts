import { test } from 'node:test';
import assert from 'node:assert/strict';
import { present, presentSnapshot, readView } from '../src/tool/present.js';
import { DesktopTool } from '../src/tool/service.js';
import type { Snapshot } from '../src/shared/contracts.js';

type Node = Snapshot['nodes'][number];
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** A page of mostly empty layout, with the window's own tabs after it. */
function browser(sections = 48): Snapshot {
  const nodes: Node[] = [];
  const add = (depth: number, role: string, name = '', extra: Partial<Node> = {}) => {
    nodes.push({ ref: `s1:${nodes.length}`, role, name, value: '', enabled: true, focused: false, actions: [], depth, frame: { x: 10, y: 10, width: 50, height: 20 }, ...extra });
  };
  add(0, 'AXWindow', 'Reading', { focused: true, actions: ['AXRaise'], frame: { x: 0, y: 0, width: 1000, height: 800 } });
  add(1, 'AXWebArea', 'Page');
  for (let section = 1; section <= sections; section++) {
    for (let i = 0; i < 40; i++) add(2 + i % 20, 'AXGroup');
    add(22, 'AXStaticText', '', { value: `Item ${section} summary` });
    add(22, 'AXButton', 'Open', { actions: ['AXPress', 'AXShowMenu', 'AXScrollToVisible'], enabled: section % 12 !== 0 });
    add(23, 'AXStaticText', '', { value: 'Open' });
    add(22, 'AXLink', `Details ${section}`, { actions: ['AXPress'] });
  }
  add(2, 'AXTextField', 'Passphrase', { subrole: 'AXSecureTextField', value: '[secure]' });
  add(3, 'AXStaticText', '', { value: 'hunter2-leaked-by-a-child' });
  add(1, 'AXToolbar', 'Navigation');
  add(2, 'AXTabGroup', 'Tab strip');
  for (const [index, title] of ['Inbox', 'Notes', 'Notes', 'Map'].entries())
    add(3, 'AXRadioButton', title, { subrole: 'AXTabButton', value: index === 2 ? '1' : '0', actions: ['AXPress'] });
  add(2, 'AXTextField', 'Address', { value: 'https://example.invalid', actions: ['setValue', 'AXShowMenu', 'focus'] });
  add(1, 'AXButton', '', { subrole: 'AXCloseButton', actions: ['AXPress'] });
  return { id: 's1', source: 'ax', app: 'Wander', pid: 42, windowId: 7, title: 'Reading', windowOnScreen: true, truncated: false, observationErrors: 0, nodes };
}
const controls = (view: Record<string, unknown>) => view.controls as (Record<string, unknown> & { ref: string })[];

test('the default view is small, keeps the window target, and says what it left out', () => {
  const raw = browser();
  const view = presentSnapshot(raw);
  assert.ok(size(raw) > 300_000 && size(view) < 12_000, `${size(raw)} -> ${size(view)}`);
  assert.deepEqual([view.id, view.app, view.pid, view.windowId, view.title], ['s1', 'Wander', 42, 7, 'Reading']);
  assert.equal(controls(view).length, 60);
  assert.equal((view.omitted as any).controls, 48 * 2 + 3 - 60);
  assert.match(String(view.more), /Partial view/);
  assert.ok(!('nodes' in view) && !JSON.stringify(view).includes('"AXGroup"'));
});

test('tabs and window controls survive any amount of page content', () => {
  const view = presentSnapshot(browser(200));
  const tabs = view.tabs as { name: string; selected?: boolean; ref: string }[];
  assert.deepEqual(tabs.map(tab => tab.name), ['Inbox', 'Notes', 'Notes', 'Map']);
  assert.deepEqual(tabs.map(tab => tab.selected === true), [false, false, true, false]);
  assert.equal(new Set(tabs.map(tab => tab.ref)).size, 4);
  assert.ok(controls(view).some(control => control.name === 'Address'));
  assert.ok(controls(view).some(control => control.name === 'close button'));
  // A long bookmarks bar gives way to the page, not the other way round.
  const raw = browser(5);
  const bookmarks = Array.from({ length: 200 }, (_, i): Node => ({ ref: `s1:b${i}`, role: 'AXButton', name: `Bookmark ${i}`, value: '', enabled: true, actions: ['AXPress'], depth: 2 }));
  const crowded = presentSnapshot({ ...raw, nodes: [raw.nodes[0]!, ...bookmarks, ...raw.nodes.slice(1)] });
  assert.equal(controls(crowded).filter(control => /^Details/.test(String(control.name))).length, 5);
});

test('windows on another Space are presented like any other', () => {
  const raw = { ...browser(3), windowOnScreen: false };
  const { windowOnScreen, ...away } = presentSnapshot(raw);
  const { windowOnScreen: _, ...here } = presentSnapshot(browser(3));
  assert.equal(windowOnScreen, false);
  assert.deepEqual(away, here);
  const unplaced = presentSnapshot({ ...raw, nodes: raw.nodes.map(({ frame: _frame, ...node }) => node) });
  assert.equal(controls(unplaced).length, controls(here).length);
});

test('controls that share a label stay separate, exact and distinguishable', () => {
  const raw = browser(12);
  const open = controls(presentSnapshot(raw)).filter(control => control.name === 'Open');
  assert.equal(open.length, 12);
  assert.equal(new Set(open.map(control => control.ref)).size, 12);
  for (const control of open) assert.equal(raw.nodes.find(node => node.ref === control.ref)?.name, 'Open');
  assert.match(String(open[4]!.after), /Item 5 summary/);
  assert.deepEqual(open.map(control => control.enabled === false), open.map((_, i) => i === 11));
  // Being inside a scrolling or clickable wrapper changes none of that.
  const wrapped = { ...raw, nodes: raw.nodes.map(node => node.role === 'AXWebArea' ? { ...node, actions: ['AXScrollDownByPage', 'AXPress'] } : node) };
  assert.match(String(controls(presentSnapshot(wrapped)).filter(control => control.name === 'Open')[4]!.after), /Item 5 summary/);
});

test('a query searches the whole window before any limit applies', () => {
  const raw = browser(200);
  const found = presentSnapshot(raw, { query: 'details 187' });
  assert.deepEqual(controls(found).map(control => control.name), ['Details 187']);
  assert.ok(!('omitted' in found), 'nothing that matches was left out');
  assert.deepEqual(presentSnapshot(raw, { query: 'ITEM 199' }).text, ['Item 199 summary']);
  assert.equal((presentSnapshot(raw, { query: 'tab' }).tabs as unknown[]).length, 4);
  // Too many matches are still counted.
  assert.equal((presentSnapshot(raw, { query: 'open' }).omitted as any).controls, 140);
  assert.deepEqual(controls(presentSnapshot(raw, { query: 'absent everywhere' })), []);
});

test('secure values never appear, whatever is asked for', () => {
  const raw = browser(2);
  for (const view of [{}, { includeText: true }, { query: 'hunter2' }, { query: 'passphrase' }, { includeText: true, query: 'hunter2' }]) {
    const shown = JSON.stringify({ ...presentSnapshot(raw, view), query: undefined });
    assert.ok(!shown.includes('hunter2'), JSON.stringify(view));
  }
  for (const view of [{ detail: 'full' as const }, { detail: 'full' as const, query: 'hunter2' }])
    assert.ok(!JSON.stringify(presentSnapshot(raw, view).nodes).includes('hunter2'));
  const inside = raw.nodes.find(node => node.value.startsWith('hunter2'))!;
  assert.deepEqual((present('desktop_wait', { matchedRefs: [inside.ref], snapshot: raw }, { waitText: 'hunter2' }) as any).matches, []);
  const field = controls(presentSnapshot(raw)).find(control => control.name === 'Passphrase')!;
  assert.deepEqual([field.secure, field.actions, field.value], [true, undefined, undefined]);
});

test('partial scans and clipped text are never presented as complete', () => {
  const raw = browser(1);
  assert.equal('more' in presentSnapshot(raw), false);
  const partial = presentSnapshot({ ...raw, truncated: true, observationErrors: 2 });
  assert.deepEqual([partial.truncated, partial.observationErrors, typeof partial.more], [true, 2, 'string']);
  const long = { ...raw, nodes: [...raw.nodes, { ref: 's1:x', role: 'AXStaticText', name: '', value: 'word '.repeat(400), valueLength: 9000, enabled: true, actions: [], depth: 1 }] };
  assert.equal((presentSnapshot(long).omitted as any).textClipped, true);
  assert.equal((presentSnapshot(long, { includeText: true }).omitted as any).textClipped, true, 'the scan itself cut it');
  const editor = { ...raw, nodes: [...raw.nodes, { ref: 's1:e', role: 'AXTextArea', name: 'Body', value: 'x'.repeat(2000), valueLength: 12_345, enabled: true, focused: true, actions: ['setValue'], depth: 1 }] };
  const body = controls(presentSnapshot(editor)).find(control => control.name === 'Body')!;
  assert.equal(String(body.value).length, 400); assert.equal(body.valueLength, 12_345);
});

test('reading returns the text, and full detail returns the observation itself', () => {
  const raw = browser();
  const text = presentSnapshot(raw, { includeText: true }).text as string[];
  assert.equal(text.filter(line => /^Item \d+ summary$/.test(line)).length, 48);
  assert.equal((presentSnapshot(raw, { detail: 'full' }).nodes as Node[]).length, raw.nodes.length - 1, 'all but the secure field\'s child');
  const filtered = presentSnapshot(raw, { detail: 'full', query: 'details 4' }) as any;
  assert.ok(filtered.nodes.every((node: Node) => /Details \d*4/.test(node.name)));
  assert.equal(filtered.omitted.nodes + filtered.nodes.length, raw.nodes.length);
  const huge = { ...raw, nodes: Array.from({ length: 2500 }, (_, i) => ({ ...raw.nodes[0]!, ref: `s1:${i}`, value: '漢'.repeat(2000) })) };
  const bounded = presentSnapshot(huge, { detail: 'full' }) as any;
  assert.ok(size(bounded) < 520_000 && bounded.nodes.length > 10);
  assert.equal(bounded.omitted.nodes + bounded.nodes.length, 2500);
});

test('worst-case names stay within the byte cap and never split a character', () => {
  const raw = browser(0);
  const wide = Array.from({ length: 2000 }, (_, i): Node => ({ ref: `s1:w${i}`, role: 'AXButton', name: '😀'.repeat(60) + i, value: '漢😀'.repeat(300), enabled: true, actions: ['AXPress', 'setValue'], depth: 1 }));
  for (const view of [{}, { includeText: true }]) {
    const shown = presentSnapshot({ ...raw, nodes: [...raw.nodes, ...wide] }, view);
    assert.ok(size(shown) <= 96_000, String(size(shown)));
    assert.ok(!/\\ud[89a-f]/i.test(JSON.stringify(shown)), 'no lone surrogates');
    assert.equal((shown.omitted as any).controls + controls(shown).length, 2000 + 3);
  }
  assert.ok(size(presentSnapshot({ ...raw, nodes: [...raw.nodes, ...wide] })) <= 32_000);
  const essay = Array.from({ length: 400 }, (_, i): Node => ({ ref: `s1:t${i}`, role: 'AXStaticText', name: '', value: `${i}` + '漢'.repeat(400), enabled: true, actions: [], depth: 1 }));
  const busy = Array.from({ length: 60 }, (_, i): Node => ({ ref: `s1:r${i}`, role: 'AXRadioButton', subrole: 'AXTabButton', name: '漢'.repeat(80) + i, value: '0', enabled: true, actions: ['AXPress'], depth: 1 }));
  const full = presentSnapshot({ ...raw, nodes: [...raw.nodes, ...essay, ...busy, { ...wide[0]!, value: '漢'.repeat(9000), focused: true }] }, { includeText: true });
  assert.ok(size(full) <= 96_000, String(size(full)));
  assert.ok((full.omitted as any).textLines > 0);
});

test('dialogs and the focused control come before everything else', () => {
  const raw = browser(100);
  const dialog: Node[] = [{ ref: 's1:d', role: 'AXGroup', subrole: 'AXApplicationDialog', name: 'Confirm', value: '', enabled: true, actions: [], depth: 2 },
    { ref: 's1:ok', role: 'AXButton', name: 'Continue', value: '', enabled: true, actions: ['AXPress'], depth: 3 }];
  const at = raw.nodes.findIndex(node => node.role === 'AXToolbar');
  const focused: Node = { ref: 's1:f', role: 'AXGroup', name: '', value: '', enabled: true, focused: true, actions: ['focus'], depth: 2 };
  const view = presentSnapshot({ ...raw, nodes: [...raw.nodes.slice(0, at), ...dialog, focused, ...raw.nodes.slice(at)] });
  assert.ok(controls(view).some(control => control.ref === 's1:ok'));
  assert.equal(controls(view).find(control => control.ref === 's1:f')?.focused, true);
});

test('every result carrying an observation is shaped, and nothing else is', () => {
  const raw = browser(60);
  const acted = present('desktop_click', { status: 'dispatchedUnverified', dispatched: true, snapshot: raw }) as any;
  assert.deepEqual([acted.status, acted.dispatched, acted.snapshot.view], ['dispatchedUnverified', true, 'compact']);
  // Arguments of other tools are not view options.
  assert.equal((present('desktop_act', { snapshot: raw }, { query: 'nothing', detail: 'full' }) as any).snapshot.view, 'compact');
  const batch = present('desktop_batch', { status: 'stopped', steps: [{ status: 'a', snapshot: raw }, { status: 'b', snapshot: { ...raw, id: 's2' } }] }) as any;
  assert.deepEqual(batch.steps, [{ status: 'a' }, { status: 'b' }]);
  assert.equal(batch.snapshot.id, 's2');
  const refs = raw.nodes.filter(node => node.name === 'Open').map(node => node.ref);
  const waited = present('desktop_wait', { status: 'matched', matchedRefs: refs, snapshot: raw }, { waitText: 'Open' }) as any;
  assert.deepEqual([waited.matchedRefs.length, waited.matchedCount, waited.matches[0].text], [20, 60, 'Open']);
  const recovery = present('desktop_click', { status: 'recoveryRequired', recovery: { next: 'n', actions: raw.nodes.map(node => ({ ref: node.ref })) }, snapshot: raw }) as any;
  assert.equal(recovery.recovery.actions.length, recovery.snapshot.controls.length + recovery.snapshot.tabs.length);
  assert.ok(recovery.recovery.omittedActions > 0);
  for (const other of [[{ pid: 1 }], 'text', null, { frame: { data: 'x' } }, { status: 'notObserved', observationError: 'busy' }, { snapshot: { id: 'p', source: 'dom', nodes: [] } }])
    assert.deepEqual(present('desktop_apps', other), other);
});

test('view options are validated before anything is read', () => {
  for (const bad of [{ query: '' }, { query: ' ' }, { query: 'x'.repeat(201) }, { query: 1 }, { includeText: 'yes' }, { detail: 'raw' }]) assert.throws(() => readView(bad));
  assert.deepEqual(readView({ app: 'x' }), { query: undefined, includeText: undefined, detail: undefined });
});

test('a ref from the compact view acts on exactly that control, and only while fresh', async () => {
  let generation = 0;
  const sent: any[] = [], scans: any[] = [];
  const tool = new DesktopTool(async (method, args) => {
    if (method === 'apps') return [{ pid: 42, name: 'Wander' }];
    if (method === 'snapshot') {
      scans.push(args); const id = `g${++generation}`;
      const raw = browser(30);
      return { ...raw, id, nodes: raw.nodes.map((node, i) => ({ ...node, ref: `${id}:${i}` })) };
    }
    if (method === 'execute') { sent.push(args); return { delivery: 'dispatchedUnverified' }; }
    throw new Error(method);
  }, async () => { throw new Error('no model'); }, () => {}, 'background', { collapse: true, nodeLimit: 2500 });
  const observe = async () => present('desktop_observe', await tool.call('observe', { app: '42' })) as any;
  const execute = (view: any, ref: string) => tool.call('execute', { app: '42', snapshotId: view.id, ref, operation: 'press' });
  const first = await observe();
  assert.deepEqual(scans[0], { pid: 42, nodeLimit: 2500, collapse: true });
  const second = first.controls.filter((control: any) => control.name === 'Open')[1];
  await execute(first, second.ref);
  assert.deepEqual([sent[0].snapshotId, sent[0].action.ref], [first.id, second.ref]);
  // The action produced newer state, so the same ref is no longer good...
  await assert.rejects(execute(first, second.ref), /Stale snapshot/);
  const fresh = await observe();
  // ...not even alongside the newest snapshot ID, where it would name something else.
  await assert.rejects(execute(fresh, second.ref), /Ref does not support/);
  await assert.rejects(execute(fresh, 'Open'), /Ref does not support/);
  const disabled = fresh.controls.find((control: any) => control.enabled === false);
  await assert.rejects(execute(fresh, disabled.ref), /Ref does not support/);
  const secure = browser(30).nodes.findIndex(node => node.value === '[secure]');
  await assert.rejects(execute(fresh, `${fresh.id}:${secure}`), /Ref does not support/);
  assert.equal(sent.length, 1);
  // Controls the view left out remain in the session's own snapshot.
  const hidden = `${fresh.id}:${browser(30).nodes.map(node => node.name).lastIndexOf('Open')}`;
  await execute(fresh, hidden);
  assert.equal(sent.length, 2);
  await tool.call('observe', { app: '42', detail: 'full', includeText: true });
  assert.deepEqual(scans.at(-1), { pid: 42, windowId: 7, nodeLimit: 2500 });
  await tool.call('observe', { app: '42', includeText: true });
  assert.deepEqual(scans.at(-1), { pid: 42, windowId: 7, nodeLimit: 2500, collapse: true, textLimit: 20_000 });
});
