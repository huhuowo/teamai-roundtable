#!/usr/bin/env node
/**
 * roundtable-auto.mjs
 * AI 圆桌本地 HTTP API 一键自动化与全自动托管客户端（零外部依赖 Node.js ESM）。
 *
 * 支持子命令：
 * - convene : 拉起/复用厅堂与房间 → 新建会议 → 配置成员/模型/总结人 → 发议题讨论至收敛 →
 *             可选全自动最高票托管拍板（--autopilot majority）→ 自动保存并提取纪要交接包
 * - watch   : 挂接正在进行的房间，等待本轮收敛、可选执行最高票拍板并导出纪要交接包
 * - vote    : 对当前未决拍板卡或自定义选项发起并发盲投，按最高票计票（可选自动提交决议）
 * - minutes : 保存并读取当前会议（或指定文件）纪要，输出可供上游 Agent 直接消费的结构化摘要
 * - status  : 查询厅堂与房间实时状态（会议 ID、忙闲、当前发言人、待拍板请求）
 *
 * 仅允许连接本机回环地址（127.0.0.1 / localhost）。
 * 退出码：0 = 完成；2 = 平票或需人工拍板暂停；1 = 参数或运行错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOBBY_PORT = Number(process.env.ROUNDTABLE_LOBBY_PORT || 3846);
const DEFAULT_MAIN_PORT = Number(process.env.ROUNDTABLE_MAIN_PORT || 3847);

// ---------------------------------------------------------------------------
// 1. 纯函数工具：安全校验、选票解析、最高票计票、盲评计票、纪要摘要提取
// ---------------------------------------------------------------------------

export function assertLoopbackUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效 URL: ${rawUrl}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`仅支持 HTTP 本机地址: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    throw new Error(`安全边界拒绝非本机地址: ${rawUrl}`);
  }
  return parsed.origin;
}

export function optionLabel(index) {
  return String.fromCharCode(65 + index);
}

/**
 * 从单条成员发言中严格解析显式投票字母（A/B/C...）。
 * 规则：
 * 1) [PASS] 或空消息视作弃权（null）；
 * 2) 优先识别显式 JSON（{"vote":"B"}）或显式投票行（VOTE: B / 投票：B / 选票：B / 最终选择：B）；
 * 3) 若未出现显式投票行，仅当首行/独立行出现明确「我投 B / 选择 B」且无互相冲突字母时才认；
 * 4) 同一发言内出现多个不同投票字母一律判定为 ambiguous（不猜）。
 */
export function parseVoteFromText(text, optionCount, isPass = false) {
  if (isPass) return { label: null, index: -1, status: 'pass' };
  const raw = String(text || '').trim();
  if (!raw || /^`?\[PASS\]`?/i.test(raw)) {
    return { label: null, index: -1, status: 'pass' };
  }

  const validLabels = new Set();
  for (let i = 0; i < optionCount; i += 1) validLabels.add(optionLabel(i));

  const collectUnique = (matches) => {
    const found = new Set();
    for (const m of matches) {
      const ch = String(m || '').toUpperCase();
      if (ch) found.add(ch);
    }
    if (found.size === 0) return null;
    if (found.size > 1) return { label: null, index: -1, status: 'ambiguous', candidates: [...found] };
    const [only] = found;
    if (!validLabels.has(only)) {
      return { label: null, index: -1, status: 'out_of_range', rawLabel: only };
    }
    return { label: only, index: only.charCodeAt(0) - 65, status: 'valid' };
  };

  // (a) 显式 JSON 字段 {"vote": "B"}
  const jsonMatches = [];
  for (const m of raw.matchAll(/"vote"\s*:\s*"\s*(?:选项\s*)?([A-Za-z])\s*"/gi)) {
    jsonMatches.push(m[1]);
  }
  if (jsonMatches.length > 0) return collectUnique(jsonMatches);

  // (b) 显式标记行：VOTE: B / 投票：B / 选票: B / 最终投票：选项 B
  const explicitMatches = [];
  const explicitRe = /^\s*(?:[-*•]\s*)?(?:\*\*|`)?(?:VOTE|选票|投票|拍板|最终投票|最终选择)(?:\*\*|`)?\s*[:：=]\s*(?:\*\*|`)?(?:选项\s*|方案\s*)?([A-Za-z])(?:\*\*|`)?(?=$|[\s.、，。,:：;；）)】\]])/gim;
  for (const m of raw.matchAll(explicitRe)) {
    explicitMatches.push(m[1]);
  }
  if (explicitMatches.length > 0) return collectUnique(explicitMatches);

  // (c) 宽松但确定性的独立表态行：我投 B / 投 B / 选择 B / 推荐 B
  const leadMatches = [];
  const leadRe = /^\s*(?:[-*•]\s*)?(?:我投|投给|投|选择|选|支持|推荐)\s*(?:\*\*|`)?(?:选项\s*|方案\s*)?([A-Za-z])(?:\*\*|`)?(?=$|[\s.、，。,:：;；）)】\]])/gim;
  for (const m of raw.matchAll(leadRe)) {
    leadMatches.push(m[1]);
  }
  if (leadMatches.length > 0) return collectUnique(leadMatches);

  return { label: null, index: -1, status: 'unparsed' };
}

/**
 * 统计选票并按「选票数最高」决出胜者。
 * ballots: Array<{ member: string, text: string, isPass?: boolean }>
 */
export function tallyVotes(ballots, options, { minVotes = 1, chair = null } = {}) {
  const counts = options.map((text, idx) => ({
    index: idx,
    label: optionLabel(idx),
    text,
    votes: 0,
    voters: [],
  }));
  const details = [];
  let validTotal = 0;

  // 若同一成员出现多条记录，只计其最后一条，避免刷票
  const latestByMember = new Map();
  for (const item of ballots) {
    if (item?.member) latestByMember.set(item.member, item);
  }

  for (const [member, item] of latestByMember.entries()) {
    const parsed = parseVoteFromText(item.text, options.length, Boolean(item.isPass));
    details.push({
      member,
      label: parsed.label,
      index: parsed.index,
      status: parsed.status,
      excerpt: String(item.text || '').trim().slice(0, 160),
    });
    if (parsed.status === 'valid') {
      counts[parsed.index].votes += 1;
      counts[parsed.index].voters.push(member);
      validTotal += 1;
    }
  }

  const maxVotes = Math.max(0, ...counts.map((c) => c.votes));
  if (validTotal < minVotes || maxVotes === 0) {
    return {
      status: 'no_valid_votes',
      winner: null,
      tied: [],
      validTotal,
      counts,
      details,
    };
  }

  const leaders = counts.filter((c) => c.votes === maxVotes);
  if (leaders.length === 1) {
    return {
      status: 'winner',
      winner: leaders[0],
      tied: [],
      validTotal,
      counts,
      details,
      tieBrokenBy: null,
    };
  }

  // 可选主席平票裁决（仅在主席投了并列第一之一时生效）
  if (chair) {
    const chairPick = leaders.find((c) => c.voters.includes(chair));
    if (chairPick) {
      return {
        status: 'winner',
        winner: chairPick,
        tied: leaders,
        validTotal,
        counts,
        details,
        tieBrokenBy: `chair:${chair}`,
      };
    }
  }

  return {
    status: 'tie',
    winner: null,
    tied: leaders,
    validTotal,
    counts,
    details,
    tieBrokenBy: null,
  };
}

