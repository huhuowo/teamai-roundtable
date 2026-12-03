import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendEvent, readEvents, verifyChain } from './eventlog.mjs';

export function historyRecord(root, id) {
  const events = readEvents(id, root);
  const check = verifyChain(events);
  if (!check.ok) throw new Error('历史记录校验失败，第 ' + (check.index + 1) + ' 条');
  const start = events.find(event => event.type === 'meeting_start');
  if (!start) throw new Error('缺少会议开始记录');
  const meta = { ...start.payload };
  const messages = [];
  const blindRounds = new Set(), selectedRounds = new Set(), confirmedMessages = new Set();
  const returns = new Set();
  for (const { type, payload } of events) {
    const decision = payload.reviewDecision;
    if (type === 'final' && decision?.action === 'return') {
      returns.add(JSON.stringify([decision.id, decision.revision + 1]));
    }
    if (type === 'meeting_config') {
      for (const card of payload.tasks ?? []) {
        if (card.status === 'returned') returns.add(JSON.stringify([card.id, card.dispatchId ?? card.revision]));
      }
    }
    if (type === 'blind_reveal' && payload.stage === 'proposal' && payload.roundId) blindRounds.add(payload.roundId);
    if (type === 'blind_decision' && payload.decision?.selectedId) selectedRounds.add(payload.roundId);
    if (type === 'decision_resolved' && payload.message?.decisionResult?.selected) confirmedMessages.add(payload.message.decisionResult.messageId);
    if (type === 'decision_confirmed') confirmedMessages.add(payload.messageId);
    if (type === 'meeting_config') Object.assign(meta, payload);
    if (['user_message', 'final', 'note', 'decision_resolved'].includes(type) && payload.message) messages.push(payload.message);
    if (type === 'meeting_config' && payload.topicNotice) messages.push(payload.topicNotice);
    if (type === 'blind_reveal' || type === 'history_import') messages.push(...payload.messages);
  }
  return { id, topic: meta.topic, createdAt: meta.createdAt || start.ts, meta, messages, metrics: { reworks:returns.size, blindRounds:blindRounds.size, selectedRounds:selectedRounds.size, confirmedMessages:confirmedMessages.size } };
}

export function historyMarkdown(record) {
  const lines = ['# ' + record.topic, '', '会议 ID · ' + record.id, '开始时间 · ' + record.createdAt, ''];
  for (const m of record.messages) lines.push('### ' + m.speaker + ' · ' + m.ts, '', m.text, '');
  return lines.join('\n');
}

export function forkHistory(rooms, record, source) {
  const id = randomUUID();
  const staging = fs.mkdtempSync(path.join(rooms, '.fork-'));
  const room = 'room-' + id;
  try {
    const { activeMembers, memberOrder, memberSettings, week } = record.meta;
    appendEvent(id, { type: 'meeting_start', payload: { id, topic: record.topic + ' · 续聊',
      createdAt: new Date().toISOString(), week, activeMembers, memberOrder, memberSettings } }, staging);
    const messages = record.messages.map(({ id: messageId, speaker, text, ts, mode }) =>
      ({ id: messageId, speaker, text, ts, mode }));
    appendEvent(id, { type: 'history_import', payload: { sourceId: record.id, messages } }, staging);
    const materials = path.join(source, '.meetings', record.id, 'materials');
    if (fs.existsSync(materials)) fs.cpSync(materials, path.join(staging, '.meetings', id, 'materials'), { recursive: true });
    fs.renameSync(staging, path.join(rooms, room));
  } catch (error) {
    if (path.dirname(staging) === rooms && path.basename(staging).startsWith('.fork-')) fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { room, id };
}
