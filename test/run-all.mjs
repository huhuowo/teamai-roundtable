import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  'engineering.test.mjs',
  'turn-timeout.test.mjs',
  'decision-request.test.mjs',
  'decision-followup.test.mjs',
  'lobby-history.test.mjs',
  'progress-summary.test.mjs',
  'stuck-alerts.test.mjs',
  'task-inbox.test.mjs',
  'card-staging.test.mjs',
  'context-flow.test.mjs',
  'context-snapshot.test.mjs',
  'materials-race.test.mjs',
  'live-config.test.mjs',
  'background-during-chat.test.mjs',
  'concurrent-dispatch.test.mjs',
  'v32-ux-upgrades.test.mjs',
  'frontend-scope.test.mjs',
  'claude-context.test.mjs',
  'agy-context.test.mjs',
  'roundtable-auto.test.mjs',
  'relay-isolation.test.mjs',
  'live-catalog-seats.test.mjs',
];

let passed = 0;
for (const file of suites) {
  const fullPath = path.join(testDir, file);
  const start = Date.now();
  try {
    const out = execFileSync(process.execPath, [fullPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const failedLine = out.split(/\r?\n/).find(line => /^\s*FAIL\b/.test(line));
    if (failedLine) {
      console.error(`FAIL ${file}: ${failedLine}`);
      process.exitCode = 1;
      continue;
    }
    passed += 1;
    console.log(`PASS ${file} (${Date.now() - start}ms)`);
  } catch (err) {
    console.error(`FAIL ${file} (exit ${err.status ?? 'unknown'})`);
    if (err.stdout) console.error(err.stdout.trim());
    if (err.stderr) console.error(err.stderr.trim());
    process.exitCode = 1;
  }
}

console.log(`\nSummary: ${passed}/${suites.length} suites passed.`);
if (passed !== suites.length) process.exit(1);
