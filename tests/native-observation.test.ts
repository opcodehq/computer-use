import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
for (const [name, sources] of [['rules', []], ['traversal', ['Traversal.swift']]] as const)
// Bun ignores the skip option of node:test, so choose the function instead.
(process.platform === 'darwin' ? test : test.skip)(`native observation ${name}`, { timeout: 120_000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'cu-native-'));
  try {
    const binary = join(directory, 'checks');
    const built = spawnSync('xcrun', ['swiftc', '-swift-version', '5', '-O', '-parse-as-library', '-framework', 'ApplicationServices',
      join(root, 'native/macos/Observation.swift'), ...sources.map(source => join(root, 'native/macos', source)), join(root, `tests/native/${name === 'rules' ? 'observation' : name}-checks.swift`), '-o', binary], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const run = spawnSync(binary, { encoding: 'utf8' });
    assert.equal(run.stdout.trim(), 'ok', run.stderr);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
