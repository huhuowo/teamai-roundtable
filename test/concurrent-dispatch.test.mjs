import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, eventsPath, meetingDir, readEvents } from '../eventlog.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-concurrent-'));
const meetingId = 'concurrent-smoke';
const gate = path.join(root, 'finish-executors');
const chatGate = path.join(root, 'finish-chat');
appendEvent(meetingId, {
  type: 'meeting_start', payload: { id: meetingId, activeMembers: ['agentA', 'agentB', 'agentC'] },
}, root);

// Keep both executor turns and the free member's chat turn running until observed.
const runner = [
  'import { existsSync } from "node:fs";',
  'export const MEMBERS = Object.fromEntries(["agentA","agentB","agentC"].map(id => [id, {available:true}]));',
  'export const createDefaultMemberSettings = () => ({});',
  'export const refreshCatalogIfDue = () => {};',
  'export const buildMeetingPrompt = () => "";',
  'export async function runMemberTurn({ member, prompt }) {',
  '  if (prompt.includes("你收到了一张圆桌任务卡")) {',
  '    if (member === "agentC") return {text: JSON.stringify({decision:"accept",reason:"checked"})};',
  '    while (!existsSync(process.env.ROUNDTABLE_TEST_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '    return {text: JSON.stringify({status:"submitted",evidence:{changes:"evidence for " + member,verification:"fixture passed",entry:"https://example.org",risks:"fixture only"}})};',
  '  }',
  '  while (!existsSync(process.env.ROUNDTABLE_TEST_CHAT_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '  return {text:"chat while tasks run"};',
  '}',
].join('\n');
const loader = [
  'import { registerHooks } from "node:module";',
  'registerHooks({ load(url, context, next) {',
  '  if (url.endsWith("/runners.mjs")) return {format:"module",shortCircuit:true,source:' + JSON.stringify(runner) + '};',
  '  return next(url, context);',
  '} });',
].join('\n');
const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const child = spawn(process.execPath, [
  '--import', 'data:text/javascript;base64,' + Buffer.from(loader).toString('base64'),
  server, '--port', '0', '--data', root, '--no-open', '--no-auto-exit',
], { windowsHide: true, env: { ...process.env, ROUNDTABLE_TEST_GATE: gate, ROUNDTABLE_TEST_CHAT_GATE: chatGate } });
const closed = once(child, 'close');
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk.toString(); });

try {
  const origin = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('Local test server did not start: ' + stderr)), 4000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
      const address = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (address) { clearTimeout(timer); resolve(address); }
    });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Local test server exited: ' + code + ' ' + stderr)); });
  });

  async function api(route, body, expected = 200) {
    const options = { signal: AbortSignal.timeout(2500) };
    if (body !== undefined) Object.assign(options, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await fetch(origin + route, options);
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  await api('/api/meeting/recover', { meetingId });
  const tasks = [];
  for (const executor of ['agentA', 'agentB']) {
    const { task } = await api('/api/meeting/tasks', {
      meetingId, action: 'create', title: executor, criteria: 'Include evidence',
      assignment: { executor, reviewer: 'agentC' }, autoReview: true,
    });
    tasks.push(task);
  }
  await Promise.all(tasks.map(task => api('/api/meeting/tasks/dispatch', { meetingId, taskId: task.id }, 202)));
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 4000;
    let snapshot;
    do {
      snapshot = await api('/api/state');
      if (predicate(snapshot)) return snapshot;
      await new Promise(resolve => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    assert.fail('timed out waiting for ' + label);
  };
  const active = await api('/api/state');
  assert.deepEqual([...active.activeSpeakers].sort(), ['agentA', 'agentB']);
  await api('/api/user/message', { text: 'Message while both tasks are running', autoSteps: 1 });
  const state = await waitFor(snapshot => snapshot.activeSpeakers.includes('agentC'), 'chat turn to start');
  assert.equal(state.activeSpeakers.length, 3);
  assert.ok(state.meeting.tasks.every(card => card.status === 'assigned'));
  await fs.writeFile(chatGate, '');
  const afterChat = await waitFor(snapshot =>
    snapshot.meeting.messages.some(message => message.text === 'chat while tasks run'), 'chat turn to finish');
  assert.deepEqual([...afterChat.activeSpeakers].sort(), ['agentA', 'agentB']);
  assert.ok(afterChat.meeting.messages.some(message => message.text === 'Message while both tasks are running'));
  await fs.writeFile(gate, '');

  const completed = await waitFor(snapshot =>
    snapshot.meeting.tasks.every(card => card.status === 'accepted'), 'tasks to finish');
  assert.deepEqual(completed.meeting.tasks.map(card => [card.status, card.evidence.changes]), [
    ['accepted', 'evidence for agentA'], ['accepted', 'evidence for agentB'],
  ]);
  const reviews = readEvents(meetingId, root).filter(event => event.member === 'agentC' && event.payload?.task &&
    ['turn_start', 'final'].includes(event.type));
  assert.deepEqual(reviews.map(event => event.type), ['turn_start', 'final', 'turn_start', 'final']);
  assert.equal(new Set(reviews.map(event => event.payload.task.taskId)).size, 2);
  console.log('PASS parallel dispatch, live chat, serialized automatic review');
} finally {
  child.kill();
  await closed;
  await fs.rm(gate, { force: true });
  await fs.rm(chatGate, { force: true });
  await fs.rm(eventsPath(meetingId, root), { force: true });
  await fs.rmdir(meetingDir(meetingId, root));
  await fs.rmdir(path.join(root, '.meetings'));
  await fs.rmdir(root);
}
