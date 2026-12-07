import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackUrl,
  parseVoteFromText,
  tallyVotes,
  tallyBlindReviews,
  runConvene,
  runWatch,
  runMinutes,
} from '../roundtable-auto.mjs';

// 1. 纯函数单测：安全回环校验、选票解析、最高票与平票、盲评计票
assert.equal(assertLoopbackUrl('http://127.0.0.1:3847/api/state'), 'http://127.0.0.1:3847');
assert.throws(() => assertLoopbackUrl('http://192.168.1.5:3847'), /非本机地址/);

assert.equal(parseVoteFromText('VOTE: B\n理由：风险更低。', 3).label, 'B');
assert.equal(parseVoteFromText('投票：选项 A\n支持先验证。', 3).label, 'A');
assert.equal(parseVoteFromText('{"vote":"C","reason":"最快"}', 3).label, 'C');
assert.equal(parseVoteFromText('VOTE: A\nVOTE: B', 3).status, 'ambiguous');
assert.equal(parseVoteFromText('VOTE: D', 3).status, 'out_of_range');
assert.equal(parseVoteFromText('[PASS]', 3, true).status, 'pass');

const tWin = tallyVotes([
  { member: 'agentA', text: 'VOTE: B\n理由1' },
  { member: 'agentB', text: 'VOTE: A\n理由2' },
  { member: 'agentC', text: 'VOTE: B\n理由3' },
], ['路线甲', '路线乙', '路线丙']);
assert.equal(tWin.status, 'winner');
assert.equal(tWin.winner.label, 'B');
assert.equal(tWin.winner.votes, 2);

const tTie = tallyVotes([
  { member: 'agentA', text: 'VOTE: A' },
  { member: 'agentB', text: 'VOTE: B' },
], ['路线甲', '路线乙']);
assert.equal(tTie.status, 'tie');
assert.equal(tTie.tied.length, 2);

const tChair = tallyVotes([
  { member: 'agentA', text: 'VOTE: A' },
  { member: 'agentB', text: 'VOTE: B' },
], ['路线甲', '路线乙'], { chair: 'agentB' });
assert.equal(tChair.status, 'winner');
assert.equal(tChair.winner.label, 'B');
assert.equal(tChair.tieBrokenBy, 'chair:agentB');

const blindRes = tallyBlindReviews({
  candidates: [{ id: 'P1', text: 'A' }, { id: 'P2', text: 'B' }, { id: 'P3', text: 'C' }],
  reviews: [
    {
      member: 'agentA',
      rows: [
        { id: 'P1', hardVeto: [{ issue: '越界', evidence: '日志' }], tradeoff: { benefit: '快', cost: '危', stance: 'support' } },
        { id: 'P2', hardVeto: [], tradeoff: { benefit: '稳', cost: '慢', stance: 'support' } },
        { id: 'P3', hardVeto: [], tradeoff: { benefit: '中', cost: '中', stance: 'mixed' } },
      ],
    },
    {
      member: 'agentB',
      rows: [
        { id: 'P1', hardVeto: [], tradeoff: { benefit: '快', cost: '危', stance: 'support' } },
        { id: 'P2', hardVeto: [], tradeoff: { benefit: '稳', cost: '慢', stance: 'support' } },
        { id: 'P3', hardVeto: [], tradeoff: { benefit: '中', cost: '中', stance: 'oppose' } },
      ],
    },
  ],
});
assert.equal(blindRes.status, 'winner');
assert.equal(blindRes.winner.id, 'P2');
assert.deepEqual(blindRes.branchIds, ['P2', 'P3', 'P1']);

// 2. 真实 server.mjs 离线集成测试（零真实模型调用）
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-auto-test-'));
const runner = `
export const MEMBERS = Object.fromEntries(
  ['agentA', 'agentB', 'agentC', 'agentD'].map(id => [id, { available: true }])
);
export const createDefaultMemberSettings = () => ({
  agentA: { model: 'm1', effort: 'high' },
  agentB: { model: 'm2', effort: 'high' },
  agentC: { model: 'm3', effort: 'high' },
  agentD: { model: 'm4', effort: 'medium' },
});
export const refreshCatalogIfDue = () => {};
export const buildMeetingPrompt = ({ messages }) => messages.map(m => m.speaker + ': ' + m.text).join('\\n---\\n');

export async function runMemberTurn({ member, prompt }) {
  if (prompt.includes('独立提案')) {
    return { text: '提案内容来自 ' + member };
  }
  if (prompt.includes('独立盲评')) {
    const reviews = [
      { id: 'P1', hardVeto: [], tradeoff: { benefit: '简单', cost: '弱', stance: 'mixed' } },
      { id: 'P2', hardVeto: [], tradeoff: { benefit: '强', cost: '中', stance: 'support' } },
    ];
    return { text: JSON.stringify({ reviews }) };
  }
  if (prompt.includes('平票复投')) {
    return { text: 'VOTE: B\\n复投收敛选 B。' };
  }
  if (prompt.includes('自动托管 · 并发投票')) {
    if (prompt.includes('测试平票')) {
      return { text: member === 'agentA' ? 'VOTE: A\\n理由A' : 'VOTE: B\\n理由B' };
    }
    if (member === 'agentA') return { text: 'VOTE: A\\n理由A' };
    return { text: 'VOTE: B\\n理由B' };
  }
  if (member === 'agentD' && prompt.includes('自然大白话')) {
    return { text: '大白话总结：大家通过最高票选定了路线乙，准备直接落地。' };
  }
  if (prompt.includes('选哪条路线') && !prompt.includes('请你拍板：') && member === 'agentA') {
    return { text: '建议收敛一下。\\n请你拍板：选哪条路线？\\nA. 路线甲\\nB. 路线乙\\nC. 路线丙' };
  }
  if (prompt.includes('测试平票') && !prompt.includes('请你拍板：') && member === 'agentA') {
    return { text: '请你拍板：测试平票怎么选？\\nA. 选项一\\nB. 选项二' };
  }
  return { text: '[PASS]' };
}
`;

