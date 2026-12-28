import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, writeFile, cp, rename, rm, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { installModel } from './setup-model.mjs';
import { installShim } from './driver-shim.mjs';
if (process.platform !== 'darwin') throw new Error('macOS required.');
const nodeRuntime = execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).trim();
const root = fileURLToPath(new URL('..', import.meta.url));
const native = process.env.CU_NATIVE_DIR ?? resolve(root, 'native/macos/build');
const proxySource = join(root, 'dist/helper-proxy.mjs');
try { await access(proxySource); } catch { throw new Error('dist/helper-proxy.mjs is missing. Run bun run build, then retry.'); }
if (process.argv.includes('--shim-only')) {
  const { shim } = await installShim(native, proxySource, nodeRuntime);
  console.log(`Rewrote ${shim}. The helper app was not rebuilt.`);
  process.exit(0);
}
// CU_INSTALL_ROOT builds the bundle somewhere else for inspection or packaging. The running helper is then left alone.
const live = !process.env.CU_INSTALL_ROOT;
const owner = live ? join(homedir(), 'Library/Application Support/Opcode') : resolve(process.env.CU_INSTALL_ROOT);
const app = join(owner, 'CU Driver.app');
const staged = join(owner, 'CU Driver.staging.app');
await mkdir(owner, { recursive: true, mode: 0o700 });
const model = await installModel(join(owner, 'models'));
execFileSync('bash', ['scripts/build-native.sh'], { cwd: root, env: { ...process.env, CU_NATIVE_DIR: native }, stdio: 'inherit' });
await mkdir(join(staged, 'Contents/MacOS'), { recursive: true });
await mkdir(join(staged, 'Contents/Resources'), { recursive: true });
await cp(join(native, 'cu-helper'), join(staged, 'Contents/MacOS/cu-helper'));
await cp(join(native, 'permission-guide'), join(staged, 'Contents/MacOS/permission-guide'));
await cp(join(native, 'Opcode.icns'), join(staged, 'Contents/Resources/Opcode.icns'));
await writeFile(join(staged, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.opcodehq.cu.driver</string><key>CFBundleName</key><string>Opcode</string><key>CFBundleDisplayName</key><string>Opcode</string><key>CFBundleIconFile</key><string>Opcode.icns</string><key>CFBundleExecutable</key><string>cu-helper</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/><key>LSMinimumSystemVersion</key><string>14.0</string><key>NSHighResolutionCapable</key><true/></dict></plist>`);
await writeFile(join(staged, 'Contents/Resources/vision.json'), JSON.stringify({ runtime: nodeRuntime, script: join(root, 'dist/vision-worker.mjs'), model }), { mode: 0o600 });
const bundleID = 'com.opcodehq.cu.driver';
const identity = process.env.CU_CODESIGN_IDENTITY || '-';
const adhoc = identity === '-';
if (adhoc) console.warn('Warning: CU_CODESIGN_IDENTITY is not set, so the helper is ad-hoc signed and macOS may drop its Accessibility, Screen Recording and Input Monitoring grants after a rebuild.');
// A real identity gets the hardened runtime, which notarization requires. No entitlements are passed: the private
// frameworks the helper opens with dlopen are Apple-signed, which library validation allows, and it loads no
// third-party code, generates no executable memory and sends no Apple Events.
const sign = (path, identifier, extra = []) => execFileSync('codesign', ['--force', '--sign', identity, '--identifier', identifier, ...(adhoc ? [] : ['--options', 'runtime', '--timestamp']), ...extra, path], { stdio: 'inherit' });
sign(join(staged, 'Contents/MacOS/permission-guide'), `${bundleID}.permission-guide`);
// Ad-hoc code has no team to anchor a requirement, so pin it to the identifier; that is the most stable identity available without a certificate.
sign(staged, bundleID, adhoc ? ['--requirements', `=designated => identifier "${bundleID}"`] : []);
execFileSync('codesign', ['--verify', '--strict', staged], { stdio: 'inherit' });
// Stop only our helper, after a complete replacement is ready; no native app is touched.
const stopped = live ? spawnSync(nodeRuntime, [proxySource, '--shutdown'], { timeout: 10000, stdio: 'ignore' }) : { status: 0 };
if (stopped.status !== 0) throw new Error('Could not stop the previous helper. Finish active CU sessions, then retry cu install.');
const previous = app + '.previous';
await rm(previous, { recursive: true, force: true });
let existed = false;
try { await access(app); existed = true; await rename(app, previous); } catch (error) { if (error.code !== 'ENOENT') throw error; }
try { await rename(staged, app); } catch (error) { if (existed) await rename(previous, app); throw error; }
await installShim(native, proxySource, nodeRuntime);
console.log(live ? 'Mac helper and checksum-pinned YOLO model installed. Run cu permission, then cu capture-permission. Grant access to Opcode.' : `Mac helper bundle built in ${owner}. Nothing was installed for this user.`);
