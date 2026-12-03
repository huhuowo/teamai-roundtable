import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';

delete process.env.ROUNDTABLE_TIMEOUT_MS;
delete process.env.ROUNDTABLE_TASK_TIMEOUT_MS;
const { MEMBERS, runMemberTurn } = await import('../runners.mjs');

// A missing fixture executable still arms the real timer before spawn reports ENOENT.
MEMBERS.timeoutFixture = {
  runner: 'codex', available: true, bin: path.resolve('test/missing-timeout-fixture-cli'),
};
const timer = mock.method(globalThis, 'setTimeout');
try {
  for (const [options, expected] of [
    [{}, 600000],
    [{ turnKind: 'task' }, 1500000],
    [{ turnKind: 'engineering' }, 1500000],
    [{ turnKind: 'task', timeoutMs: 12345 }, 12345],
  ]) {
    timer.mock.resetCalls();
    await assert.rejects(runMemberTurn({ member: 'timeoutFixture', prompt: '', ...options }), { code: 'ENOENT' });
    assert.deepEqual(timer.mock.calls.map(call => call.arguments[1]), [expected]);
  }
} finally {
  timer.mock.restore();
}
console.log('PASS actual runner timer for discussion, task, and explicit override');