/**
 * 统计盲评（blindProposal.reviews）结果并选出最高票方案。
 * 优先级：
 * 1) 优先无硬伤（hardVetoCount === 0）的候选（若全部存在硬伤则全员参与比较）；
 * 2) support 票数最高；
 * 3) oppose 票数最少；
 * 4) hardVeto 条数最少。
 */
export function tallyBlindReviews(blindProposal) {
  const candidates = Array.isArray(blindProposal?.candidates) ? blindProposal.candidates : [];
  const reviews = Array.isArray(blindProposal?.reviews) ? blindProposal.reviews : [];
  if (candidates.length === 0 || reviews.length === 0) {
    return { status: 'incomplete', winner: null, tied: [], standings: [], branchIds: [] };
  }

  const map = new Map(candidates.map((c, idx) => [c.id, {
    id: c.id,
    order: idx,
    support: 0,
    mixed: 0,
    oppose: 0,
    hardVetoCount: 0,
    supporters: [],
    opposers: [],
  }]));

  for (const rev of reviews) {
    for (const row of rev.rows || []) {
      const slot = map.get(row.id);
      if (!slot) continue;
      const stance = row?.tradeoff?.stance;
      if (stance === 'support') {
        slot.support += 1;
        slot.supporters.push(rev.member);
      } else if (stance === 'oppose') {
        slot.oppose += 1;
        slot.opposers.push(rev.member);
      } else if (stance === 'mixed') {
        slot.mixed += 1;
      }
      if (Array.isArray(row.hardVeto)) {
        slot.hardVetoCount += row.hardVeto.length;
      }
    }
  }

  const standings = [...map.values()];
  const hasClean = standings.some((s) => s.hardVetoCount === 0);
  const rankTuple = (s) => [
    hasClean ? (s.hardVetoCount === 0 ? 1 : 0) : 0,
    s.support,
    -s.oppose,
    -s.hardVetoCount,
  ];
  const cmpTuple = (a, b) => {
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return b[i] - a[i];
    }
    return 0;
  };

  standings.sort((a, b) => cmpTuple(rankTuple(a), rankTuple(b)) || a.order - b.order);

  const topTuple = rankTuple(standings[0]);
  const leaders = standings.filter((s) => cmpTuple(rankTuple(s), topTuple) === 0);
  // blind-decision 服务端要求保留 2 至 3 个不同分支
  const branchCount = Math.min(3, Math.max(2, standings.length));
  const branchIds = standings.slice(0, branchCount).map((s) => s.id);

  if (leaders.length === 1) {
    return {
      status: 'winner',
      winner: leaders[0],
      tied: [],
      standings,
      branchIds,
    };
  }
  return {
    status: 'tie',
    winner: null,
    tied: leaders,
    standings,
    branchIds,
  };
}

export function findPendingDecisionRequests(messages) {
  const resolvedIds = new Set();
  for (const m of messages || []) {
    if (m?.decisionResult?.messageId) resolvedIds.add(m.decisionResult.messageId);
  }
  const pending = [];
  for (const m of messages || []) {
    if (m?.decisionRequest && !resolvedIds.has(m.id)) {
      pending.push({
        messageId: m.id,
        proposer: m.speaker,
        question: m.decisionRequest.question,
        options: m.decisionRequest.options,
      });
    }
  }
  return pending;
}

export function buildBallotPrompt(question, options, { isRevote = false } = {}) {
  const letters = options.map((_, i) => optionLabel(i));
  const lines = [
    isRevote
      ? '【自动托管 · 平票复投】上一轮出现平票，请仅在以下并列候选里重新投票。'
      : '【自动托管 · 并发投票】请所有参会成员独立投票，按选票数最高定案。',
    `议题：${question}`,
    ...options.map((opt, idx) => `${letters[idx]}. ${opt}`),
    '',
    `格式硬约束：第一行必须严格输出 \`VOTE: ${letters.join('` 或 `VOTE: ')}\`（只能选一个字母），第二行用 1–2 句大白话说明核心理由；不要回复 [PASS]。`,
  ];
  return lines.join('\n');
}

export function extractStructuredHandoff(state, {
  roomUrl = null,
  savedPath = null,
  minutesMarkdown = null,
  autopilotLog = [],
  status = 'completed',
  tieDetails = null,
} = {}) {
  const meeting = state?.meeting || {};
  const messages = Array.isArray(meeting.messages) ? meeting.messages : [];
  const decisions = messages
    .filter((m) => m?.decisionResult)
    .map((m) => ({
      messageId: m.decisionResult.messageId,
      question: m.decisionResult.question,
      choice: m.decisionResult.choice,
      label: Number.isInteger(m.decisionResult.choice) ? optionLabel(m.decisionResult.choice) : null,
      selected: m.decisionResult.selected,
      dismissed: Boolean(m.decisionResult.dismissed),
      ts: m.ts,
    }));

  const substantive = messages.filter((m) =>
    !m.isPass && !m.system && m.speaker !== '系统' && m.speaker !== '用户' && m.speaker !== '会议页');

  const summarySpeaker = meeting.summarySpeaker || null;
  const summaryMsg = summarySpeaker
    ? [...substantive].reverse().find((m) => m.speaker === summarySpeaker)
    : null;

  const finalMessages = substantive.slice(-6).map((m) => ({
    id: m.id,
    speaker: m.speaker,
    ts: m.ts,
    model: m.modelReported || m.model || null,
    text: m.text,
  }));

  return {
    ok: status === 'completed',
    status,
    roomUrl,
    meetingId: meeting.id || null,
    topic: meeting.topic || '',
    activeMembers: meeting.activeMembers || [],
    summarySpeaker,
    savedPath: savedPath || meeting.savedPath || null,
    ended: meeting.ended || null,
    pendingDecisions: findPendingDecisionRequests(messages),
    decisions,
    blindDecision: meeting.blindProposal?.decision || null,
    autopilot: autopilotLog,
    tieDetails,
    convergenceSummary: summaryMsg ? { speaker: summaryMsg.speaker, text: summaryMsg.text, ts: summaryMsg.ts } : null,
    finalMessages,
    minutesLength: typeof minutesMarkdown === 'string' ? minutesMarkdown.length : 0,
    minutesExcerpt: typeof minutesMarkdown === 'string' ? minutesMarkdown.slice(0, 4000) : null,
  };
}

