import { randomUUID } from 'node:crypto';
import { appendEvent, writeDraft } from './eventlog.mjs';

export function beginRoundtableTurn({ meeting, member, root, publish, task = null, turnId = randomUUID() }) {
  const controller = new AbortController();
  const source = { member, turnId };
  let settled = false;
  let text = '';
  const tools = new Set();
  let hasOutput = false;
  let queued = false;
  let warnedDraftWrite = false;

  function record(type, payload, ts) {
    return appendEvent(meeting.id, { ...source, type, payload, ts }, root);
  }
  record('turn_start', task ? { task } : {});
  const turn = {
    get queuedInterjection() { return queued; },
    get interruptedDraft() { return Array.from(text).slice(-200).join(''); },
    requestInterjection() {
      queued = true;
      if (hasOutput && tools.size === 0) turn.cancel('user_interjection');
    },
    turnId,
    signal: controller.signal,
    capture(event) {
      if (settled || event.turnId !== turnId || event.member !== member) return;
      const { type, payload, ts } = event;
      if (task && type === 'session') return;
      if (type === 'delta') {
        // 2026-11-29 修正（agentC抓出、agentB复现）：只有 whole_message 才覆盖，token/chunk 一律追加。
        // 旧写法 `granularity === 'chunk' ? 追加 : 替换` 会把 Claude 的 token 流覆盖成最后一个字。
        text = payload.granularity === 'whole_message' ? payload.text : text + payload.text;
        try {
          writeDraft(meeting.id, member, { turnId, text }, root);
        } catch (error) {
          // 草稿只是恢复快照，下一个 delta 会再保存当前的完整文本。
          if (!warnedDraftWrite) {
            warnedDraftWrite = true;
            console.warn('[roundtable] 草稿快照写入失败', { turnId, code: error?.code });
          }
        }
      } else {
        record(type, task && type === 'note' ? { ...payload, task } : payload, ts);
        if (type === 'session') meeting.sessions[member] = payload.sessionId;
      }
      if (type === 'tool_start') tools.add(payload.callId);
      if (type === 'tool_end') tools.delete(payload.callId);
      if (type === 'delta') hasOutput = true;
      publish(event);
      if (queued && tools.size === 0 && (type === 'tool_end' || type === 'delta')) {
        turn.cancel('user_interjection');
      }
    },
    settle(type, payload = {}) {
      if (settled) return false;
      const event = record(type, payload);
      settled = true;
      publish({ ...source, type, payload, ts: event.ts });
      return true;
    },
    cancel(reason) {
      if (this.settle('interrupt', { reason })) controller.abort(reason);
    },
  };
  return turn;
}
