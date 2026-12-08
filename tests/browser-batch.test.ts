import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

// Keep real-browser fixtures out of the shared runner's process state. Partition
// the cases so isolation does not require increasing the existing timeout.
const slow = ["a page that stops responding", "looking up refs", "dependent steps|one call|time running out|a failed step"];
const groups = [...slow, `^(?!${slow.join("|")}).*`];
for (const pattern of groups) test(`browser batch cases: ${pattern}`, { timeout: 60_000 }, async () => {
  const result = await promisify(execFile)(process.execPath, ["test", "./tests/browser-batch.cases.ts", "--test-name-pattern", pattern], {
    timeout: 55_000,
    maxBuffer: 1024 * 1024,
  });
  const output = result.stdout + result.stderr;
  console.log(output);
  assert.match(output, /Ran [1-9]\d* tests? across/, "each group must select test cases");
  assert.match(output, /0 fail/);
});