// ---------------------------------------------------------------------------
// 2. HTTP 客户端、厅堂拉起、SSE 保活与等待收敛
// ---------------------------------------------------------------------------

async function httpJson(url, { method = 'GET', body = undefined, headers = {}, timeoutMs = 15000 } = {}) {
  const safeOrigin = assertLoopbackUrl(url);
  const reqHeaders = { ...headers };
  let payload;
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (method !== 'GET' && !reqHeaders.Origin) {
    reqHeaders.Origin = safeOrigin;
  }
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const detail = json?.error || json?.raw || res.statusText;
    const err = new Error(`HTTP ${res.status} ${method} ${url}: ${detail}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

async function isLobbyAlive(lobbyOrigin) {
  try {
    const rooms = await httpJson(`${lobbyOrigin}/rooms`, { timeoutMs: 3000 });
    return Array.isArray(rooms);
  } catch {
    return false;
  }
}

export async function ensureLobby({ lobbyPort = DEFAULT_LOBBY_PORT, log = () => {} } = {}) {
  const lobbyOrigin = assertLoopbackUrl(`http://127.0.0.1:${lobbyPort}`);
  if (await isLobbyAlive(lobbyOrigin)) return lobbyOrigin;

  const lobbyEntry = path.join(__dirname, 'lobby.mjs');
  if (!fs.existsSync(lobbyEntry)) {
    throw new Error(`找不到厅堂入口脚本: ${lobbyEntry}`);
  }
  log(`[auto] 厅堂 ${lobbyOrigin} 未运行，正在后台拉起 lobby.mjs --no-open ...`);
  const child = spawn(process.execPath, [lobbyEntry, '--no-open'], {
    cwd: __dirname,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ROUNDTABLE_LOBBY_PORT: String(lobbyPort) },
  });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isLobbyAlive(lobbyOrigin)) return lobbyOrigin;
    await wait(250);
  }
  throw new Error(`拉起厅堂超时（${lobbyOrigin}）`);
}

export async function activateRoom({
  roomUrl = null,
  lobbyPort = DEFAULT_LOBBY_PORT,
  room = 'main',
  newRoom = false,
  log = () => {},
} = {}) {
  if (roomUrl) {
    return assertLoopbackUrl(roomUrl);
  }
  const lobbyOrigin = await ensureLobby({ lobbyPort, log });
  let targetRoom = room;
  if (newRoom) {
    const before = await httpJson(`${lobbyOrigin}/rooms`);
    const beforeIds = new Set(before.map((r) => r.id));
    await httpJson(`${lobbyOrigin}/create?count=1`, { method: 'POST', headers: { Origin: lobbyOrigin } });
    const after = await httpJson(`${lobbyOrigin}/rooms`);
    const created = after.find((r) => !beforeIds.has(r.id));
    if (!created) throw new Error('通过厅堂新建圆桌失败');
    targetRoom = created.id;
    log(`[auto] 已新建独立圆桌: ${targetRoom}`);
  }
  const activated = await httpJson(`${lobbyOrigin}/activate/${encodeURIComponent(targetRoom)}`, {
    method: 'POST',
    headers: { Origin: lobbyOrigin },
    timeoutMs: 35000,
  });
  if (!activated?.url) throw new Error(`激活房间 ${targetRoom} 未返回有效地址`);
  return assertLoopbackUrl(activated.url);
}

/**
 * 若目标房间开启了 autoExitOnClose，在脚本等待期间挂一条轻量 SSE 保活流，
 * 避免无浏览器标签页时被 30 秒 startup-no-client 定时器提前关闭。
 */
function startSseKeepalive(roomOrigin, enabled) {
  if (!enabled) return () => {};
  const parsed = new URL(`${roomOrigin}/api/events`);
  let req = null;
  let closed = false;
  try {
    req = http.get({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      headers: { Accept: 'text/event-stream' },
    }, (res) => {
      res.resume(); // 丢弃字节流，只维持连接
    });
    req.on('error', () => {});
  } catch {
    return () => {};
  }
  return () => {
    if (closed) return;
    closed = true;
    try { req?.destroy(); } catch { /* noop */ }
  };
}

function openBrowserUrl(targetUrl) {
  const safe = assertLoopbackUrl(targetUrl);
  if (process.platform === 'win32') {
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safe], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [safe], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [safe], { detached: true, stdio: 'ignore' }).unref();
  }
}

export async function waitUntilIdle(roomOrigin, {
  pollMs = 2000,
  timeoutSec = 1800,
  predicate = null,
  log = () => {},
} = {}) {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastSpeaker = null;
  let lastMsgCount = -1;

  while (Date.now() < deadline) {
    const state = await httpJson(`${roomOrigin}/api/state`, { timeoutMs: 10000 });
    const msgCount = state?.meeting?.messages?.length || 0;
    const speaker = state?.currentSpeaker || null;
    if (speaker !== lastSpeaker || msgCount !== lastMsgCount) {
      log(`[auto] 状态: chatBusy=${Boolean(state.chatBusy)} speaker=${speaker || '-'} msgs=${msgCount} autoRemaining=${state.autoRemaining ?? 0}`);
      lastSpeaker = speaker;
      lastMsgCount = msgCount;
    }
    const idle = !state.chatBusy && !state.busy && Number(state.autoRemaining || 0) === 0;
    if (predicate ? predicate(state, idle) : idle) {
      return state;
    }
    await wait(pollMs);
  }
  throw new Error(`等待圆桌收敛超时（>${timeoutSec}s）`);
}

// ---------------------------------------------------------------------------
// 3. 成员配置解析与核心流程（convene / watch / vote / minutes / status）
// ---------------------------------------------------------------------------