const loader = [
  'import { registerHooks } from "node:module";',
  'registerHooks({ load(url, context, next) {',
  '  if (url.endsWith("/runners.mjs")) return {format:"module",shortCircuit:true,source:' + JSON.stringify(runner) + '};',
  '  return next(url, context);',
  '} });',
].join('\n');

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const child = spawn(process.execPath, [
  '--import', 'data:text/javascript;base64,' + Buffer.from(loader).toString('base64'),
  serverPath, '--port', '0', '--data', root, '--no-open', '--no-auto-exit',
], { windowsHide: true });
const closed = once(child, 'close');
let stderr = '';
child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

try {
  const origin = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('test server start timeout: ' + stderr)), 5000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error('server exited ' + code + ' ' + stderr)); });
  });

  // 2a. 全自动开会 + 最高票拍板 + 非席位总结人补总结 + 自动保存纪要
  const res = await runConvene({
    roomUrl: origin,
    topic: '自动最高票测试',
    members: ['agentA', 'agentB', 'agentC'],
    summarySpeaker: 'agentD',
    prompt: '请讨论选哪条路线',
    autopilot: 'majority',
    pollMs: 30,
    timeoutSec: 15,
    save: true,
  });
  assert.equal(res.status, 'completed');
  assert.equal(res.decisions.length, 1);
  assert.equal(res.decisions[0].label, 'B');
  assert.equal(res.decisions[0].selected, '路线乙');
  assert.equal(res.autopilot[0].winner.votes, 2);
  assert.ok(res.convergenceSummary?.speaker === 'agentD', '非席位总结人应产出大白话总结');
  assert.ok(res.savedPath && res.minutesLength > 50, '应自动保存并读取纪要');

  // 2b. 平票复投测试（agentA vs agentB 先 1:1 平票，复投后 2:0 选 B）
  const tieRes = await runConvene({
    roomUrl: origin,
    topic: '平票复投测试',
    members: ['agentA', 'agentB'],
    prompt: '测试平票方案',
    autopilot: 'majority',
    onTie: 'revote',
    pollMs: 30,
    timeoutSec: 15,
    save: true,
  });
  assert.equal(tieRes.status, 'completed');
  assert.equal(tieRes.decisions[0].label, 'B');
  assert.equal(tieRes.autopilot[0].tieResolution, 'revote');

  // 2c. 平票暂停交人工测试（onTie=pause）
  const pauseRes = await runConvene({
    roomUrl: origin,
    topic: '平票暂停测试',
    members: ['agentA', 'agentB'],
    prompt: '测试平票方案',
    autopilot: 'majority',
    onTie: 'pause',
    pollMs: 30,
    timeoutSec: 15,
    save: true,
  });
  assert.equal(pauseRes.status, 'needs_human_tie');
  assert.equal(pauseRes.decisions.length, 0);
  assert.ok(pauseRes.tieDetails?.tally?.status === 'tie');

  // 2d. 盲答 + 盲评 + 自动最高票选定分支
  const blindOut = await runConvene({
    roomUrl: origin,
    topic: '盲评最高票测试',
    members: ['agentA', 'agentB'],
    mode: 'blind',
    prompt: '请给出独立方案',
    autopilot: 'majority',
    pollMs: 30,
    timeoutSec: 15,
    save: true,
  });
  assert.equal(blindOut.status, 'completed');
  assert.equal(blindOut.blindDecision?.selectedId, 'P2');

  // 2e. watch 与 minutes 读纪要交接包测试
  const watched = await runWatch({ roomUrl: origin, pollMs: 30, timeoutSec: 10, save: true });
  assert.equal(watched.status, 'completed');
  const mins = await runMinutes({ roomUrl: origin, save: true });
  assert.equal(mins.status, 'completed');
  assert.ok(mins.minutesExcerpt.includes('盲评最高票测试'));

  console.log('PASS roundtable-auto CLI (ballot majority, tie revote/pause, blind majority, non-active summary, minutes handoff)');
} finally {
  child.kill();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
