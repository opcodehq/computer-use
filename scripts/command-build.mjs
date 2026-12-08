import { readFile } from 'node:fs/promises';

/** How the command is bundled. It starts for every agent and preview connection, and loading its
 * dependencies from one file instead of hundreds roughly halves that. Optional ones stay separate. */
export async function commandBuild() {
  const { optionalDependencies, devDependencies } = JSON.parse(await readFile('package.json', 'utf8'));
  return { entryPoints: ['src/tool/cli.ts'], bundle: true, platform: 'node', format: 'esm', external: Object.keys({ ...optionalDependencies, ...devDependencies }), legalComments: 'eof',
    banner: { js: `#!/usr/bin/env bun\nimport { createRequire as bundledRequire } from 'node:module'; const require = bundledRequire(import.meta.url);` } };
}
