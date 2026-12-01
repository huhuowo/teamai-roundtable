import assert from 'node:assert/strict';
import { projectSummaries } from '../progress-summary.mjs';

const T0 = Date.parse('2026-11-30T10:00:00Z');
const at = s => new Date(T0 + s * 1000).toISOString();
const ev = (s, type, payload = {}, turnId = 't1', member = 'zhaowei') => ({ ts: at(s), type, payload, turnId, member });
const I = 60_000; // 定时间隔 1 分钟，便于测

// 1. 阶段卡：写文件成功、命令失败各一张；读文件不出卡
let c = projectSummaries([
  ev(0, 'turn_start'),
  ev(5, 'tool_start', { callId: 'a', kind: 'read', path: 'x.md' }), ev(6, 'tool_end', { callId: 'a', ok: true }),
  ev(10, 'tool_start', { callId: 'b', kind: 'write', path: 'out.txt' }), ev(12, 'tool_end', { callId: 'b', ok: true }),
  ev(20, 'tool_start', { callId: 'c', kind: 'exec' }), ev(25, 'tool_end', { callId: 'c', ok: false }),
  ev(30, 'final'),
], { now: T0 + 3600_000, intervalMs: I });
assert.deepEqual(c.map(x => x.trigger), ['阶段', '阶段', '结束']);
assert.deepEqual(c[0].writtenPaths, ['out.txt']);
assert.equal(c[1].step, '运行命令失败');
assert.deepEqual(c[2].commands, { ok: 0, failed: 1, unknown: 0 });
assert.equal(c[2].step, '回合完成');

// 2. 定时卡 + 卡住：开了工具后 5 分钟无事件，未结束
c = projectSummaries([ev(0, 'turn_start'), ev(10, 'tool_start', { callId: 'a', kind: 'exec' })],
  { now: T0 + 300_000, intervalMs: I });
assert.equal(c.length, 5);
assert.ok(c.every(x => x.trigger === '定时'));
assert.equal(c[0].stuck, false);          // 第 60s，距上次事件 50s
assert.equal(c.at(-1).stuck, true);       // 第 300s，距上次事件 290s
assert.equal(c.at(-1).step, '运行命令');

// 3. 阶段卡会重置定时：第 50s 写文件，下一张定时卡在 110s 而不是 60s
c = projectSummaries([ev(0, 'turn_start'),
  ev(40, 'tool_start', { callId: 'w', kind: 'edit', path: 'a.js' }), ev(50, 'tool_end', { callId: 'w', ok: true })],
  { now: T0 + 115_000, intervalMs: I });
assert.deepEqual(c.map(x => [x.trigger, x.at]), [['阶段', at(50)], ['定时', at(110)]]);

// 4. 结束后不再出定时卡；重放同一日志结果一致（可重启恢复）
const log = [ev(0, 'turn_start'), ev(30, 'interrupt')];
const a = projectSummaries(log, { now: T0 + 3600_000, intervalMs: I });
const b = projectSummaries(log, { now: T0 + 3600_000, intervalMs: I });
assert.deepEqual(a, b);
assert.deepEqual(a.map(x => x.step), ['回合中断']);

// 5. 多成员交错、按时间排序；结果未确认的写入不算已改文件
c = projectSummaries([
  ev(0, 'turn_start', {}, 't1', 'zhaowei'), ev(1, 'turn_start', {}, 't2', 'yan'),
  ev(2, 'tool_start', { callId: 'p', kind: 'write', path: 'q.txt' }, 't2', 'yan'), ev(3, 'tool_end', { callId: 'p' }, 't2', 'yan'),
  ev(4, 'final', {}, 't1', 'zhaowei'), ev(5, 'final', {}, 't2', 'yan'),
], { now: T0 + 10_000, intervalMs: I });
assert.deepEqual(c.map(x => x.member), ['yan', 'zhaowei', 'yan']);
assert.equal(c[0].step, '写入文件结果未确认');
assert.deepEqual(c[0].writtenPaths, []);

console.log('progress-summary: 5/5 PASS');
