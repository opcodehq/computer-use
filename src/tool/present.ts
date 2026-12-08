import type { Snapshot } from '../shared/contracts.js';

/**
 * What a model is shown of an observation. The complete snapshot stays in the
 * session: every ref below is one of its refs, and actions validate against it.
 */
export type View = { query?: string; includeText?: boolean; detail?: 'compact' | 'full' };
type Node = Snapshot['nodes'][number];

const limits = { controls: 60, around: 30, tabs: 60, matches: 20, name: 80, focusedValue: 400, fullBytes: 500_000 };
const budgets = {
  brief: { lines: 60, line: 160, text: 1_500, bytes: 32_000 },
  reading: { lines: 1_000, line: 8_000, text: 24_000, bytes: 96_000 },
};
const controlRoles = new Set(['AXButton', 'AXCheckBox', 'AXColorWell', 'AXComboBox', 'AXDateField', 'AXDisclosureTriangle', 'AXIncrementor', 'AXLink',
  'AXMenuBarItem', 'AXMenuButton', 'AXMenuItem', 'AXPopUpButton', 'AXRadioButton', 'AXSearchField', 'AXSecureTextField', 'AXSlider', 'AXSwitch',
  'AXTextArea', 'AXTextField', 'AXTimeField']);
const usable = ['AXPress', 'AXConfirm', 'AXOpen', 'AXPick', 'AXIncrement', 'AXDecrement', 'setValue', 'insertText', 'visualClick', 'backgroundClick'];
/** Parts of another control, or window furniture nobody asks for. */
const furniture = new Set(['AXGrowArea', 'AXScrollBar', 'AXSplitter', 'AXValueIndicator', 'AXWindow']);
const rows = new Set(['AXOutlineRow', 'AXRow']);
const menus = new Set(['AXMenuBarItem', 'AXMenuButton', 'AXMenuItem', 'AXPopUpButton']);
const editors = new Set(['AXComboBox', 'AXSearchField', 'AXTextArea', 'AXTextField']);
const readable = new Set(['AXHeading', 'AXStaticText', 'VisualText']);

export function readView(input: Record<string, unknown>): View {
  const { query, includeText, detail } = input;
  if (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 200)) throw new Error('query must contain 1–200 characters.');
  if (includeText !== undefined && typeof includeText !== 'boolean') throw new Error('includeText must be true or false.');
  if (detail !== undefined && detail !== 'compact' && detail !== 'full') throw new Error('detail must be compact or full.');
  return { query: query as string | undefined, includeText: includeText as boolean | undefined, detail: detail as View['detail'] };
}

/** Never cut a character in half: hosts reject text with lone surrogates. */
const whole = (text: string) => text.replace(/^[\uDC00-\uDFFF]/, '').replace(/[\uD800-\uDBFF]$/, '');
const clip = (text: string, length: number) => text.length <= length ? text : `${whole(text.slice(0, length - 1))}…`;
const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
function excerpt(text: string, needle: string, length: number) {
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  if (text.length <= length || at < length / 2) return clip(text, length);
  const from = at - Math.floor(length / 3);
  return `…${clip(whole(text.slice(from)), length - 1)}`;
}
const isSecure = (node: Node) => node.value === '[secure]' || node.role === 'AXSecureTextField' || node.subrole === 'AXSecureTextField';
function insideSecure(nodes: Snapshot['nodes']) {
  const hidden = new Set<string>();
  let depth = Infinity;
  for (const node of nodes) {
    if (node.depth > depth) { hidden.add(node.ref); continue; }
    depth = isSecure(node) ? node.depth : Infinity;
  }
  return hidden;
}
const isControl = (node: Node) => !furniture.has(node.role) && (controlRoles.has(node.role) ||
  node.actions.some(action => usable.includes(action) || /^AXScroll\w+ByPage$/.test(action)) || (rows.has(node.role) && node.actions.length > 0));

function operations(node: Node): string[] {
  const has = (action: string) => node.actions.includes(action);
  return [has('AXPress') && 'press', has('visualClick') && 'click', has('setValue') && 'setValue', has('insertText') && 'insertText',
    has('focus') && (editors.has(node.role) || !has('AXPress')) && 'focus', menus.has(node.role) && has('AXShowMenu') && 'menu',
    node.actions.some(action => /^AXScroll\w+ByPage$/.test(action)) && 'scroll'].filter(operation => typeof operation === 'string');
}