export function parseMemberSettingSpec(spec) {
  // 格式: memberId:model[:effort[:fast]]
  const parts = String(spec || '').split(':');
  if (parts.length < 2 || !parts[0].trim() || !parts[1].trim()) {
    throw new Error(`成员设置格式无效（应为 id:model[:effort[:fast]]）: ${spec}`);
  }
  const [id, model, effort, fastFlag] = parts.map((s) => s.trim());
  const cfg = { model };
  if (effort) cfg.effort = effort;
  if (fastFlag === 'fast' || fastFlag === 'true' || fastFlag === '1') cfg.fast = true;
  else if (fastFlag === 'normal' || fastFlag === 'false' || fastFlag === '0') cfg.fast = false;
  return { id, cfg };
}

async function runParallelBallotAndTally(roomOrigin, {
  question,
  options,
  activeMembers,
  chair = null,
  minVotes = 1,
  isRevote = false,
  pollMs = 2000,
  timeoutSec = 1800,
  log = () => {},
}) {
  const before = await httpJson(`${roomOrigin}/api/state`);
  const startLen = before.meeting.messages.length;
  const ballotText = buildBallotPrompt(question, options, { isRevote });

  await httpJson(`${roomOrigin}/api/user/message`, {
    method: 'POST',
    body: { text: ballotText },
  });
  await httpJson(`${roomOrigin}/api/turn/parallel`, {
    method: 'POST',
    body: { members: activeMembers },
  });

  const after = await waitUntilIdle(roomOrigin, { pollMs, timeoutSec, log });
  const newMessages = (after.meeting.messages || []).slice(startLen + 1);
  const memberSet = new Set(activeMembers);
  const ballots = newMessages
    .filter((m) => memberSet.has(m.speaker) && m.mode === 'parallel')
    .map((m) => ({ member: m.speaker, text: m.text, isPass: Boolean(m.isPass) }));

  const tally = tallyVotes(ballots, options, { minVotes, chair });
  return { state: after, tally };
}

async function maybeRunSummaryForNonActiveSpeaker(roomOrigin, state, {
  summarySpeaker,
  pollMs = 2000,
  timeoutSec = 1800,
  log = () => {},
}) {
  if (!summarySpeaker) return state;
  const active = state?.meeting?.activeMembers || [];
  if (active.includes(summarySpeaker)) return state; // 服务端已在 allPass 时原生触发
  if (!state?.members?.[summarySpeaker]?.available) {
    log(`[auto] 提示：总结人 ${summarySpeaker} 当前不可用，跳过补发总结`);
    return state;
  }

  log(`[auto] 总结人 ${summarySpeaker} 不在主讨论席位中，正在补跑单棒收敛大白话总结...`);
  const originalActive = [...active];
  const nextActive = [...originalActive, summarySpeaker];
  await httpJson(`${roomOrigin}/api/meeting/config`, {
    method: 'POST',
    body: { activeMembers: nextActive },
  });
  try {
    await httpJson(`${roomOrigin}/api/user/message`, {
      method: 'POST',
      body: {
        text: `@${summarySpeaker} 本轮讨论已收敛，请你用 200–400 字自然大白话输出总结（不要回复 [PASS]）：1) 定下了什么；2) 关键分歧或待办；3) 下一步由谁接手什么。`,
      },
    });
    await httpJson(`${roomOrigin}/api/turn/step`, {
      method: 'POST',
      body: { who: summarySpeaker },
    });
    await waitUntilIdle(roomOrigin, { pollMs, timeoutSec, log });
  } finally {
    await httpJson(`${roomOrigin}/api/meeting/config`, {
      method: 'POST',
      body: { activeMembers: originalActive },
    }).catch(() => {});
  }
  return httpJson(`${roomOrigin}/api/state`);
}

async function runAutopilotDecisions(roomOrigin, initialState, {
  mode = 'discuss',
  autopilot = 'off',
  onTie = 'revote',
  tieFallback = 'pause',
  chair = null,
  minVotes = 1,
  maxAutopilotRounds = 3,
  ballotQuestion = null,
  ballotOptions = null,
  pollMs = 2000,
  timeoutSec = 1800,
  log = () => {},
}) {
  let state = initialState;
  const autopilotLog = [];
  if (autopilot !== 'majority') {
    return { state, autopilotLog, status: 'completed', tieDetails: null };
  }

  // 模式 A：盲评自动最高票定案
  if (mode === 'blind' || (state?.meeting?.blindProposal?.reviewed && !state?.meeting?.blindProposal?.decision)) {
    const bp = state?.meeting?.blindProposal;
    if (bp && bp.reviewed && !bp.decision) {
      const tally = tallyBlindReviews(bp);
      let chosen = tally.winner;
      let tieResolution = null;
      if (tally.status === 'tie') {
        if (onTie === 'first' || tieFallback === 'first') {
          chosen = tally.tied[0];
          tieResolution = 'first_order';
        } else {
          autopilotLog.push({ kind: 'blind', tally, resolved: false, reason: 'tie' });
          return { state, autopilotLog, status: 'needs_human_tie', tieDetails: tally };
        }
      }
      if (chosen) {
        log(`[auto] 盲评最高票胜出：${chosen.id}（支持 ${chosen.support} / 反对 ${chosen.oppose} / 硬伤 ${chosen.hardVetoCount}）`);
        await httpJson(`${roomOrigin}/api/turn/blind-decision`, {
          method: 'POST',
          body: {
            meetingId: state.meeting.id,
            roundId: bp.id,
            branchIds: tally.branchIds,
            selectedId: chosen.id,
          },
        });
        state = await httpJson(`${roomOrigin}/api/state`);
        autopilotLog.push({
          kind: 'blind',
          roundId: bp.id,
          selectedId: chosen.id,
          branchIds: tally.branchIds,
          tieResolution,
          tally,
          resolved: true,
        });
      }
    }
    return { state, autopilotLog, status: 'completed', tieDetails: null };
  }

  // 模式 B：自由讨论中的「请你拍板」卡 / 显式选项并发投票并自动提交最高票
  for (let round = 0; round < maxAutopilotRounds; round += 1) {
    const pending = findPendingDecisionRequests(state.meeting.messages);
    const target = pending[0] || (round === 0 && Array.isArray(ballotOptions) && ballotOptions.length >= 2
      ? { messageId: null, question: ballotQuestion || state.meeting.topic || '路线选择', options: ballotOptions }
      : null);
    if (!target) break;

    const activeMembers = state.meeting.activeMembers || [];
    log(`[auto] 检测到待拍板议题「${target.question}」，发起并发最高票投票（${target.options.length} 项）...`);
    let { state: afterBallot, tally } = await runParallelBallotAndTally(roomOrigin, {
      question: target.question,
      options: target.options,
      activeMembers,
      chair,
      minVotes,
      isRevote: false,
      pollMs,
      timeoutSec,
      log,
    });
    state = afterBallot;

    let winner = tally.winner;
    let tieResolution = tally.tieBrokenBy || null;
    let revoteTally = null;

    if (tally.status === 'tie' && onTie === 'revote') {
      log(`[auto] 出现平票（${tally.tied.map((t) => `${t.label}:${t.votes}票`).join(' vs ')}），发起一轮并列候选复投...`);
      const tiedOptions = tally.tied.map((t) => t.text);
      const rev = await runParallelBallotAndTally(roomOrigin, {
        question: target.question,
        options: tiedOptions,
        activeMembers,
        chair,
        minVotes,
        isRevote: true,
        pollMs,
        timeoutSec,
        log,
      });
      state = rev.state;
      revoteTally = rev.tally;
      if (rev.tally.status === 'winner') {
        const orig = tally.tied[rev.tally.winner.index];
        winner = orig;
        tieResolution = rev.tally.tieBrokenBy ? `revote+${rev.tally.tieBrokenBy}` : 'revote';
      } else {
        tally = { ...tally, revoteTally };
      }
    }

    if (!winner) {
      const effectivePolicy = onTie === 'revote' ? tieFallback : onTie;
      if (effectivePolicy === 'first' && tally.tied?.length > 0) {
        winner = tally.tied[0];
        tieResolution = 'first_order';
      } else {
        autopilotLog.push({
          kind: 'ballot',
          round: round + 1,
          question: target.question,
          messageId: target.messageId,
          tally,
          revoteTally,
          resolved: false,
          reason: tally.status,
        });
        return { state, autopilotLog, status: 'needs_human_tie', tieDetails: { question: target.question, tally, revoteTally } };
      }
    }

    log(`[auto] 最高票胜出：${winner.label}. ${winner.text}（${winner.votes} 票${tieResolution ? `，平票规则=${tieResolution}` : ''}）`);
    if (target.messageId) {
      await httpJson(`${roomOrigin}/api/decisions/resolve`, {
        method: 'POST',
        body: {
          meetingId: state.meeting.id,
          messageId: target.messageId,
          choice: winner.index,
          steps: 8,
          mode: 'until',
        },
      });
      state = await waitUntilIdle(roomOrigin, { pollMs, timeoutSec, log });
    } else {
      // 非拍板卡的自定义投票：将结果发回群聊并继续收敛
      await httpJson(`${roomOrigin}/api/user/message`, {
        method: 'POST',
        body: {
          text: `【自动托管最高票定案】议题「${target.question}」经并发投票，最高票选定：${winner.label}. ${winner.text}（${winner.votes} 票）。请围绕该定案收敛收尾。`,
          untilDone: true,
        },
      });
      state = await waitUntilIdle(roomOrigin, { pollMs, timeoutSec, log });
    }

    autopilotLog.push({
      kind: 'ballot',
      round: round + 1,
      question: target.question,
      messageId: target.messageId,
      winner: { index: winner.index, label: winner.label, text: winner.text, votes: winner.votes, voters: winner.voters },
      tieResolution,
      tally,
      revoteTally,
      resolved: true,
    });
  }

  return { state, autopilotLog, status: 'completed', tieDetails: null };
}

