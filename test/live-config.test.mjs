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
  'export const buildMeetingPrompt = () => "";',
  'export async function runMemberTurn({ member }) {',
  '  if (member === "agentB") {',
  '    while (!existsSync(process.env.ROUNDTABLE_TEST_GATE)) await new Promise(resolve => setTimeout(resolve, 30));',
  '  }',
  '  return {text:"[PASS]"};',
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
  console.log('PASS live member/order change applies next turn without a false all-PASS stop');
} finally {
  child.kill();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
