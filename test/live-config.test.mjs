import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent } from '../eventlog.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-live-config-'));
const meetingId = 'live-config-smoke';
const gate = path.join(root, 'finish-agentB');
appendEvent(meetingId, {
  type: 'meeting_start', payload: { id: meetingId, activeMembers: ['agentA', 'agentB', 'agentC'] },
}, root);

// Every member passes. B is held mid-turn so the roster and order can change while it speaks.
const runner = [
  'import { existsSync } from "node:fs";',
  'export const MEMBERS = Object.fromEntries(["agentA","agentB","agentC","agentD"].map(id => [id, {available:true}]));',
  'export const createDefaultMemberSettings = () => ({});',
  'export const refreshCatalogIfDue = () => {};',
  'export const buildMeetingPrompt = ({messages}) => messages.at(-1)?.text;',
  'export async function runMemberTurn({ member, turnKind, prompt }) {',
  '  if (member === "agentB") {',
  '    while (!existsSync(process.env.ROUNDTABLE_TEST_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '  }',
  '  if (prompt === "ask") return {text:["请你拍板：继续吗？","A. 验证","B. 讨论"].join(String.fromCharCode(10))};',
  '  return {text:turnKind === "engineering" ? "engineering turn" : "[PASS]"};',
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
], { windowsHide: true, env: { ...process.env, ROUNDTABLE_TEST_GATE: gate } });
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
  await api('/api/turn/auto', { steps: 4 }, 202);
  const speaking = await waitFor(snapshot => snapshot.activeSpeakers.includes('agentB'), 'agentB to speak');
  assert.equal(speaking.chatBusy, true);

  // B is mid-turn. Remove B, add D, and put C before D; all changes apply from the next speaker.
  const changed = await api('/api/meeting/config', {
    activeMembers: ['agentA', 'agentC', 'agentD'],
    memberOrder: ['agentA', 'agentC', 'agentD', 'agentB'],
  });
  assert.deepEqual(changed.meeting.activeMembers, ['agentA', 'agentC', 'agentD']);
  assert.equal(changed.chatBusy, true);
  assert.ok(changed.meeting.messages.some(message =>
    message.speaker === '系统' && message.text.includes('从下一棒生效')));
  await fs.writeFile(gate, '');

  const finished = await waitFor(snapshot =>
    snapshot.meeting.messages.some(message => message.speaker === 'agentD'), 'post-change rotation to reach agentD');
  const speakers = finished.meeting.messages.filter(message =>
    ['agentA', 'agentB', 'agentC', 'agentD'].includes(message.speaker)).map(message => message.speaker);
  assert.deepEqual(speakers, ['agentA', 'agentB', 'agentC', 'agentD']);
  assert.deepEqual(finished.meeting.activeMembers, ['agentA', 'agentC', 'agentD']);
  assert.equal(finished.chatBusy, false);
  async function nextReply(text) {
    if (text) await api('/api/user/message', { text });
    const before = (await api('/api/state')).meeting.messages.length;
    await api('/api/turn/step', { who: 'agentA' }, 202);
    const after = await waitFor(s => !s.chatBusy && s.meeting.messages.length > before, 'reply');
    return after.meeting.messages.at(-1);
  }
  assert.equal((await nextReply('【工程】跑测试')).text, 'engineering turn');
  assert.equal((await nextReply()).isPass, true);
  assert.equal((await nextReply('解释一下【工程】')).isPass, true);
  await api('/api/meeting/config', {activeMembers:['agentA','agentB']});
  await fs.rm(gate);
  await api('/api/turn/step', {who:'agentB'}, 202);
  await waitFor(s => s.activeSpeakers.includes('agentB'), 'interjection window');
  await api('/api/user/message', {text:'【工程】改测例'});
  await fs.writeFile(gate, '');
  await waitFor(s => !s.chatBusy && s.meeting.messages.at(-1)?.text === 'engineering turn', 'engineering follow-up');

  const question = await nextReply('ask');
  const body = {meetingId, messageId:question.id, choice:0, steps:1};
  const beforeDecision = (await api('/api/state')).meeting.messages.length;
  await api('/api/decisions/resolve', body);
  await waitFor(s => !s.chatBusy && s.meeting.messages.length === beforeDecision + 2, 'reply after decision');
  await api('/api/decisions/resolve', body);
  const repeated = await api('/api/state');
  assert.equal(repeated.chatBusy, false);
  assert.equal(repeated.meeting.messages.length, beforeDecision + 2);
  console.log('PASS engineering interjection and automatic decision reply with duplicate submission');
  console.log('PASS live member/order change applies next turn without a false all-PASS stop');
} finally {
  child.kill();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
