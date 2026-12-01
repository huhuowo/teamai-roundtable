import assert from 'node:assert/strict';
import { projectInbox, planDeliveries, inboxView } from '../task-inbox.mjs';

const T0 = Date.parse('2026-11-30T12:00:00Z');
const ts = s => new Date(T0 + s * 1000).toISOString();
const enq = (s, msgId, to, extra = {}) => ({ ts: ts(s), type: 'inbox_enqueue', payload: { msgId, from: '用户', to, body: msgId, ...extra } });
const ack = (s, msgId) => ({ ts: ts(s), type: 'inbox_ack', payload: { msgId, turnId: 't-' + msgId } });
const apply = (log, acts) => log.push(...acts);
let pass = 0; const ok = (name, fn) => { fn(); pass++; console.log('PASS', name); };

ok('1 两位成员并行：各自空闲时同时投递', () => {
  const log = [enq(0, 'a1', 'agentB'), enq(1, 'b1', 'agentD')];
  const acts = planDeliveries(log, { idle: new Set(['agentB', 'agentD']), now: T0 + 2000 });
  assert.deepEqual(acts.map(a => a.payload.msgId).sort(), ['a1', 'b1']);
});

ok('2 同一成员 FIFO：第一封未确认前不投第二封，确认后才投', () => {
  const log = [enq(0, 'a1', 'agentB'), enq(1, 'a2', 'agentB')];
  apply(log, planDeliveries(log, { idle: new Set(['agentB']), now: T0 + 2000 }));
  assert.equal(planDeliveries(log, { idle: new Set(['agentB']), now: T0 + 3000 }).length, 0);
  log.push(ack(4, 'a1'));
  const next = planDeliveries(log, { idle: new Set(['agentB']), now: T0 + 5000 });
  assert.deepEqual(next.map(a => a.payload.msgId), ['a2']);
});

ok('3 忙碌成员不投递，空闲后再投', () => {
  const log = [enq(0, 'a1', 'agentC')];
  assert.equal(planDeliveries(log, { idle: new Set(), now: T0 + 1000 }).length, 0);
  assert.equal(planDeliveries(log, { idle: new Set(['agentC']), now: T0 + 2000 }).length, 1);
});

ok('4 回合没启动：超时重投，3 次后判 failed，然后轮到下一封', () => {
  const log = [enq(0, 'a1', 'agentB'), enq(0, 'a2', 'agentB')];
  const idle = new Set(['agentB']);
  let t = 1;
  apply(log, planDeliveries(log, { idle, now: T0 + t * 1000 }));           // 第 1 次
  for (const s of [40, 80]) apply(log, planDeliveries(log, { idle, now: T0 + s * 1000 })); // 第 2、3 次
  assert.equal(projectInbox(log).get('a1').attempts, 3);
  const fail = planDeliveries(log, { idle, now: T0 + 120_000 });
  assert.equal(fail[0].type, 'inbox_fail');
  apply(log, fail);
  assert.equal(projectInbox(log).get('a1').state, 'failed');
  assert.deepEqual(planDeliveries(log, { idle, now: T0 + 121_000 }).map(a => a.payload.msgId), ['a2']);
});

ok('5 已确认启动的回合绝不自动重投，也不能被判失败', () => {
  const log = [enq(0, 'a1', 'agentD')];
  apply(log, planDeliveries(log, { idle: new Set(['agentD']), now: T0 + 1000 }));
  log.push(ack(2, 'a1'));
  assert.equal(planDeliveries(log, { idle: new Set(['agentD']), now: T0 + 3600_000 }).length, 0);
  log.push({ ts: ts(9), type: 'inbox_fail', payload: { msgId: 'a1', reason: 'x' } });
  const m = projectInbox(log).get('a1');
  assert.equal(m.state, 'delivered'); assert.equal(m.acked, true);
});

ok('6 幂等与重启恢复：重复入队只算一次，重放同一日志结果一致', () => {
  const log = [enq(0, 'a1', 'agentB'), enq(1, 'a1', 'agentB', { body: '篡改' })];
  assert.equal(projectInbox(log).size, 1);
  assert.equal(projectInbox(log).get('a1').body, 'a1');
  apply(log, planDeliveries(log, { idle: new Set(['agentB']), now: T0 + 2000 }));
  assert.deepEqual(inboxView(log), inboxView(JSON.parse(JSON.stringify(log))));
});

ok('7 未投递的 ack 不认；无 to 的消息拒收', () => {
  const log = [enq(0, 'a1', 'agentB'), ack(1, 'a1'), { ts: ts(2), type: 'inbox_enqueue', payload: { msgId: 'x' } }];
  assert.equal(projectInbox(log).get('a1').acked, false);
  assert.equal(projectInbox(log).has('x'), false);
});

console.log(`task-inbox: ${pass}/7 PASS`);
