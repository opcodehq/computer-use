import { test } from 'node:test';
import assert from 'node:assert/strict';
import { present, presentSnapshot } from '../src/tool/present.js';
import type { Snapshot } from '../src/shared/contracts.js';

type Node = Snapshot['nodes'][number];
type Shown = Record<string, unknown>;
const help = 'See ../refinement-review-feedback.md (it also covers native sensitivity-classification errors).';
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const node = (ref: string, role: string, depth: number, extra: Partial<Node> = {}): Node =>
  ({ ref, role, name: '', value: '', enabled: true, focused: false, actions: [], depth, ...extra });
const snapshotOf = (nodes: Node[]): Snapshot =>
  ({ id: 'r1', source: 'ax', app: 'Sample', pid: 7, windowId: 3, title: 'Sample window', truncated: false, nodes });

// --- Secure descendants -----------------------------------------------------

const marker = 'private-value', ordinary = 'Ordinary paragraph that stays readable';
const placements: [string, Partial<Node>][] = [
  ['value', { value: marker }], ['name', { name: marker }], ['name and value', { name: marker, value: marker }],
];
const secured = (child: Partial<Node>) => snapshotOf([
  node('r1:0', 'AXWindow', 0, { name: 'Sample window' }),
  node('r1:1', 'AXSecureTextField', 1, { name: 'Passcode', value: '[secure]', actions: ['focus'] }),
  node('r1:2', 'AXStaticText', 2, child),
  // A sibling of the secure field, so not covered by it.
  node('r1:3', 'AXStaticText', 1, { value: ordinary }),
]);
/** The caller's own query may be echoed back; that reveals nothing. */
const hides = (shown: unknown, route: string) => {
  const { query: _echo, ...content } = shown as Shown;
  assert.ok(!JSON.stringify(content).includes(marker), `${route} exposed text inside a secure field. ${help}`);
};
const refs = (shown: unknown) => ((shown as Shown).nodes as Node[]).map(({ ref }) => ref);

for (const [where, child] of placements) {
  test(`compact masks a secure descendant's ${where}`, () => {
    for (const view of [{}, { includeText: true }, { query: marker }]) hides(presentSnapshot(secured(child), view), `compact ${JSON.stringify(view)}`);
  });

  test(`full detail masks a secure descendant's ${where}`, () => {
    hides(presentSnapshot(secured(child), { detail: 'full' }), 'detail full');
    hides(present('desktop_observe', secured(child), { detail: 'full' }), 'desktop_observe detail full');
  });

  test(`a full-detail query neither finds nor shows a secure descendant's ${where}`, () => {
    for (const shown of [presentSnapshot(secured(child), { detail: 'full', query: marker }),
      present('desktop_observe', secured(child), { detail: 'full', query: marker })]) {
      hides(shown, 'detail full with query');
      assert.ok(!refs(shown).includes('r1:2'), `Matching the query confirms what the secure field holds. ${help}`);
    }
  });

  test(`wait matches mask a secure descendant's ${where}`, () => {
    // With and without the text waited for: each picks the excerpt differently.
    for (const input of [{}, { waitText: marker }])
      hides(present('desktop_wait', { snapshot: secured(child), matchedRefs: ['r1:2'] }, input), `desktop_wait ${JSON.stringify(input)}`);
  });
}

test('masking secure descendants leaves ordinary text alone', () => {
  const raw = secured({ value: marker });
  const full = presentSnapshot(raw, { detail: 'full' });
  assert.deepEqual((full.nodes as Node[]).find(({ ref }) => ref === 'r1:3'), raw.nodes[3]);
  assert.deepEqual(refs(presentSnapshot(raw, { detail: 'full', query: 'Ordinary' })), ['r1:3']);
  assert.ok((presentSnapshot(raw).text as string[]).includes(ordinary));
  const waited = present('desktop_wait', { snapshot: raw, matchedRefs: ['r1:3'] }, { waitText: 'Ordinary' }) as Shown;
  assert.deepEqual(waited.matches, [{ ref: 'r1:3', role: 'AXStaticText', text: ordinary }]);
  // Presenting must not alter the session's own copy, which actions validate against.
  assert.equal(raw.nodes[2]!.value, marker);
});

// --- UTF-8 size limits ------------------------------------------------------

