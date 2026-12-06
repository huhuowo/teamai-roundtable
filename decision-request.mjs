// Only an explicit, unquoted footer of a completed discussion turn can request a decision.
export function decisionRequest(msg) {
  if (!['sequential', 'parallel'].includes(msg?.mode) || msg.isPass || msg.system || msg.speaker === '用户') return null;
  const lines = (msg.text || '').trimEnd().split(/\r?\n/);
  const start = lines.findLastIndex(line => /^请你拍板[：:]/u.test(line));
  if (start < 0 || ![3, 4].includes(lines.length - start)) return null;
  let fence = null;
  for (const line of lines.slice(0, start)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!marker) continue;
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
  }
  if (fence) return null;
  const question = lines[start].slice(5).trim();
  const options = lines.slice(start + 1).map((line, i) => {
    const match = /^([ABC])[.、．]\s*(\S.*)$/u.exec(line);
    return match?.[1] === 'ABC'[i] ? match[2].trim() : '';
  });
  if (!question || question.length > 180 || options.some(x => !x || x.length > 240) || new Set(options).size !== options.length) return null;
  return { question, options };
}

// 2026-12-03 agentD：拍板后的续聊意图要能从事件日志里恢复。
// 判据和服务器里「开新回合就清 pendingDecisionReply」一致：拍板事件之后出现过 turn_start，
// 就说明已经有人接手；没有，才补投。只认带 followup 的新事件，旧日志不受影响。
export function pendingDecisionFollowup(events) {
  let last = null;
  for (const event of events) {
    if (event.type === 'decision_resolved' && event.payload?.followup) last = event;
  }
  if (!last) return null;
  const lastSeq = Number(last.seq) || 0;
  if (events.some(event => Number(event.seq) > lastSeq && event.type === 'turn_start' && !event.payload?.task)) return null;
  const messageId = last.payload?.message?.id;
  if (typeof messageId !== 'string' || !messageId) return null;
  const steps = Number(last.payload.followup.steps);
  return {
    messageId,
    steps: Number.isInteger(steps) && steps > 0 ? steps : 1,
    untilDone: last.payload.followup.untilDone === true,
  };
}
