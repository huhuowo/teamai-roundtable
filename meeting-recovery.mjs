import fs from 'node:fs';
import { applyTaskEvent } from './meeting-tasks.mjs';
import path from 'node:path';
import { eventsPath, readEvents, recoveryPlan } from './eventlog.mjs';

export function meetingMetadata(meeting) {
  const { id, createdAt, week, automaticTopic, topic, memberOrder, activeMembers, memberSettings, summarySpeaker } = meeting;
  return { id, createdAt, week, automaticTopic, topic, memberOrder, activeMembers, memberSettings, summarySpeaker: summarySpeaker || null };
}

// 为什么用三态：空返回同时表示「没有候选」和「候选都散会了」，
// 这两件事的下一步动作完全不同。2026-12-01 agentD按agentA建议加 reason。
export function describeRecovery(root) {
  const folder = path.join(root, '.meetings');
  if (!fs.existsSync(folder)) return { meeting: null, reason: 'no-candidates', scanned: 0 };
  const candidates = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\w-]{1,80}$/u.test(entry.name)) continue;
    const stat = fs.statSync(eventsPath(entry.name, root), { throwIfNoEntry: false });
    if (stat?.isFile()) candidates.push({ id: entry.name, lastWrite: stat.mtimeMs });
  }
  if (!candidates.length) return { meeting: null, reason: 'no-candidates', scanned: 0 };
  candidates.sort((a, b) => b.lastWrite - a.lastWrite);
  let ended = 0;
  let unreadable = 0;
  for (const { id } of candidates) {
    let events;
    try {
      const plan = recoveryPlan(id, root);
      events = readEvents(id, root).slice(0, plan.replayCount);
    } catch {
      unreadable += 1;
      continue;
    }
    const startup = events.find(event => event.type === 'meeting_start');
    // 有日志但读不到 meeting_start：无法判定，不等于已散会（agentB 2026-12-01 指出）
    if (!startup) {
      unreadable += 1;
      continue;
    }
    if (events.some(event => event.type === 'meeting_end')) {
      ended += 1;
      continue;
    }
    return { meeting: { id, topic: startup.payload.topic, ...(recoveryPlan(id, root)) }, reason: 'found', scanned: candidates.length };
  }
  // 只要有一场读不出结论，就不敢说「全都散了」
  if (unreadable > 0) {
    return { meeting: null, reason: 'unknown', scanned: candidates.length, ended, unreadable };
  }
  return { meeting: null, reason: 'all-ended', scanned: candidates.length, ended, unreadable };
}

export function getRecoverableMeeting(root) {
  return describeRecovery(root).meeting;
}

export function restoreMeeting(id, root, emptyMeeting) {
  const plan = recoveryPlan(id, root);
  const events = readEvents(id, root).slice(0, plan.replayCount);
  const startup = events.find(event => event.type === 'meeting_start');
  if (!startup || events.some(event => event.type === 'meeting_end')) return null;

  const state = Object.assign(emptyMeeting, startup.payload, {
    persisted: true,
    recovery: plan,
    dirty: true,
  });
  for (const event of events) {
    if (event.type === 'history_import') {
      state.messages.push(...event.payload.messages);
      state.turnSeq += event.payload.messages.length;
    }
    if (event.type === 'decision_resolved') {
      state.messages.push(event.payload.message);
      state.turnSeq++;
    }
    if (event.type === 'decision_confirmed') (state.decisionConfirmations ??= []).push(event.payload);
    if (event.type === 'meeting_config') {
      const { topicNotice, ...meta } = event.payload || {};
      Object.assign(state, meta);
      if (topicNotice) {
        state.messages.push(topicNotice);
        state.turnSeq += 1;
      }
    }
    if (event.type === 'blind_reveal') {
      if (event.payload.blindProposal) state.blindProposal = event.payload.blindProposal;
      if (event.payload.stage === 'review' && state.blindProposal &&
          (!event.payload.roundId || state.blindProposal.id === event.payload.roundId)) {
        state.blindProposal = { ...state.blindProposal, reviewed: true, reviews: event.payload.reviews ?? null };
      }
      state.messages.push(...event.payload.messages);
      state.turnSeq += event.payload.messages.length;
      continue;
    }
    if (event.type === 'blind_decision' && state.blindProposal?.id === event.payload.roundId) {
      state.blindProposal = { ...state.blindProposal, decision: event.payload.decision };
    }
    if (event.type === 'session' && event.payload.sessionId) {
      state.sessions[event.member] = event.payload.sessionId;
    }
    if (event.type === 'note' && event.payload?.message) {
      state.messages.push(event.payload.message);
      state.turnSeq += 1;
      continue;
    }
    if (event.type === 'final' && (event.payload?.submission || event.payload?.reviewDecision)) {
      const transition = event.payload.submission || event.payload.reviewDecision;
      const task = state.tasks.find(card => card.id === transition.id);
      if (task) {
        const next = applyTaskEvent(task, transition, state.activeMembers, { replay: true });
        state.tasks = state.tasks.map(card => card === task ? next : card);
      }
    }
    if (event.type === 'user_message' || event.type === 'final') {
      const message = event.payload.message;
      if (!message) continue;
      state.messages.push(message);
      state.turnSeq += 1;
      if (event.type === 'user_message') {
        if (event.payload.queued) state.pendingUserMsg = message;
        continue;
      }
      if (message.sessionId) state.sessions[event.member] = message.sessionId;
      (state.seenOwnIds[event.member] ??= new Set()).add(message.id);
      state.lastSpokeTurn[event.member] = state.turnSeq;
      state.lastSeenIndex[event.member] = event.payload.lastSeenIndex ?? 0;
      if (state.pendingUserMsg && state.messages.indexOf(state.pendingUserMsg) < state.lastSeenIndex[event.member]) {
        state.pendingUserMsg = null;
      }
    }
  }
  return state;
}