async function saveAndReadMinutes(roomOrigin, { save = true, end = false } = {}) {
  let savedPath = null;
  if (save) {
    const res = await httpJson(`${roomOrigin}/api/meeting/save`, { method: 'POST', body: {} });
    savedPath = res.savedPath || null;
  }
  if (end) {
    await httpJson(`${roomOrigin}/api/meeting/end`, { method: 'POST', body: {} });
  }
  const state = await httpJson(`${roomOrigin}/api/state`);
  const effectivePath = savedPath || state?.meeting?.savedPath || null;
  let minutesMarkdown = null;
  if (effectivePath && fs.existsSync(effectivePath)) {
    minutesMarkdown = fs.readFileSync(effectivePath, 'utf8');
  }
  return { state, savedPath: effectivePath, minutesMarkdown };
}

export async function runConvene(opts) {
  const log = opts.log || (() => {});
  const roomOrigin = await activateRoom({
    roomUrl: opts.roomUrl,
    lobbyPort: opts.lobbyPort,
    room: opts.room,
    newRoom: opts.newRoom,
    log,
  });

  let state = await httpJson(`${roomOrigin}/api/state`);
  const releaseKeepalive = startSseKeepalive(roomOrigin, Boolean(state.autoExitOnClose) && !opts.open);

  try {
    if (state.busy || state.chatBusy) {
      if (opts.forceStop) {
        log('[auto] 房间正忙，按 --force-stop 暂停原回合...');
        await httpJson(`${roomOrigin}/api/turn/stop`, { method: 'POST', body: {} });
        state = await waitUntilIdle(roomOrigin, { pollMs: 500, timeoutSec: 30, log });
      } else {
        throw new Error(`房间 ${roomOrigin} 当前正忙（发言人：${state.currentSpeaker || '未知'}），请改用 --new-room、watch 或 --force-stop`);
      }
    }

    if (opts.open) openBrowserUrl(roomOrigin);

    const newBody = {};
    if (opts.topic) newBody.topic = opts.topic;
    state = await httpJson(`${roomOrigin}/api/meeting/new`, { method: 'POST', body: newBody });
    log(`[auto] 已新建会议: ${state.meeting.id} (${roomOrigin})`);

    const configBody = {};
    if (opts.topic) configBody.topic = opts.topic;
    if (Array.isArray(opts.members) && opts.members.length > 0) {
      configBody.memberOrder = opts.members;
      configBody.activeMembers = opts.members;
    }
    if (opts.memberSettings && Object.keys(opts.memberSettings).length > 0) {
      configBody.memberSettings = opts.memberSettings;
    }
    if (opts.summarySpeaker !== undefined) {
      configBody.summarySpeaker = opts.summarySpeaker;
    }
    if (Object.keys(configBody).length > 0) {
      state = await httpJson(`${roomOrigin}/api/meeting/config`, { method: 'POST', body: configBody });
    }

    const mode = opts.mode || 'discuss';
    if (mode === 'blind') {
      log('[auto] 启动盲答阶段（proposal）...');
      await httpJson(`${roomOrigin}/api/turn/blind`, {
        method: 'POST',
        body: { stage: 'proposal', question: opts.prompt },
      });
      state = await waitUntilIdle(roomOrigin, {
        pollMs: opts.pollMs,
        timeoutSec: opts.timeoutSec,
        predicate: (s, idle) => idle && Boolean(s.meeting?.blindProposal),
        log,
      });
      log('[auto] 盲答已亮牌，启动盲评阶段（review）...');
      await httpJson(`${roomOrigin}/api/turn/blind`, {
        method: 'POST',
        body: { stage: 'review' },
      });
      state = await waitUntilIdle(roomOrigin, {
        pollMs: opts.pollMs,
        timeoutSec: opts.timeoutSec,
        predicate: (s, idle) => idle && Boolean(s.meeting?.blindProposal?.reviewed),
        log,
      });
    } else if (mode === 'parallel-then-discuss') {
      await httpJson(`${roomOrigin}/api/user/message`, {
        method: 'POST',
        body: { text: opts.prompt },
      });
      log('[auto] 发起首轮并发齐答...');
      await httpJson(`${roomOrigin}/api/turn/parallel`, { method: 'POST', body: {} });
      await waitUntilIdle(roomOrigin, { pollMs: opts.pollMs, timeoutSec: opts.timeoutSec, log });
      log('[auto] 转入自由接力讨论至收敛...');
      await httpJson(`${roomOrigin}/api/turn/auto`, {
        method: 'POST',
        body: opts.steps ? { steps: opts.steps, untilDone: false } : { untilDone: true },
      });
      state = await waitUntilIdle(roomOrigin, { pollMs: opts.pollMs, timeoutSec: opts.timeoutSec, log });
    } else {
      const msgBody = opts.steps
        ? { text: opts.prompt, autoSteps: opts.steps, untilDone: false }
        : { text: opts.prompt, untilDone: true };
      await httpJson(`${roomOrigin}/api/user/message`, { method: 'POST', body: msgBody });
      if (opts.noWait) {
        return extractStructuredHandoff(await httpJson(`${roomOrigin}/api/state`), {
          roomUrl: roomOrigin,
          status: 'started',
        });
      }
      state = await waitUntilIdle(roomOrigin, { pollMs: opts.pollMs, timeoutSec: opts.timeoutSec, log });
    }

    const ap = await runAutopilotDecisions(roomOrigin, state, {
      mode,
      autopilot: opts.autopilot || 'off',
      onTie: opts.onTie || 'revote',
      tieFallback: opts.tieFallback || 'pause',
      chair: opts.chair || null,
      minVotes: opts.minVotes ?? 1,
      maxAutopilotRounds: opts.maxAutopilotRounds ?? 3,
      ballotQuestion: opts.ballotQuestion || null,
      ballotOptions: opts.ballotOptions || null,
      pollMs: opts.pollMs,
      timeoutSec: opts.timeoutSec,
      log,
    });
    state = ap.state;

    if (ap.status === 'completed' && opts.summarySpeaker && opts.summaryAfterConverge !== false) {
      state = await maybeRunSummaryForNonActiveSpeaker(roomOrigin, state, {
        summarySpeaker: opts.summarySpeaker,
        pollMs: opts.pollMs,
        timeoutSec: opts.timeoutSec,
        log,
      });
    }

    const saved = await saveAndReadMinutes(roomOrigin, {
      save: opts.save !== false,
      end: Boolean(opts.end) && ap.status === 'completed',
    });

    return extractStructuredHandoff(saved.state, {
      roomUrl: roomOrigin,
      savedPath: saved.savedPath,
      minutesMarkdown: saved.minutesMarkdown,
      autopilotLog: ap.autopilotLog,
      status: ap.status,
      tieDetails: ap.tieDetails,
    });
  } finally {
    releaseKeepalive();
  }
}

