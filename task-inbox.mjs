// 成员收件箱（借鉴 CAO 的 assign + inbox 投递；agentA 2026-11-30，隔离模块）
//
// 设计：
// - 只追加事件、纯投影：状态全部由事件日志推出，重启后重放即可恢复，不起定时器。
// - 每个收件人一条 FIFO 队列；收件人空闲且手上没有「已投递未确认」的消息时，才投下一封。
// - 状态：pending（排队）→ delivered（已交给运行器启动回合）→ acked（回合确实启动）/ failed。
//   对外三态沿用 CAO：pending / delivered / failed；acked 归入 delivered（附 acked:true）。
// - 重投：delivered 但超过 retryAfterMs 仍未 ack（回合没启动）才重投，最多 maxAttempts 次，之后 failed。
//   已 ack 的绝不自动重投——回合可能已经动过文件，交给「状态未确认」流程由人核对。
// - 幂等：同一 msgId 重复入队只算一次。
//
// 事件（type / payload）：
//   inbox_enqueue {msgId, from, to, kind, body, taskId?, dispatchId?}
//   inbox_deliver {msgId, attempt}
//   inbox_ack     {msgId, turnId}
//   inbox_fail    {msgId, reason}

export const INBOX_EVENT_TYPES = Object.freeze(['inbox_enqueue', 'inbox_deliver', 'inbox_ack', 'inbox_fail']);
const DEFAULTS = { retryAfterMs: 30_000, maxAttempts: 3 };

export function projectInbox(events) {
  const msgs = new Map();
  let seq = 0;
  for (const ev of events) {
    if (!INBOX_EVENT_TYPES.includes(ev.type)) continue;
    const p = ev.payload || {};
    const at = Date.parse(ev.ts);
    const m = msgs.get(p.msgId);
    if (ev.type === 'inbox_enqueue') {
      if (m || !p.msgId || !p.to) continue; // 幂等 + 基本校验
      msgs.set(p.msgId, { msgId: p.msgId, from: p.from ?? null, to: p.to, kind: p.kind ?? 'assign', body: p.body ?? '',
        taskId: p.taskId ?? null, dispatchId: p.dispatchId ?? null, order: seq++, enqueuedAt: at,
        state: 'pending', attempts: 0, lastDeliveredAt: null, acked: false, turnId: null, reason: null });
    } else if (!m || m.state === 'failed') {
      continue;
    } else if (ev.type === 'inbox_deliver') {
      if (m.acked) continue;
      m.state = 'delivered'; m.attempts = Math.max(m.attempts + 1, p.attempt ?? 0); m.lastDeliveredAt = at;
    } else if (ev.type === 'inbox_ack') {
      if (m.state !== 'delivered') continue; // 没投递过的 ack 不认
      m.acked = true; m.turnId = p.turnId ?? null;
    } else if (ev.type === 'inbox_fail') {
      if (m.acked) continue; // 已启动的回合不能被判投递失败
      m.state = 'failed'; m.reason = p.reason ?? 'unknown';
    }
  }
  return msgs;
}

// 给出本时刻应执行的动作：投递哪些、判哪些失败。调用方把返回的事件落盘后再真正启动回合。
// idle: 当前空闲成员集合（由服务端按「每成员运行表」给出）
export function planDeliveries(events, { idle, now = Date.now(), ...opts } = {}) {
  const { retryAfterMs, maxAttempts } = { ...DEFAULTS, ...opts };
  const msgs = projectInbox(events);
  const byTo = new Map();
  for (const m of [...msgs.values()].sort((a, b) => a.order - b.order)) {
    if (!byTo.has(m.to)) byTo.set(m.to, []);
    byTo.get(m.to).push(m);
  }
  const out = [];
  const iso = new Date(now).toISOString();
  for (const [to, queue] of byTo) {
    const inflight = queue.find(m => m.state === 'delivered' && !m.acked);
    if (inflight) {
      if (now - inflight.lastDeliveredAt < retryAfterMs) continue; // 还在等回合启动
      if (inflight.attempts >= maxAttempts) {
        out.push({ ts: iso, type: 'inbox_fail', payload: { msgId: inflight.msgId, reason: `投递 ${inflight.attempts} 次回合均未启动` } });
        // 失败后本轮不顺延下一封，给人看一眼；下次规划自然轮到下一封
        continue;
      }
      if (!idle?.has(to)) continue;
      out.push({ ts: iso, type: 'inbox_deliver', payload: { msgId: inflight.msgId, attempt: inflight.attempts + 1 } });
      continue;
    }
    if (!idle?.has(to)) continue;
    const next = queue.find(m => m.state === 'pending');
    if (next) out.push({ ts: iso, type: 'inbox_deliver', payload: { msgId: next.msgId, attempt: 1 } });
  }
  return out;
}

// 给侧栏/接口用的摘要
export function inboxView(events) {
  return [...projectInbox(events).values()].map(({ msgId, from, to, kind, taskId, state, attempts, acked, reason }) =>
    ({ msgId, from, to, kind, taskId, state, attempts, acked, reason }));
}
