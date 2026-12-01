const QUIET_MS = 120_000;
const labels = { read: '读取文件', write: '写入文件', edit: '编辑文件', exec: '运行命令', subagent: '委派子代理' };

export function projectProgress(events, nodes, now = Date.now(), tasks = []) {
  const turns = new Map(nodes.filter(node => node.type === 'member' && node.turnId)
    .map(node => [node.turnId, { lastAt: Date.parse(node.since), open: new Map(), written: new Set(), phase: '等待进程' }]));
  for (const { turnId, ts, type, payload } of events) {
    const row = turns.get(turnId);
    if (!row) continue;
    if (type === 'turn_start') {
      row.task = payload?.task;
    } else if (type === 'note' && payload?.kind === 'process') {
      row.phase = '进程已启动';
    } else if (type === 'note' && payload?.kind === 'runner_issue') {
      row.phase = payload.code === 'connection' ? '运行器报告连接异常' : '运行器报告错误';
    } else if (type === 'tool_start' && payload?.callId) {
      row.open.set(payload.callId, { kind: payload.kind, path: payload.path });
      row.phase = labels[payload.kind] || '调用工具';
    } else if (type === 'tool_end' && row.open.has(payload?.callId)) {
      const tool = row.open.get(payload.callId);
      row.open.delete(payload.callId);
      if (payload.ok === true && ['write', 'edit'].includes(tool.kind) && typeof tool.path === 'string') {
        row.written.add(tool.path);
      }
      row.phase = (labels[tool.kind] || '工具调用') + (payload.ok === true ? '已完成' : payload.ok === false ? '失败' : '结果未确认');
    } else if (type === 'subagent_start' || type === 'subagent_end') {
      row.phase = type === 'subagent_start' ? '子代理已启动' : '子代理已结束';
    } else if (['final', 'error', 'interrupt'].includes(type)) {
      row.phase = { final: '回合完成', error: '回合失败', interrupt: '回合中断' }[type];
      if (type === 'final' && row.task?.role === 'reviewer' &&
          typeof payload?.reviewDecision?.reason === 'string') {
        row.reviewReason = payload.reviewDecision.reason.slice(0, 400);
      }
      if (type === 'final' && row.task && payload?.structuredParseFailed) {
        row.phase = row.task.role === 'reviewer' ? '回合完成，未自动登记验收' : '回合完成，未自动登记交付';
      }
    } else {
      continue;
    }
    const at = Date.parse(ts);
    if (Number.isFinite(at)) row.lastAt = Math.max(row.lastAt || 0, at);
  }
  return nodes.filter(node => node.type === 'member' && turns.has(node.turnId)).map(node => {
    const row = turns.get(node.turnId);
    const openTool = [...row.open.values()].at(-1);
    const card = row.task?.dispatchId == null ? null : tasks.find(task =>
      task.id === row.task.taskId && (task.dispatchId ?? task.submissionRevision ?? task.revision) === row.task.dispatchId);
    const sinceLastEventMs = Number.isFinite(row.lastAt) ? Math.max(0, now - row.lastAt) : null;
    return {
      member: node.id, state: node.state, sinceLastEventMs,
      phase: node.state === 'running' && openTool ? labels[openTool.kind] || '调用工具' : row.phase,
      quiet: node.state === 'running' && sinceLastEventMs !== null && sinceLastEventMs >= QUIET_MS,
      writtenPaths: [...row.written].slice(-8),
      role: row.task?.role ?? null,
      evidence: row.task?.role === 'executor' && typeof card?.evidence === 'string' ? card.evidence.slice(0, 400) : null,
      reviewReason: row.reviewReason ?? null,
    };
  });
}