export async function runWatch(opts) {
  const log = opts.log || (() => {});
  const roomOrigin = await activateRoom({
    roomUrl: opts.roomUrl,
    lobbyPort: opts.lobbyPort,
    room: opts.room,
    log,
  });

  let state = await httpJson(`${roomOrigin}/api/state`);
  const releaseKeepalive = startSseKeepalive(roomOrigin, Boolean(state.autoExitOnClose) && !opts.open);
  try {
    state = await waitUntilIdle(roomOrigin, { pollMs: opts.pollMs, timeoutSec: opts.timeoutSec, log });
    const ap = await runAutopilotDecisions(roomOrigin, state, {
      mode: state.meeting?.blindProposal?.reviewed && !state.meeting?.blindProposal?.decision ? 'blind' : 'discuss',
      autopilot: opts.autopilot || 'off',
      onTie: opts.onTie || 'revote',
      tieFallback: opts.tieFallback || 'pause',
      chair: opts.chair || null,
      minVotes: opts.minVotes ?? 1,
      maxAutopilotRounds: opts.maxAutopilotRounds ?? 3,
      ballotQuestion: opts.ballotQuestion || null,
      ballotOptions: opts.ballotOptions || null,
      pollMs: opts.pollMs,
      timeoutSec: opts.timeoutSec,
      log,
    });
    state = ap.state;
    if (ap.status === 'completed' && opts.summarySpeaker && opts.summaryAfterConverge !== false) {
      state = await maybeRunSummaryForNonActiveSpeaker(roomOrigin, state, {
        summarySpeaker: opts.summarySpeaker,
        pollMs: opts.pollMs,
        timeoutSec: opts.timeoutSec,
        log,
      });
    }
    const saved = await saveAndReadMinutes(roomOrigin, {
      save: opts.save !== false,
      end: Boolean(opts.end) && ap.status === 'completed',
    });
    return extractStructuredHandoff(saved.state, {
      roomUrl: roomOrigin,
      savedPath: saved.savedPath,
      minutesMarkdown: saved.minutesMarkdown,
      autopilotLog: ap.autopilotLog,
      status: ap.status,
      tieDetails: ap.tieDetails,
    });
  } finally {
    releaseKeepalive();
  }
}

export async function runVote(opts) {
  const log = opts.log || (() => {});
  const roomOrigin = await activateRoom({
    roomUrl: opts.roomUrl,
    lobbyPort: opts.lobbyPort,
    room: opts.room,
    log,
  });
  const state = await httpJson(`${roomOrigin}/api/state`);
  const releaseKeepalive = startSseKeepalive(roomOrigin, Boolean(state.autoExitOnClose));
  try {
    const ap = await runAutopilotDecisions(roomOrigin, state, {
      mode: 'discuss',
      autopilot: 'majority',
      onTie: opts.onTie || 'revote',
      tieFallback: opts.tieFallback || 'pause',
      chair: opts.chair || null,
      minVotes: opts.minVotes ?? 1,
      maxAutopilotRounds: 1,
      ballotQuestion: opts.ballotQuestion || null,
      ballotOptions: opts.ballotOptions || null,
      pollMs: opts.pollMs,
      timeoutSec: opts.timeoutSec,
      log,
    });
    const saved = await saveAndReadMinutes(roomOrigin, {
      save: opts.save !== false,
      end: false,
    });
    return extractStructuredHandoff(saved.state, {
      roomUrl: roomOrigin,
      savedPath: saved.savedPath,
      minutesMarkdown: saved.minutesMarkdown,
      autopilotLog: ap.autopilotLog,
      status: ap.status,
      tieDetails: ap.tieDetails,
    });
  } finally {
    releaseKeepalive();
  }
}

