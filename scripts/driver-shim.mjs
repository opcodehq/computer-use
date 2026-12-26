import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

/** The installed driver entry. It runs the helper proxy copied beside it, so deleting or moving the
 * checkout that ran the install cannot break it. Node is looked up when the shim runs because version
 * managers delete old interpreters; the interpreter that ran the install is only the fallback, for
 * hosts such as GUI apps whose PATH has no node. */
export function shimSource(recordedNode) {
  return `#!/bin/sh
# Written by cu install. Repair with: cu install --shim-only
proxy="$(cd "$(dirname "$0")" && pwd)/helper-proxy.mjs"
if [ ! -f "$proxy" ]; then echo "CU driver entry is broken: $proxy is missing. Run cu install --shim-only." >&2; exit 78; fi
node="$(command -v node 2>/dev/null || true)"
[ -x "$node" ] || node=${quote(recordedNode)}
if [ ! -x "$node" ]; then echo "CU driver entry needs Node.js: none on PATH and $node is gone. Install Node.js 20+, then run cu install --shim-only." >&2; exit 78; fi
exec "$node" "$proxy" "$@"
`;
}

/** Put the proxy and its shim in the runtime directory. Each file is replaced by rename so a running session never reads half a file. */
export async function installShim(directory, proxySource, recordedNode) {
  await mkdir(directory, { recursive: true });
  const proxy = join(directory, 'helper-proxy.mjs'), shim = join(directory, 'desktop-driver');
  await copyFile(proxySource, proxy + '.new');
  await rename(proxy + '.new', proxy);
  await writeFile(shim + '.new', shimSource(recordedNode), { mode: 0o755 });
  await rename(shim + '.new', shim);
  return { proxy, shim };
}
