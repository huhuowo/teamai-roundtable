// 阶段/定时摘要卡（表格第 3 支柱「定时 Log」）。
// 纯投影：只从事件日志推出，不起定时器、不写文件，所以重启后同样的日志得到同样的卡片。
// 触发：阶段（写/改文件、运行命令、子代理结束）｜定时（回合运行中每 intervalMs 一张）｜结束（final/error/interrupt）
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const QUIET_MS = 120_000;
const labels = { read: '读取文件', write: '写入文件', edit: '编辑文件', exec: '运行命令', subagent: '委派子代理' };
const STAGE_KINDS = new Set(['write', 'edit', 'exec']);
const END = { final: '回合完成', error: '回合失败', interrupt: '回合中断' };

export function projectSummaries(events, { now = Date.now(), intervalMs = DEFAULT_INTERVAL_MS, limit = 30, activeTurnIds = null } = {}) {
  const turns = new Map();
  const cards = [];
  const snap = (t, at, trigger, extra = {}) => cards.push({
    turnId: t.turnId, member: t.member, at: new Date(at).toISOString(), trigger, step: t.step,
    writtenPaths: [...t.written].slice(-8), commands: { ok: t.cmdOk, failed: t.cmdFail, unknown: t.cmdUnknown },
    stuck: at - t.lastAt >= QUIET_MS, sinceLastEventMs: Math.max(0, at - t.lastAt), ...extra,
  });
  // 两个事件之间补定时卡：从上一张卡起每 intervalMs 一张，截止 until
  const fillTicks = (t, until) => {
    while (t.nextTick <= until) { snap(t, t.nextTick, '定时'); t.nextTick += intervalMs; }
  };

  for (const ev of events) {
    const at = Date.parse(ev.ts);
    if (!Number.isFinite(at) || !ev.turnId) continue;
    let t = turns.get(ev.turnId);
    if (ev.type === 'turn_start') {
      t = { turnId: ev.turnId, member: ev.member ?? ev.payload?.member ?? null, startAt: at, lastAt: at,
        nextTick: at + intervalMs, step: '回合开始', open: new Map(), written: new Set(),
        cmdOk: 0, cmdFail: 0, cmdUnknown: 0, ended: false };
      turns.set(ev.turnId, t);
      continue;
    }
    if (!t || t.ended) continue;
    fillTicks(t, at);
    const p = ev.payload || {};
    if (ev.type === 'tool_start' && p.callId) {
      t.open.set(p.callId, { kind: p.kind, path: p.path });
      t.step = labels[p.kind] || '调用工具';
    } else if (ev.type === 'tool_end' && t.open.has(p.callId)) {
      const tool = t.open.get(p.callId);
      t.open.delete(p.callId);
      const res = p.ok === true ? '已完成' : p.ok === false ? '失败' : '结果未确认';
      if (p.ok === true && (tool.kind === 'write' || tool.kind === 'edit') && typeof tool.path === 'string') t.written.add(tool.path);
      if (tool.kind === 'exec') { if (p.ok === true) t.cmdOk++; else if (p.ok === false) t.cmdFail++; else t.cmdUnknown++; }
      t.step = (labels[tool.kind] || '工具调用') + res;
      t.lastAt = at;
      if (STAGE_KINDS.has(tool.kind)) { snap(t, at, '阶段'); t.nextTick = at + intervalMs; }
      continue;
    } else if (ev.type === 'subagent_end') {
      t.step = '子代理已结束'; t.lastAt = at; snap(t, at, '阶段'); t.nextTick = at + intervalMs; continue;
    } else if (END[ev.type]) {
      t.step = END[ev.type]; t.lastAt = at; t.ended = true; snap(t, at, '结束'); continue;
    }
    t.lastAt = at;
  }
  const active = activeTurnIds === null ? null : new Set(activeTurnIds);
  for (const t of turns.values()) if (!t.ended && (!active || active.has(t.turnId))) fillTicks(t, now);
  cards.sort((a, b) => a.at.localeCompare(b.at));
  return cards.slice(-limit);
}

// 群推送（用户 2026-11-30 定：只在「疑似卡住」时推群，阶段/定时/结束卡只留侧栏）。
// 每段静默只推一次：已推过的记成 note{kind:'stuck_notice', turnId, since}，turnId 放 payload 里，
// 不放顶层，免得这条提醒本身被当成回合事件、把静默计时重置。重启后照日志判重，不会重复推。
export function stuckAlerts(events, { now = Date.now(), activeTurnIds = [] } = {}) {
  const active = new Set(activeTurnIds);
  const turns = new Map();
  const notified = new Set();
  for (const ev of events) {
    if (ev.type === 'note' && ev.payload?.kind === 'stuck_notice') { notified.add(ev.payload.turnId + '@' + ev.payload.since); continue; }
    const at = Date.parse(ev.ts);
    if (!ev.turnId || !Number.isFinite(at)) continue;
    if (ev.type === 'turn_start') { turns.set(ev.turnId, { turnId: ev.turnId, member: ev.member ?? null, lastAt: at, step: '回合开始', ended: false }); continue; }
    const t = turns.get(ev.turnId);
    if (!t || t.ended) continue;
    t.lastAt = at;
    if (ev.type === 'tool_start') t.step = labels[ev.payload?.kind] || '调用工具';
    if (END[ev.type]) t.ended = true;
  }
  return [...turns.values()]
    .filter(t => !t.ended && active.has(t.turnId) && now - t.lastAt >= QUIET_MS && !notified.has(t.turnId + '@' + t.lastAt))
    .map(t => ({ turnId: t.turnId, member: t.member, step: t.step, since: t.lastAt, quietMs: now - t.lastAt }));
}