export async function runMinutes(opts) {
  if (opts.file) {
    const md = fs.readFileSync(opts.file, 'utf8');
    return {
      ok: true,
      status: 'completed',
      savedPath: path.resolve(opts.file),
      minutesLength: md.length,
      minutesExcerpt: md.slice(0, 8000),
    };
  }
  const roomOrigin = await activateRoom({
    roomUrl: opts.roomUrl,
    lobbyPort: opts.lobbyPort,
    room: opts.room,
    log: opts.log || (() => {}),
  });
  const saved = await saveAndReadMinutes(roomOrigin, { save: opts.save !== false, end: Boolean(opts.end) });
  return extractStructuredHandoff(saved.state, {
    roomUrl: roomOrigin,
    savedPath: saved.savedPath,
    minutesMarkdown: saved.minutesMarkdown,
    status: 'completed',
  });
}

export async function runStatus(opts) {
  const lobbyOrigin = assertLoopbackUrl(`http://127.0.0.1:${opts.lobbyPort || DEFAULT_LOBBY_PORT}`);
  const lobbyAlive = await isLobbyAlive(lobbyOrigin);
  const rooms = lobbyAlive ? await httpJson(`${lobbyOrigin}/rooms`) : [];
  let roomState = null;
  const targetUrl = opts.roomUrl || `http://127.0.0.1:${DEFAULT_MAIN_PORT}`;
  try {
    const st = await httpJson(`${assertLoopbackUrl(targetUrl)}/api/state`, { timeoutMs: 3000 });
    roomState = {
      url: targetUrl,
      meetingId: st.meeting?.id,
      topic: st.meeting?.topic,
      busy: Boolean(st.busy),
      chatBusy: Boolean(st.chatBusy),
      currentSpeaker: st.currentSpeaker,
      autoRemaining: st.autoRemaining,
      activeMembers: st.meeting?.activeMembers,
      summarySpeaker: st.meeting?.summarySpeaker,
      messageCount: st.meeting?.messages?.length || 0,
      pendingDecisions: findPendingDecisionRequests(st.meeting?.messages),
      blindReviewAvailable: Boolean(st.meeting?.blindReviewAvailable),
      savedPath: st.meeting?.savedPath || null,
    };
  } catch {
    roomState = null;
  }
  return { ok: true, lobbyOrigin, lobbyAlive, rooms, room: roomState };
}

// ---------------------------------------------------------------------------
// 4. CLI 参数解析与入口
// ---------------------------------------------------------------------------

function usageText() {
  return `用法:
  node roundtable-auto.mjs <convene|watch|vote|minutes|status> [选项]
  roundtable.cmd auto <convene|watch|vote|minutes|status> [选项]

常用示例:
  1) 一键开会 + 全自动最高票托管 + 自动存纪要并输出 JSON 交接包:
     node roundtable-auto.mjs convene \\
       --topic "路线决策" \\
       --members "agentA,agentB,agentC" \\
       --setting "agentB:gpt-6.2-astra:high:fast" \\
       --summary-speaker "agentD" \\
       --prompt-file ./brief.md \\
       --autopilot majority \\
       --on-tie revote \\
       --out-json ./handoff.json --json

  2) 盲答 + 盲评 + 自动最高票选定分支:
     node roundtable-auto.mjs convene --mode blind --autopilot majority --prompt-file ./brief.md --json

  3) 接管正在进行的圆桌，等开完自动存纪要并吐出交接包:
     node roundtable-auto.mjs watch --room main --autopilot majority --out-json ./handoff.json --json

  4) 直接保存并读取当前会议纪要（给上游 Agent 自动推进下一步）:
     node roundtable-auto.mjs minutes --room main --json

核心选项:
  --room <id>                 厅堂房间编号（默认 main）
  --new-room                  从厅堂新建一张独立圆桌再开会（避免占主桌）
  --room-url <url>            直连本机房间地址（如 http://127.0.0.1:3847）
  --lobby-port <port>         厅堂端口（默认 3846）
  --topic <text>              会议标题
  --members <a,b,c>           参会成员（同时设定轮转顺序）
  --setting <id:m[:e[:fast]]> 可重复指定各席位模型/思考强度/快速档
  --settings-file <path>      从 JSON 文件读取 memberSettings 对象
  --summary-speaker <id>      收敛后阶段性总结人（不在主席位时自动补跑单棒总结）
  --prompt <text>             开场上下文与议题（传 "-" 从 stdin 读取）
  --prompt-file <path>        从文件读取开场上下文与议题
  --mode <discuss|parallel-then-discuss|blind>  讨论模式（默认 discuss）
  --steps <n>                 固定发言棒数（不填则自动讨论至全员 PASS 收敛）
  --autopilot <off|majority>  全自动托管模式：majority=按并发最高票自动拍板（默认 off）
  --ballot-question <text>    自定义投票问题（无拍板卡时配合 --ballot-options）
  --ballot-options <A||B||C>  用 "||" 分隔的自定义投票选项
  --on-tie <revote|pause|first> 平票处理（默认 revote；盲评不支持复投则降级为 tie-fallback）
  --tie-fallback <pause|first> 复投仍平票时的兜底策略（默认 pause，返回退出码 2）
  --chair <id>                可选平票裁决席位（仅在其投了并列第一之一时生效）
  --open                      同时在浏览器打开本场会议页面以便实时旁观
  --no-wait                   发完开场消息即返回（仅 convene）
  --no-save                   不自动保存 Markdown 纪要
  --end                       完成后结束会议
  --force-stop                若目标房间正忙，先暂停原回合再新建会议
  --poll-ms <ms>              状态轮询间隔毫秒（默认 2000）
  --timeout-sec <sec>         最大等待秒数（默认 1800）
  --out-json <path>           将结构化交接 JSON 写入指定文件
  --json                      仅在 stdout 输出结构化 JSON（日志走 stderr）
  --quiet                     关闭 stderr 进度日志
`;
}

