import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, readEvents } from '../eventlog.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-background-chat-'));
const meetingId = 'background-during-chat-smoke';
const chatGate = path.join(root, 'finish-chat');
const taskGate = path.join(root, 'finish-task');
appendEvent(meetingId, {
  type: 'meeting_start', payload: { id: meetingId, activeMembers: ['agentA', 'agentB'] },
}, root);

// A holds a chat turn open while B starts and holds a task turn.
const runner = [
  'import { existsSync } from "node:fs";',
  'export const MEMBERS = Object.fromEntries(["agentA","agentB"].map(id => [id, {available:true}]));',
  'export const createDefaultMemberSettings = () => ({});',
  'export const refreshCatalogIfDue = () => {};',
  'export const buildMeetingPrompt = () => "";',
  'export async function runMemberTurn({ prompt, turnKind }) {',
  '  if (prompt.includes("你收到了一张圆桌任务卡")) {',
  '    if (turnKind !== "task") throw new Error("Task timeout policy not selected");',
  '    while (!existsSync(process.env.ROUNDTABLE_TEST_TASK_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '    return {text: JSON.stringify({status:"submitted",evidence:{changes:"background change",verification:"fixture passed",entry:"https://example.org",risks:"fixture only"}})};',
  '  }',
  '  while (!existsSync(process.env.ROUNDTABLE_TEST_CHAT_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '  return {text:"chat is live"};',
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
], { windowsHide: true, env: {
  ...process.env, ROUNDTABLE_TEST_CHAT_GATE: chatGate, ROUNDTABLE_TEST_TASK_GATE: taskGate,
} });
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

  await api('/api/meeting/recover', { meetingId });
  await api('/api/meeting/recover', { meetingId }, 409);
  assert.equal(readEvents(meetingId, root).filter(e => e.type === 'meeting_resume').length, 1);
  await api('/api/turn/step', { who: 'agentA' }, 202);
  await waitFor(snapshot => snapshot.activeSpeakers.includes('agentA'), 'chat turn to start');

  const { task } = await api('/api/meeting/tasks', {
    meetingId, action: 'create', title: 'background during chat', criteria: 'Include evidence',
    assignment: { executor: 'agentB', reviewer: 'agentA' }, autoReview: false,
  });
  await api('/api/meeting/tasks/dispatch', { meetingId, taskId: task.id }, 202);
  const both = await waitFor(snapshot => snapshot.activeSpeakers.includes('agentB'), 'task turn to start');
  assert.equal(both.chatBusy, true);
  assert.deepEqual([...both.activeSpeakers].sort(), ['agentA', 'agentB']);
  assert.equal(both.meeting.tasks[0].status, 'assigned');

  await fs.writeFile(taskGate, '');
  const submitted = await waitFor(snapshot => snapshot.meeting.tasks[0].status === 'review', 'task to submit');
  assert.deepEqual([...submitted.activeSpeakers], ['agentA']);
  assert.equal(submitted.chatBusy, true);

  await fs.writeFile(chatGate, '');
  const finished = await waitFor(snapshot =>
    snapshot.meeting.messages.some(message => message.text === 'chat is live'), 'chat turn to finish');
  assert.equal(finished.chatBusy, false);
  console.log('PASS task starts in background while chat keeps running');
} finally {
  child.kill();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
