import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HELPER_PROTOCOL, driverRepair, helperOutdated, inspectDriver } from '../src/tool/runtime.js';
import { readiness } from '../src/tool/doctor.js';

const unix = process.platform === 'win32' ? test.skip : test;
const node = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim();

unix('installed driver entry runs its own copy of the proxy and names what is missing', async () => {
  const { installShim } = await import('../scripts/driver-shim.mjs' as string);
  const dir = await mkdtemp(join(tmpdir(), 'cu shim $() '));
  try {
    const checkout = join(dir, 'checkout'), runtime = join(dir, 'run time');
    await writeFile(checkout, 'console.log(JSON.stringify(process.argv.slice(2)))');
    const { shim, proxy } = await installShim(runtime, checkout, node);
    await rm(checkout); // The checkout that ran the install is gone.
    assert.doesNotMatch(await readFile(shim, 'utf8'), /checkout/);
    assert.equal(spawnSync(shim, ['--shutdown'], { encoding: 'utf8' }).stdout.trim(), '["--shutdown"]');
    // A host without node on PATH falls back to the interpreter recorded at install.
    assert.equal(spawnSync(shim, ['x'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout.trim(), '["x"]');
    assert.deepEqual(inspectDriver(shim), { kind: 'shim', missing: [] });
    assert.equal(driverRepair(shim), undefined);

    await rm(proxy);
    const broken = spawnSync(shim, [], { encoding: 'utf8' });
    assert.equal(broken.status, 78);
    assert.match(broken.stderr, /helper-proxy\.mjs is missing\. Run cu install --shim-only/);
    assert.deepEqual(inspectDriver(shim), { kind: 'shim', missing: [proxy] });
    const report = readiness({ platform: 'darwin', executable: true, driver: shim, credential: { source: 'savedFile' }, error: 'The native driver stopped. Restart the app; do not replay the last action.' });
    const check = report.checks.find(item => item.name === 'Native driver')!;
    assert.equal(check.state, 'required');
    assert.ok(check.detail.includes(proxy) && check.detail.includes('cu install --shim-only'));
    assert.doesNotMatch(report.checks.find(item => item.name === 'Accessibility')!.detail, /native driver stopped/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

unix('a shim from an older install that points into a deleted checkout is detected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cu-shim-'));
  try {
    const shim = join(dir, 'desktop-driver'), gone = join(dir, 'worktree/dist/helper-proxy.mjs');
    await writeFile(shim, `#!/bin/sh\nexec '${node}' '${gone}'\n`, { mode: 0o755 });
    assert.deepEqual(inspectDriver(shim), { kind: 'shim', missing: [gone] });
    assert.match(driverRepair(shim)!, /no longer exists\. Run cu install --shim-only/);
    await writeFile(join(dir, 'binary'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    assert.deepEqual(inspectDriver(join(dir, 'binary')), { kind: 'binary' });
    assert.deepEqual(inspectDriver(join(dir, 'absent')), { kind: 'missing' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a helper that reports no protocol, or a lower one, is named as outdated', () => {
  assert.match(helperOutdated({ accessibility: true })!, /older than this CLI \(helper protocol unreported, CLI expects 2\)\. Run cu install/);
  assert.match(helperOutdated({ protocol: HELPER_PROTOCOL - 1 })!, /helper protocol 1/);
  assert.match(helperOutdated({ protocol: '2' })!, /unreported/);
  assert.equal(helperOutdated({ protocol: HELPER_PROTOCOL }), undefined);
  assert.equal(helperOutdated({ protocol: HELPER_PROTOCOL + 1 }), undefined);

  const input = { platform: 'darwin', executable: true, credential: { source: 'savedFile' } };
  const helper = { accessibility: true, permissionOwner: 'Opcode' };
  const old = readiness({ ...input, status: { permissions: helper } });
  assert.equal(old.ready, false);
  assert.match(old.checks.find(item => item.name === 'Helper version')!.detail, /Run cu install/);
  const current = readiness({ ...input, status: { permissions: { ...helper, protocol: HELPER_PROTOCOL } } });
  assert.equal(current.ready, true);
  assert.equal(current.checks.find(item => item.name === 'Helper version')!.state, 'ok');
  // A standalone development driver is not the installed helper and has no version to compare.
  const standalone = readiness({ ...input, status: { permissions: { accessibility: true } } });
  assert.equal(standalone.ready, true);
  assert.equal(standalone.checks.some(item => item.name === 'Helper version'), false);
});
