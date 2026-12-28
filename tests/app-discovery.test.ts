import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopTool } from '../src/tool/service.js';
import { resolveApp } from '../src/tool/apps.js';

const running = [
  { pid: 10, name: 'Wander', bundleId: 'test.wander', kind: 'regular', opensWebLinks: true, defaultBrowser: true },
  { pid: 20, name: 'Editor', bundleId: 'test.editor', kind: 'regular' },
  { pid: 21, name: 'Editor', bundleId: 'test.editor.dev', kind: 'regular' },
  { pid: 11, name: 'Wander', bundleId: 'test.wander.helper', kind: 'accessory' },
];
const fixture = () => {
  const calls: string[] = [];
  const tool = new DesktopTool(async (method, args) => {
    calls.push(method);
    if (method === 'apps') return running;
    if (method === 'windows') return [{ windowId: 7, title: '', pid: args?.pid }];
    if (method === 'snapshot') return { id: 's', source: 'ax', pid: args?.pid, windowId: 7, title: '', truncated: false, nodes: [] };
    if (method === 'previewFrame') return { pid: args?.pid, windowId: args?.windowId };
    throw new Error(method);
  });
  return { tool, calls };
};

test('apps lists regular apps with identity and adds accessories on request', async () => {
  const { tool } = fixture();
  assert.deepEqual(await tool.call('apps', {}), running.slice(0, 3));
  assert.deepEqual(await tool.call('apps', { includeAccessory: true }), running);
  // Drivers without metadata keep listing everything.
  const bare = new DesktopTool(async () => [{ pid: 1, name: 'term' }]);
  assert.deepEqual(await bare.call('apps', {}), [{ pid: 1, name: 'term' }]);
});

test('an ambiguous name fails with every candidate PID and never reads a window', async () => {
  const { tool, calls } = fixture();
  await assert.rejects(tool.call('windows', { app: 'editor' }), /2 running apps.*PID 20 "Editor" \(test\.editor, regular\); PID 21 "Editor" \(test\.editor\.dev, regular\)/);
  // A main app and its same-named helper stay ambiguous too.
  await assert.rejects(tool.call('windows', { app: 'Wander' }), /PID 10 .*PID 11 .*accessory/);
  assert.deepEqual(calls, ['apps', 'apps']);
});

test('a PID or exact bundle ID settles an ambiguous name', async () => {
  const { tool } = fixture();
  for (const app of ['21', 'test.editor.dev', 'TEST.EDITOR.DEV'])
    assert.equal((await tool.call('windows', { app }) as { pid: number }[])[0]!.pid, 21);
  assert.throws(() => resolveApp(running, 'test.edit'), /No running app matches.*Similar: PID 20/);
  assert.throws(() => resolveApp(running, 'absent'), /No running app matches.*desktop_apps/);
});

test('observations name their app and preview polling by PID never lists apps', async () => {
  const { tool, calls } = fixture();
  assert.equal((await tool.call('observe', { app: '10' }) as { app: string }).app, 'Wander');
  calls.length = 0;
  await tool.call('preview_frame', { app: '10', windowId: 7 });
  assert.deepEqual(calls, ['previewFrame']);
  await assert.rejects(tool.call('preview_frame', { app: 'Editor', windowId: 7 }), /2 running apps/);
});

const hasSwift = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc']).status === 0;
(hasSwift ? test : test.skip)('macOS discovery reads declared web support and orders apps and windows', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cu-discovery-'));
  try {
    await writeFile(join(directory, 'main.swift'), `
func schemes(_ groups: [String]...) -> [String: Any] { ["CFBundleURLTypes": groups.map { ["CFBundleURLSchemes": $0] }] }
precondition(Discovery.opensWebLinks(schemes(["HTTP"], ["custom", "https"])))
precondition(!Discovery.opensWebLinks(schemes(["https"])))
precondition(!Discovery.opensWebLinks(["CFBundleURLTypes": "malformed"]) && !Discovery.opensWebLinks([:]))
let apps = Discovery.appOrder([["pid": 1, "kind": "accessory"], ["pid": 2, "kind": "regular"], ["pid": 3, "kind": "accessory"], ["pid": 4, "kind": "regular"]])
precondition(apps.map { $0["pid"] as! Int } == [2, 4, 1, 3])
let windows = Discovery.windowOrder([
  ["windowId": 1, "subrole": "AXUnknown", "width": 1728.0, "height": 33.0],
  ["windowId": 2, "subrole": "AXStandardWindow", "width": 400.0, "height": 300.0],
  ["windowId": 3, "subrole": "AXStandardWindow", "width": 1728.0, "height": 1084.0],
  ["windowId": 4], ["windowId": 5, "main": true]])
precondition(windows.map { $0["windowId"] as! Int } == [5, 3, 2, 1, 4])
`);
    const binary = join(directory, 'check');
    const built = spawnSync('xcrun', ['swiftc', '-swift-version', '5', 'native/macos/Discovery.swift', join(directory, 'main.swift'), '-o', binary], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const ran = spawnSync(binary, { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