type Item = { index: number; node: Node; name: string; own: boolean; page: boolean; modal: boolean; control: number; secure: boolean; visible: boolean };

/** Each node with what its ancestors and descendants say about it. */
function describe(snapshot: Snapshot): Item[] {
  const { nodes } = snapshot;
  const bounds = nodes[0]?.frame;
  const visible = ({ frame, depth }: Node) => !frame || !bounds || depth === 0 || (frame.width > 0 && frame.height > 0 &&
    frame.x < bounds.x + bounds.width && frame.x + frame.width > bounds.x && frame.y < bounds.y + bounds.height && frame.y + frame.height > bounds.y);
  const items: Item[] = [];
  const stack: Item[] = [];
  nodes.forEach((node, index) => {
    while (stack.length && stack[stack.length - 1]!.node.depth >= node.depth) stack.pop();
    const parent = stack[stack.length - 1];
    const item: Item = {
      index, node, name: squash(node.name), own: true, visible: visible(node),
      page: parent?.page || node.role === 'AXWebArea',
      modal: parent?.modal || (index > 0 && (node.role === 'AXSheet' || /Dialog|Alert/.test(node.subrole ?? ''))) || false,
      // The nearest control this node is part of. Scroll areas and clickable
      // wrappers hold whole pages, so being inside one says nothing.
      control: parent ? controlRoles.has(parent.node.role) ? parent.index : parent.control : -1,
      secure: parent?.secure || isSecure(node) || false,
    };
    items.push(item); stack.push(item);
  });
  for (const item of items) {
    if (item.name || !isControl(item.node)) continue;
    item.own = false;
    const words: string[] = [];
    for (let i = item.index + 1; i < nodes.length && nodes[i]!.depth > item.node.depth && words.length < 3; i++) {
      const word = squash(nodes[i]!.value || nodes[i]!.name);
      if (!items[i]!.secure && readable.has(nodes[i]!.role) && word && !words.includes(word)) words.push(word);
    }
    // "AXCloseButton" says what an unnamed window button is.
    item.name = words.join(' · ') || squash((item.node.subrole ?? '').replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2')).toLowerCase();
  }
  return items;
}

const isTab = (items: Item[], item: Item) => {
  if (item.page || item.node.role !== 'AXRadioButton' && item.node.role !== 'AXTab') return false;
  if (item.node.subrole === 'AXTabButton' || item.node.role === 'AXTab') return true;
  for (let i = item.index - 1, depth = item.node.depth; i >= 0; i--) {
    if (items[i]!.node.depth >= depth) continue;
    depth = items[i]!.node.depth;
    if (items[i]!.node.role === 'AXTabGroup') return true;
  }
  return false;
};

function matcher(query?: string) {
  const words = query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  return (...texts: string[]) => { const text = texts.join(' ').toLowerCase(); return words.every(word => text.includes(word)); };
}

/** For controls that share a name, the text each one follows in reading order. */
function contexts(items: Item[]) {
  const key = (item: Item) => `${item.node.role} ${item.name}`;
  const total = new Map<string, number>(), last = new Map<string, number>(), found = new Map<number, string>();
  for (const item of items) if (isControl(item.node)) total.set(key(item), (total.get(key(item)) ?? 0) + 1);
  const lines: { index: number; text: string }[] = [];
  for (const item of items) {
    if (!isControl(item.node)) {
      const text = squash(item.node.value || item.node.name);
      if (readable.has(item.node.role) && !item.secure && item.control < 0 && text) lines.push({ index: item.index, text });
    } else if (total.get(key(item))! > 1) {
      const since = last.get(key(item)) ?? -1;
      const near = lines.slice(-2).filter(line => line.index > since).map(line => line.text).join(' / ');
      if (near) found.set(item.index, clip(near, 60));
      last.set(key(item), item.index);
    }
  }
  return found;
}

/** Lower comes first when there is not room for everything. */
function rank(item: Item) {
  if (item.node.focused && item.node.role !== 'AXWindow') return 0;
  if (item.modal) return 1;
  // Wrappers that borrow a name from what is inside them, and nameless controls.
  if (!item.own && (item.node.role === 'AXGroup' || !item.name) || rows.has(item.node.role) && !item.name) return 5;
  if (!item.visible) return 4;
  // A long list should not hide the buttons around it.
  if (rows.has(item.node.role)) return 3.5;
  return item.page ? 3 : 2;
}

export function presentSnapshot(snapshot: Snapshot, view: View = {}): Record<string, unknown> {
  const matches = matcher(view.query);
  const { nodes, scan: _scan, observationErrors, windowListed, ...rest } = snapshot;
  if (view.detail === 'full') {
    // A secure field's own entry says it is there; nothing inside it is shown.
    const hidden = insideSecure(nodes);
    let found = hidden.size || view.query ? nodes.filter(node => !hidden.has(node.ref) && matches(node.role, node.name, isSecure(node) ? '' : node.value)) : nodes;
    // Hosts refuse oversized messages outright, which would lose all of it.
    for (let bytes; (bytes = Buffer.byteLength(JSON.stringify(found))) > limits.fullBytes;) found = found.slice(0, Math.floor(found.length * 0.95 * limits.fullBytes / bytes));
    if (found === nodes) return snapshot;
    return { ...snapshot, ...(view.query ? { query: view.query } : {}), nodes: found, omitted: { nodes: nodes.length - found.length } };
  }
  const budget = view.includeText ? budgets.reading : budgets.brief;
  const items = describe(snapshot);
  const controls: Item[] = [], tabs: Item[] = [];
  for (const item of items) {
    const { node } = item;
    const focused = node.focused === true && item.index > 0;
    if (!isControl(node) && !focused) continue;
    if (!matches(node.role, node.subrole ?? '', item.name, item.secure ? '' : node.value)) continue;
    (isTab(items, item) ? tabs : controls).push(item);
  }

  const lines: { text: string; visible: boolean }[] = [];
  for (const item of items) {
    const raw = item.node.value || item.node.name;
    const text = view.includeText ? raw.trim() : squash(raw);
    if (!readable.has(item.node.role) || item.secure || !text || isControl(item.node)) continue;
    // A control already says what its own label says.
    const owner = items[item.control];
    if (owner && !view.query && squash(`${owner.name} ${owner.node.value}`).includes(squash(raw))) continue;
    if (!matches(text) || lines[lines.length - 1]?.text === text) continue;
    lines.push({ text, visible: item.visible });
  }
  const first = view.query?.split(/\s+/).find(Boolean) ?? '';
  const chosen = new Map<number, string>();
  let used = 0, clipped = false;
  for (const wanted of [true, false]) for (const [index, line] of lines.entries()) {
    if (line.visible !== wanted || chosen.size >= budget.lines || used >= budget.text) continue;
    const text = excerpt(line.text, first, Math.max(20, Math.min(budget.line, budget.text - used)));
    if (text !== line.text) clipped = true;
    chosen.set(index, text); used += text.length;
  }
  // The scan itself may also have cut a long text short.
  clipped ||= nodes.some(node => node.valueLength !== undefined && readable.has(node.role));
  let text = [...chosen].sort(([a], [b]) => a - b).map(([, line]) => line);

  // Sorting is stable, so equals stay in reading order. Window controls give way
  // past a point, so a long bookmarks bar cannot crowd out the page.
  const ranked = [...controls].sort((a, b) => rank(a) - rank(b) || a.index - b.index);
  if (controls.some(item => item.page)) {
    const around = ranked.filter(item => rank(item) === 2);
    const surplus = new Set(around.slice(limits.around));
    ranked.splice(0, ranked.length, ...ranked.filter(item => !surplus.has(item)), ...surplus);
  }
  const after = contexts(items);
  const geometry = snapshot.source !== 'ax' || snapshot.accessibilityBackend === 'atspi';
  const showControl = (item: Item) => {
    const { node } = item;
    const available = view.includeText ? budget.line : node.focused ? limits.focusedValue : limits.name;
    const value = item.secure ? '' : node.value;
    const shown = clip(value, available);
    const actions = item.secure ? [] : operations(node);
    return {
      ref: node.ref, role: node.role, ...(item.name ? { name: clip(item.name, limits.name) } : {}),
      ...(after.has(item.index) ? { after: after.get(item.index) } : {}),
      ...(shown ? { value: shown } : {}), ...(shown !== value || node.valueLength !== undefined ? { valueLength: node.valueLength ?? value.length } : {}),
      ...(actions.length ? { actions } : {}), ...(node.enabled ? {} : { enabled: false }), ...(node.focused ? { focused: true } : {}),
      ...(item.secure ? { secure: true } : {}), ...(geometry && node.frame ? { frame: node.frame } : {}),
      ...(node.visualSource ? { visualSource: node.visualSource, detectionConfidence: node.detectionConfidence } : {}),
    };
  };
  const shownTabs = tabs.slice(0, limits.tabs).map(({ node, name }) => ({
    ref: node.ref, name: clip(name, limits.name), ...(['1', 'true'].includes(node.value) ? { selected: true } : {}), ...(node.enabled ? {} : { enabled: false }),
  }));
  const build = (count: number) => {
    const omitted = {
      ...(ranked.length > count ? { controls: ranked.length - count } : {}),
      ...(tabs.length > shownTabs.length ? { tabs: tabs.length - shownTabs.length } : {}),
      ...(lines.length > text.length ? { textLines: lines.length - text.length } : {}),
      ...(clipped ? { textClipped: true } : {}),
    };
    const partial = snapshot.truncated || Object.keys(omitted).length > 0;
    return {
      ...rest, ...(observationErrors ? { observationErrors } : {}), ...(windowListed === false ? { windowListed } : {}),
      view: 'compact', ...(view.query ? { query: view.query } : {}),
      ...(shownTabs.length ? { tabs: shownTabs } : {}),
      controls: ranked.slice(0, count).sort((a, b) => a.index - b.index).map(showControl),
      ...(text.length ? { text } : {}),
      ...(Object.keys(omitted).length ? { omitted } : {}),
      ...(partial ? { more: 'Partial view. desktop_observe with query finds a control or text, includeText reads more, detail "full" lists every element.' } : {}),
    };
  };
  let count = Math.min(limits.controls, ranked.length);
  let result = build(count);
  const oversized = () => Buffer.byteLength(JSON.stringify(result)) > budget.bytes;
  // Long field values go first when reading, long texts only if that is not enough.
  while (count > 1 && oversized()) result = build(count = Math.max(1, count - 10));
  while (text.length && oversized()) { text = text.slice(0, Math.floor(text.length * 0.8)); result = build(count); }
  return result;
}

const isSnapshot = (value: unknown): value is Snapshot => {
  if (!value || typeof value !== 'object') return false;
  const { id, pid, source, nodes } = value as Partial<Snapshot>;
  return typeof id === 'string' && typeof pid === 'number' && (source === 'ax' || source === 'visual') && Array.isArray(nodes);
};

/** Shape any tool's result for the model. Results without an observation pass through. */
export function present(tool: string, result: unknown, input: Record<string, unknown> = {}): unknown {
  // Elsewhere these names mean something else, or nothing.
  const view: View = tool === 'desktop_observe' ? readView(input) : tool === 'desktop_inspect' ? { includeText: true } : {};
  if (isSnapshot(result)) return presentSnapshot(result, view);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const value = { ...result } as Record<string, unknown>;
  const snapshot = isSnapshot(value.snapshot) ? value.snapshot : undefined;
  if (tool === 'desktop_batch' && Array.isArray(value.steps)) {
    // Only the state after the last step can still be acted on.
    const last = value.steps[value.steps.length - 1]?.snapshot;
    if (!snapshot && isSnapshot(last)) value.snapshot = presentSnapshot(last);
    value.steps = value.steps.map(step => step && typeof step === 'object' ? (({ snapshot: _stale, ...kept }) => kept)(step) : step);
  }
  if (!snapshot) return value;
  if (Array.isArray(value.matchedRefs)) {
    const wanted = String(input.waitText ?? '');
    const refs = value.matchedRefs as string[];
    const hidden = insideSecure(snapshot.nodes);
    const found = snapshot.nodes.filter(node => refs.includes(node.ref) && !hidden.has(node.ref)).slice(0, limits.matches);
    value.matches = found.map(node => ({ ref: node.ref, role: node.role, text: excerpt(node.value.includes(wanted) ? node.value : node.name, wanted, 200) }));
    value.matchedRefs = refs.slice(0, limits.matches);
    if (refs.length > limits.matches) value.matchedCount = refs.length;
  }
  const shown = presentSnapshot(snapshot, view);
  const recovery = value.recovery as { actions?: { ref: string }[] } | undefined;
  if (Array.isArray(recovery?.actions)) {
    const refs = new Set([shown.controls, shown.tabs].flat().map(control => (control as { ref: string } | undefined)?.ref));
    const actions = recovery.actions.filter(action => refs.has(action.ref));
    value.recovery = { ...recovery, actions, ...(actions.length < recovery.actions.length ? { omittedActions: recovery.actions.length - actions.length } : {}) };
  }
  return { ...value, snapshot: shown };
}
