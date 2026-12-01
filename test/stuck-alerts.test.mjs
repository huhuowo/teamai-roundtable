import assert from 'node:assert/strict';
import { stuckAlerts, projectSummaries } from '../progress-summary.mjs';

const T0 = Date.parse('2026-11-30T12:00:00Z');
const ts = s => new Date(T0 + s * 1000).toISOString();
const log = [
  { ts: ts(0), type: 'turn_start', turnId: 't1', member: 'agentA' },
  { ts: ts(10), type: 'tool_start', turnId: 't1', payload: { callId: 'c', kind: 'exec' } },
];
let pass = 0; const ok = (n, f) => { f(); pass++; console.log('PASS', n); };

ok('1 未满 120 秒不推', () => assert.equal(stuckAlerts(log, { now: T0 + 100_000, activeTurnIds: ['t1'] }).length, 0));
ok('2 满 120 秒推一次，带成员与最后步骤', () => {
  const a = stuckAlerts(log, { now: T0 + 131_000, activeTurnIds: ['t1'] });
  assert.equal(a.length, 1); assert.equal(a[0].member, 'agentA'); assert.equal(a[0].step, '运行命令');
});
ok('3 记过提醒后不重复推；提醒本身不重置侧栏静默计时', () => {
  const a = stuckAlerts(log, { now: T0 + 131_000, activeTurnIds: ['t1'] })[0];
  const logged = [...log, { ts: ts(131), type: 'note', payload: { kind: 'stuck_notice', turnId: 't1', since: a.since } }];
  assert.equal(stuckAlerts(logged, { now: T0 + 600_000, activeTurnIds: ['t1'] }).length, 0);
  const cards = projectSummaries(logged, { now: T0 + 300_000, activeTurnIds: ['t1'] });
  assert.equal(cards.at(-1).stuck, true);
  assert.ok(cards.at(-1).sinceLastEventMs >= 290_000);
});
ok('4 恢复动静后再次静默，会再推一次', () => {
  const a = stuckAlerts(log, { now: T0 + 131_000, activeTurnIds: ['t1'] })[0];
  const more = [...log, { ts: ts(131), type: 'note', payload: { kind: 'stuck_notice', turnId: 't1', since: a.since } },
    { ts: ts(200), type: 'tool_end', turnId: 't1', payload: { callId: 'c', ok: true } }];
  assert.equal(stuckAlerts(more, { now: T0 + 250_000, activeTurnIds: ['t1'] }).length, 0);
  assert.equal(stuckAlerts(more, { now: T0 + 321_000, activeTurnIds: ['t1'] }).length, 1);
});
ok('5 已结束或不在运行表里的回合不推（重启后残留的未确认回合）', () => {
  assert.equal(stuckAlerts([...log, { ts: ts(20), type: 'final', turnId: 't1' }], { now: T0 + 999_000, activeTurnIds: ['t1'] }).length, 0);
  assert.equal(stuckAlerts(log, { now: T0 + 999_000, activeTurnIds: [] }).length, 0);
});
console.log(`stuck-alerts: ${pass}/5 PASS`);
