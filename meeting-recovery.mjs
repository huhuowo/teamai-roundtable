import fs from 'node:fs';
import { applyTaskEvent } from './meeting-tasks.mjs';
import path from 'node:path';
import { eventsPath, readEvents, recoveryPlan } from './eventlog.mjs';

export function meetingMetadata(meeting) {
  const { id, createdAt, week, automaticTopic, topic, memberOrder, activeMembers, memberSettings } = meeting;
  return { id, createdAt, week, automaticTopic, topic, memberOrder, activeMembers, memberSettings };
}

export function getRecoverableMeeting(root) {
  const folder = path.join(root, '.meetings');
  if (!fs.existsSync(folder)) return null;
  const candidates = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\w-]{1,80}$/u.test(entry.name)) continue;
    const stat = fs.statSync(eventsPath(entry.name, root), { throwIfNoEntry: false });
    if (stat?.isFile()) candidates.push({ id: entry.name, lastWrite: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.lastWrite - a.lastWrite);
  for (const { id } of candidates) {
    const plan = recoveryPlan(id, root);
    const events = readEvents(id, root).slice(0, plan.replayCount);
    const startup = events.find(event => event.type === 'meeting_start');
    if (startup && !events.some(event => event.type === 'meeting_end')) {
      return { id, topic: startup.payload.topic, ...plan };
    }
  }
  return null;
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
    if (event.type === 'meeting_config') {
      const { topicNotice, ...meta } = event.payload || {};
      Object.assign(state, meta);
      if (topicNotice) {
        state.messages.push(topicNotice);
        state.turnSeq += 1;
      }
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
        const next = applyTaskEvent(task, transition, state.activeMembers);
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