// One UTF-16 unit but three UTF-8 bytes each, so length is not size.
const cjk = (start: string, length: number) => start + '漢'.repeat(length - start.length);
const draft = cjk('稿', 8_000);
const paragraphs = ['一', '二', '三'].map(start => cjk(start, 8_000));
const tabName = (index: number) => cjk(String.fromCharCode(0x5000 + index), 80);
const heavy = () => snapshotOf([
  node('r1:window', 'AXWindow', 0, { name: 'Sample window' }),
  node('r1:editor', 'AXTextArea', 1, { name: 'Draft', value: draft, actions: ['setValue', 'insertText', 'focus'] }),
  ...paragraphs.map((value, index) => node(`r1:text${index}`, 'AXStaticText', 1, { value })),
  node('r1:strip', 'AXTabGroup', 1),
  ...Array.from({ length: 60 }, (_, index) =>
    node(`r1:tab${index}`, 'AXRadioButton', 2, { subrole: 'AXTabButton', name: tabName(index), value: index === 5 ? '1' : '0', actions: ['AXPress'] })),
]);

/** What stays actionable however little room there is. */
function keepsControls(shown: Shown) {
  const controls = shown.controls as Shown[], tabs = shown.tabs as Shown[];
  assert.deepEqual(controls.map(({ ref }) => ref), ['r1:editor'], `The editor must survive with its exact ref. ${help}`);
  assert.deepEqual([controls[0]!.role, controls[0]!.name, controls[0]!.actions], ['AXTextArea', 'Draft', ['setValue', 'insertText', 'focus']], help);
  assert.deepEqual(tabs.map(({ ref }) => ref), Array.from({ length: 60 }, (_, index) => `r1:tab${index}`), `Text gives way before tabs do. ${help}`);
  assert.deepEqual(tabs.filter(({ selected }) => selected).map(({ ref }) => ref), ['r1:tab5'], help);
}

/** Every cut is announced, and by the field that describes it. */
function admitsCuts(shown: Shown) {
  const text = (shown.text ?? []) as string[], omitted = (shown.omitted ?? {}) as Shown;
  const [editor] = shown.controls as Shown[];
  assert.match(String(shown.more), /partial/i, `A cut view must say it is partial. ${help}`);
  assert.equal(text.length + Number(omitted.textLines ?? 0), paragraphs.length, `Missing lines must be counted. ${help}`);
  if (text.some(line => !paragraphs.includes(line))) assert.equal(omitted.textClipped, true, `Shortened lines must be signalled. ${help}`);
  if (editor!.value !== draft) assert.equal(editor!.valueLength, draft.length, `A shortened editor must give its real length. ${help}`);
}

const routes: [string, number, () => unknown][] = [
  ['presentSnapshot includeText', 96_000, () => presentSnapshot(heavy(), { includeText: true })],
  ['desktop_observe includeText', 96_000, () => present('desktop_observe', heavy(), { includeText: true })],
  ['desktop_inspect', 96_000, () => present('desktop_inspect', heavy())],
  ['presentSnapshot compact', 32_000, () => presentSnapshot(heavy())],
  ['desktop_observe compact', 32_000, () => present('desktop_observe', heavy())],
];
for (const [route, cap, run] of routes) {
  test(`${route} fits ${cap} UTF-8 bytes`, () => {
    const bytes = size(run());
    assert.ok(bytes <= cap, `${bytes} bytes exceeds ${cap}: the cap must bound text, values and tabs, not only the control count. ${help}`);
  });
  test(`${route} keeps exact controls and announces what it cut`, () => {
    const shown = run() as Shown;
    keepsControls(shown);
    admitsCuts(shown);
  });
}

test('reading still reads: the cap is not met by dropping the text', () => {
  const shown = presentSnapshot(heavy(), { includeText: true });
  assert.ok((shown.text as string[] | undefined)?.length, `No text left. ${help}`);
  assert.ok(size(shown) > 32_000, `Reading shows more than the compact view can hold. ${help}`);
});

test('text that fits is whole and not called partial', () => {
  const shown = presentSnapshot(snapshotOf([node('r1:window', 'AXWindow', 0), node('r1:text', 'AXStaticText', 1, { value: paragraphs[0]! })]), { includeText: true });
  assert.deepEqual(shown.text, [paragraphs[0]]);
  assert.ok(!('omitted' in shown) && !('more' in shown), help);
});