export function parseCliArgs(argv) {
  const args = [...argv];
  if (args[0] === 'auto') args.shift();
  const cmd = args.shift();
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    return { cmd: 'help' };
  }
  const opts = {
    cmd,
    room: 'main',
    newRoom: false,
    roomUrl: null,
    lobbyPort: DEFAULT_LOBBY_PORT,
    topic: '',
    members: null,
    memberSettings: {},
    summarySpeaker: undefined,
    prompt: '',
    promptFile: null,
    mode: 'discuss',
    steps: null,
    autopilot: 'off',
    ballotQuestion: null,
    ballotOptions: null,
    onTie: 'revote',
    tieFallback: 'pause',
    chair: null,
    minVotes: 1,
    maxAutopilotRounds: 3,
    open: false,
    noWait: false,
    save: true,
    end: false,
    forceStop: false,
    pollMs: 2000,
    timeoutSec: 1800,
    outJson: null,
    json: false,
    quiet: false,
    file: null,
  };

  const nextVal = (flag) => {
    if (args.length === 0) throw new Error(`参数 ${flag} 缺少取值`);
    return args.shift();
  };

  while (args.length > 0) {
    const flag = args.shift();
    if (flag === '--room') opts.room = nextVal(flag);
    else if (flag === '--new-room') opts.newRoom = true;
    else if (flag === '--room-url') opts.roomUrl = nextVal(flag);
    else if (flag === '--lobby-port') opts.lobbyPort = Number(nextVal(flag));
    else if (flag === '--topic') opts.topic = nextVal(flag);
    else if (flag === '--members') opts.members = nextVal(flag).split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--setting') {
      const { id, cfg } = parseMemberSettingSpec(nextVal(flag));
      opts.memberSettings[id] = { ...(opts.memberSettings[id] || {}), ...cfg };
    } else if (flag === '--settings-file') {
      const loaded = JSON.parse(fs.readFileSync(nextVal(flag), 'utf8'));
      Object.assign(opts.memberSettings, loaded);
    } else if (flag === '--summary-speaker') opts.summarySpeaker = nextVal(flag) || null;
    else if (flag === '--prompt') opts.prompt = nextVal(flag);
    else if (flag === '--prompt-file') opts.promptFile = nextVal(flag);
    else if (flag === '--mode') opts.mode = nextVal(flag);
    else if (flag === '--steps') opts.steps = Number(nextVal(flag));
    else if (flag === '--autopilot') opts.autopilot = nextVal(flag);
    else if (flag === '--ballot-question') opts.ballotQuestion = nextVal(flag);
    else if (flag === '--ballot-options') opts.ballotOptions = nextVal(flag).split('||').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--on-tie') opts.onTie = nextVal(flag);
    else if (flag === '--tie-fallback') opts.tieFallback = nextVal(flag);
    else if (flag === '--chair') opts.chair = nextVal(flag);
    else if (flag === '--min-votes') opts.minVotes = Number(nextVal(flag));
    else if (flag === '--max-autopilot-rounds') opts.maxAutopilotRounds = Number(nextVal(flag));
    else if (flag === '--open') opts.open = true;
    else if (flag === '--no-open') opts.open = false;
    else if (flag === '--no-wait') opts.noWait = true;
    else if (flag === '--save') opts.save = true;
    else if (flag === '--no-save') opts.save = false;
    else if (flag === '--end') opts.end = true;
    else if (flag === '--force-stop') opts.forceStop = true;
    else if (flag === '--poll-ms') opts.pollMs = Number(nextVal(flag));
    else if (flag === '--timeout-sec') opts.timeoutSec = Number(nextVal(flag));
    else if (flag === '--out-json') opts.outJson = nextVal(flag);
    else if (flag === '--json') opts.json = true;
    else if (flag === '--quiet') opts.quiet = true;
    else if (flag === '--file') opts.file = nextVal(flag);
    else if (flag === '-h' || flag === '--help') return { cmd: 'help' };
    else throw new Error(`未知参数: ${flag}`);
  }
  return opts;
}

async function readStdinAll() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function formatHumanOutput(result) {
  const lines = [];
  lines.push(`状态: ${result.status || (result.ok ? 'ok' : 'error')}`);
  if (result.roomUrl) lines.push(`房间: ${result.roomUrl}`);
  if (result.meetingId) lines.push(`会议 ID: ${result.meetingId}`);
  if (result.topic) lines.push(`议题: ${result.topic}`);
  if (result.savedPath) lines.push(`纪要文件: ${result.savedPath}`);
  if (result.decisions?.length) {
    lines.push('已定案决定:');
    for (const d of result.decisions) {
      lines.push(`  - ${d.question} => ${d.label ? `${d.label}. ` : ''}${d.selected || '(已关闭)'}`);
    }
  }
  if (result.blindDecision?.selectedId) {
    lines.push(`盲评定案: ${result.blindDecision.selectedId}（保留分支: ${(result.blindDecision.branchIds || []).join(', ')}）`);
  }
  if (result.tieDetails) {
    lines.push('平票待人工裁决:');
    lines.push(JSON.stringify(result.tieDetails, null, 2));
  }
  if (result.convergenceSummary?.text) {
    lines.push(`\n阶段性总结（${result.convergenceSummary.speaker}）:\n${result.convergenceSummary.text}`);
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.cmd === 'help') {
    process.stdout.write(usageText());
    return;
  }

  const log = opts.quiet ? () => {} : (line) => process.stderr.write(`${line}\n`);
  opts.log = log;

  if (opts.promptFile) {
    opts.prompt = fs.readFileSync(opts.promptFile, 'utf8').trim();
  } else if (opts.prompt === '-') {
    opts.prompt = (await readStdinAll()).trim();
  }

  let result;
  if (opts.cmd === 'convene') {
    if (!opts.prompt) throw new Error('convene 需要通过 --prompt 或 --prompt-file 提供开场议题');
    result = await runConvene(opts);
  } else if (opts.cmd === 'watch') {
    result = await runWatch(opts);
  } else if (opts.cmd === 'vote') {
    result = await runVote(opts);
  } else if (opts.cmd === 'minutes') {
    result = await runMinutes(opts);
  } else if (opts.cmd === 'status') {
    result = await runStatus(opts);
  } else {
    throw new Error(`未知子命令: ${opts.cmd}（支持 convene / watch / vote / minutes / status）`);
  }

  if (opts.outJson) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outJson)), { recursive: true });
    fs.writeFileSync(opts.outJson, JSON.stringify(result, null, 2), 'utf8');
  }

  if (opts.json || opts.cmd === 'status') {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatHumanOutput(result)}\n`);
  }

  if (result.status === 'needs_human_tie') {
    process.exitCode = 2;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[roundtable-auto] 错误: ${err.message}\n`);
    process.exit(1);
  });
}
