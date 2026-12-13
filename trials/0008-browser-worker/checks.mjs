// Trial 0008: runs each automated check of issue #407, one script after the other.
//
// - worker.mjs: checks 1, 2, 3, 4, 5 and 9 against run-server in the Playwright image.
// - screencast.mjs: checks 6 and 7.
// - relogin.mjs: check 8, on DBOS on PGlite and on an in-memory engine.
// - steel.mjs: check 10.
//
// Run: node checks.mjs. Each script prints PASS, FAIL and INFO lines and a RESULT line.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let failed = 0;
for (const script of ['worker.mjs', 'screencast.mjs', 'relogin.mjs', 'steel.mjs']) {
  console.log(`== ${script}`);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { stdio: 'inherit' });
  if (run.status !== 0) failed += 1;
}
console.log(failed === 0 ? 'RESULT: all scripts passed' : `RESULT: ${failed} script(s) failed`);
process.exit(failed === 0 ? 0 : 1);
