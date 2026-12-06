export function projectRoundtableGraph({ members, events, activeTurnIds = [], responsibilities = {} }) {
  const active = new Set(activeTurnIds);
  const nodes = new Map(Object.entries(members).map(([id, member]) => [id, {
    id, type: 'member', parentId: null, role: member.role ?? null,
    threadId: null, modelReported: null, state: 'idle', since: null, pid: null,
    responsibilities: responsibilities[id] ?? [],
  }]));
  const latest = new Map();
  const children = new Map();
  for (const event of events) {
    const node = nodes.get(event.member);
    if (!node) continue;
    if (event.type === 'turn_start') {
      latest.set(node.id, event.turnId);
      Object.assign(node, { state: active.has(event.turnId) ? 'running' : 'unconfirmed', since: event.ts, pid: null, turnId: event.turnId,
        taskId: event.payload?.task?.taskId ?? event.payload?.taskId ?? null });
    }
    if (latest.get(node.id) !== event.turnId) continue;
    if (event.type === 'session' && typeof event.payload?.sessionId === 'string') {
      node.threadId = event.payload.sessionId;
    }
    if (event.type === 'tool_start' && event.payload?.kind === 'subagent') {
      const { callId } = event.payload;
      const id = JSON.stringify([node.id, event.turnId, callId]);
      children.set(id, {
        id, type: 'subagent', parentId: node.id, parentCallId: callId, pid: null, taskId: node.taskId, turnId: event.turnId,
        state: active.has(event.turnId) ? 'running' : 'unconfirmed', since: event.ts,
      });
    }
    if (event.type === 'tool_end' && event.payload?.callId) {
      const id = JSON.stringify([node.id, event.turnId, event.payload.callId]);
      const child = children.get(id);
      if (child) child.state = event.payload.ok === false ? 'failed' : 'completed';
    }
    if (event.type === 'subagent_start' || event.type === 'subagent_end') {
      const { id: childId, threadId, parentCallId, role, modelReported, state } = event.payload ?? {};
      if (typeof childId === 'string' && childId) {
        const id = JSON.stringify([node.id, event.turnId, childId]);
        if (event.type === 'subagent_start') {
          children.set(id, {
            id, type: 'subagent', parentId: node.id, taskId: node.taskId, turnId: event.turnId,
            threadId: typeof threadId === 'string' ? threadId : null,
            parentCallId: typeof parentCallId === 'string' ? parentCallId : null,
            pid: null, role: role ?? null, modelReported: modelReported ?? null,
            state: active.has(event.turnId) ? 'running' : 'unconfirmed', since: event.ts,
          });
        } else if (children.has(id)) {
          children.get(id).state = state === 'failed' ? 'failed' : 'completed';
        }
      }
    }
    if (event.type === 'note' && event.payload?.kind === 'process' && active.has(event.turnId)) {
      if (Number.isSafeInteger(event.payload.pid) && event.payload.pid > 0) node.pid = event.payload.pid;
    }
    if (event.type === 'note' && event.payload?.kind === 'model_reported' && typeof event.payload.model === 'string') {
      node.modelReported = event.payload.model;
    }
    if (event.type === 'final' || event.type === 'error' || event.type === 'interrupt') {
      node.state = { final: 'completed', error: 'failed', interrupt: 'interrupted' }[event.type];
      node.pid = null;
      node.modelReported = event.payload?.message?.modelReported ?? node.modelReported;
      for (const child of children.values()) {
        if (child.parentId === node.id && child.state === 'running') child.state = 'unconfirmed';
      }
    }
  }
  return [...nodes.values(), ...children.values()];
}
