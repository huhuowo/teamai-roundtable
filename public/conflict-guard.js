// 圆桌 v3 文件活动侧栏与 30 分钟碰撞告警模块（严格对齐冻结契约）
// 契约要点：
// 1. tool_start / tool_end 按 callId 成对追踪，绝不记录 exec 命令原文
// 2. 冲突告警：30 分钟窗口内，两位成员已知非空 path 相同且至少一方为 write/edit（双读不报，null 不报）
// 3. 缺 tool_end：清掉「正在写」，标记「工具结果未确认」，恢复回合时不自动重跑

export const DEFAULT_WINDOW_MS = 30 * 60 * 1000;

export function normalizePath(p) {
  if (typeof p !== 'string') return null;
  const trimmed = p.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '/').toLowerCase();
}

export function isWriteKind(kind) {
  return kind === 'write' || kind === 'edit';
}

export class ConflictGuard {
  constructor(windowMs = DEFAULT_WINDOW_MS) {
    this.windowMs = windowMs;
    /** @type {Array<{member:string, callId:string, kind:string, path:string|null, normPath:string|null, startTs:number, endTs:number|null, status:'active'|'done'|'failed'|'unconfirmed'}>} */
    this.records = [];
    // v3.1（agentA 2026-11-30）：同一成员对同一文件、同一批对方成员，窗口内只告警一次。
    // 之前每次 tool_start 都告警，一个人连改同一文件 10 次就刷 10 条，用户反馈「连续几十次」。
    /** @type {Map<string, {ts:number, others:Set<string>}>} */
    this.warned = new Map();
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    this.records = this.records.filter((r) => r.status === 'active' || (r.endTs ?? r.startTs) >= cutoff);
  }

  /**
   * 处理 tool_start 事件；若触发双成员读写/写写碰撞，返回时间线告警对象，否则返回 null
   */
  onToolStart({ member, callId, kind, path = null, parentCallId = null, ts = Date.now() }) {
    this.prune(ts);
    const normPath = normalizePath(path);
    const rec = {
      member,
      callId,
      kind,
      path: normPath ? String(path).trim() : null,
      normPath,
      startTs: ts,
      endTs: null,
      status: 'active',
      parentCallId: parentCallId || null,
    };
    this.records.push(rec);

    // 未知路径不判撞车
    if (!normPath) return null;

    // 找 30 分钟窗口内其他成员对同一路径的操作
    const others = this.records.filter(
      (r) => r.member !== member && r.normPath === normPath && (r.status === 'active' || (r.endTs ?? r.startTs) >= ts - this.windowMs)
    );
    if (!others.length) return null;

    // 必须至少一方为 write/edit（双读静默）
    const curIsWrite = isWriteKind(kind);
    const conflicting = others.filter((r) => curIsWrite || isWriteKind(r.kind));
    if (!conflicting.length) return null;

    const otherMembers = [...new Set(conflicting.map((r) => r.member))];
    const warnKey = `${member}|${normPath}`;
    const prev = this.warned.get(warnKey);
    if (prev && ts - prev.ts < this.windowMs && otherMembers.every((m) => prev.others.has(m))) return null;
    this.warned.set(warnKey, { ts, others: new Set([...(prev && ts - prev.ts < this.windowMs ? prev.others : []), ...otherMembers]) });
    const actionLabel = curIsWrite ? '写入/修改' : '读取';
    return {
      type: 'conflict_warning',
      ts,
      path: rec.path,
      member,
      otherMembers,
      text: `⚠️ 文件防撞车提示：${member} 正在${actionLabel} ${rec.path}（30 分钟内 ${otherMembers.join('、')} 也操作过该文件，保存前请核对版本）`,
    };
  }

  /**
   * 处理 tool_end 事件
   */
  onToolEnd({ callId, ok = true, ts = Date.now() }) {
    const rec = this.records.find((r) => r.callId === callId);
    if (!rec) return false;
    rec.endTs = ts;
    rec.status = ok ? 'done' : 'failed';
    return true;
  }

  /**
   * 回合结束或崩溃恢复时清理未收到 tool_end 的记录：清「正在写」，标「工具结果未确认」
   */
  markUnconfirmedForMember(member, ts = Date.now()) {
    let count = 0;
    for (const rec of this.records) {
      if (rec.member === member && rec.status === 'active') {
        rec.status = 'unconfirmed';
        rec.endTs = ts;
        count += 1;
      }
    }
    return count;
  }

  /**
   * 生成供默认折叠侧栏展示的活动摘要
   */
  getSidebarSnapshot(now = Date.now()) {
    this.prune(now);
    // v3.1（agentA 2026-11-30，用户要求「文件读写活动也要去重」）：
    // 同一成员 × 同一文件 × 读/写类别 合并成一行，带次数；有进行中的就显示进行中，否则显示最近一次的状态。
    // 无路径的 exec / subagent 按 成员 × kind × 所属子代理 合并。
    const groups = new Map();
    for (const r of this.records) {
      const cls = isWriteKind(r.kind) ? 'w' : r.kind;
      const key = `${r.member}|${cls}|${r.normPath || ''}|${r.normPath ? '' : (r.parentCallId || '')}`;
      const g = groups.get(key);
      if (!g) { groups.set(key, { rep: r, count: 1, lastTs: r.startTs }); continue; }
      g.count += 1;
      if (r.startTs >= g.lastTs) g.lastTs = r.startTs;
      if (g.rep.status !== 'active' && (r.status === 'active' || r.startTs >= g.rep.startTs)) g.rep = r;
    }
    return [...groups.values()].sort((a, b) => a.lastTs - b.lastTs).map(({ rep: r, count }) => {
      let badge = '最近操作';
      if (r.status === 'active') badge = isWriteKind(r.kind) ? '正在写' : '执行中';
      else if (r.status === 'unconfirmed') badge = '工具结果未确认';
      else if (r.status === 'failed') badge = '执行失败';
      else badge = isWriteKind(r.kind) ? '最近写过' : '最近读过';
      return {
        member: r.member,
        callId: r.callId,
        kind: r.kind,
        path: r.path,
        status: r.status,
        parentCallId: r.parentCallId || null,
        count,
        badge,
      };
    });
  }
}
