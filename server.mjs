#!/usr/bin/env node
/**
 * server.mjs
 * 本地可视化 AI 圆桌自由讨论沙龙服务 v2（零依赖 Node.js HTTP + SSE）。
 * 仅绑定 127.0.0.1，支持：
 * - 并发齐答（全员同步独立作答，互不偷看本轮回答）
 * - 顺序自由接力、@点名优先、[PASS]跳过、手动单步点名
 * - 独立会议会话续聊 + 增量补发长度上限保护
 * - 按成员可切换模型与思考强度、一键导出 Markdown 纪要
 * - 静默无黑框启动 + 关闭全部浏览器标签页自动散会（5 秒刷新宽限期）
 */

import http from 'node:http';
import { decisionRequest, pendingDecisionFollowup } from './decision-request.mjs';
import { claimHistory, requestClaimVerification, recordClaimVerificationResult } from './claim-verification-events.mjs';
import { TaskReservations } from './task-reservations.mjs';
import { prepareStaging, diffStaging, commitStaging } from './card-staging.mjs';
import { inboxView, planDeliveries, projectInbox } from './task-inbox.mjs';
import { applyTaskEvent, prepareTaskDelivery, taskDeliveryStatus, taskReviewFromResult, taskSubmissionFromResult, contextSnapshotDir, verifyUserAction, evaluateHardChecks, assertHardChecksPassed, extractStructuredJson } from './meeting-tasks.mjs';
import { saveContextSnapshot } from './context-snapshot.mjs';
import { projectRoundtableGraph } from './roundtable-graph.mjs';
import { projectProgress } from './progress-heartbeat.mjs';
import { projectSummaries, stuckAlerts } from './progress-summary.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { reserveMeetingNumber } from './meeting-week.mjs';
import { getRoundtableAsset } from './roundtable-images.mjs';
import { saveMaterial, listMaterials } from './materials.mjs';
import { getQuotaSnapshot } from './quota.mjs';
import { beginRoundtableTurn } from './turn-lifecycle.mjs';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { appendEvent, readEvents, recoveryPlan } from './eventlog.mjs';
import { meetingMetadata, describeRecovery, restoreMeeting } from './meeting-recovery.mjs';
import { MEMBERS, refreshCatalogIfDue, createDefaultMemberSettings, buildMeetingPrompt, runMemberTurn } from './runners.mjs';
import { CONFIG, RUNNERS, saveConfig, reloadConfigIfChanged, sanitizeProviderCatalog } from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entryHash = createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex');
const execFileAsync = promisify(execFile);
const BASELINE_TOOL = CONFIG.baselineTool;
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');
const ICON_V2 = path.join(__dirname, 'roundtable-v2.ico');
const ICON_FALLBACK = path.join(__dirname, 'roundtable.ico');

const argv = process.argv.slice(2);
const noOpen = argv.includes('--no-open');
const autoExitOnClose = !argv.includes('--no-auto-exit');
const portIdx = argv.indexOf('--port');
const requestedPort = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : 3847;
const exitGraceIdx = argv.indexOf('--exit-grace-ms');
const EXIT_GRACE_MS = exitGraceIdx >= 0 && argv[exitGraceIdx + 1] ? Number(argv[exitGraceIdx + 1]) : 5000;
// agentD 2026-11-29 追加：--data <dir> 让隔离实例用独立数据目录，避免碰到 3847 正在跑的会议
const dataIdx = argv.indexOf('--data');
const DATA_DIR = dataIdx >= 0 && argv[dataIdx + 1] ? path.resolve(argv[dataIdx + 1]) : null;
const MEETING_DATA_ROOT = DATA_DIR || __dirname;
// 隔离实例（--data）一律写自己的 minutes；正式实例按配置 minutesDir，没配则落在数据根下
const MINUTES_DIR = DATA_DIR ? path.join(DATA_DIR, 'minutes') : (CONFIG.minutesDir || path.join(MEETING_DATA_ROOT, 'minutes'));
const STARTUP_GRACE_MS = 30000;

function createEmptyMeeting(topic = '', activeMembers = Object.keys(MEMBERS).filter(id => MEMBERS[id].enabledByDefault !== false), memberSettings = null) {
  const defaults = createDefaultMemberSettings();
  const merged = { ...defaults };
  if (memberSettings && typeof memberSettings === 'object') {
    for (const [k, v] of Object.entries(memberSettings)) {
      if (merged[k] && v && typeof v === 'object') {
        merged[k] = {
          model: v.model || merged[k].model,
          effort: v.effort || merged[k].effort,
        };
      }
    }
  }
  const allIds = Object.keys(MEMBERS);
  const createdAt = new Date();
  const week = null;
  const automaticTopic = '';
  return {
    id: randomUUID(),
    createdAt: createdAt.toISOString(),
    week,
    automaticTopic,
    topic: (typeof topic === 'string' && topic.trim()) || automaticTopic,
    memberOrder: [...allIds],
    activeMembers: activeMembers.filter((m) => MEMBERS[m]?.available),
    memberSettings: merged,
    summarySpeaker: null,
    tasks: [],
    messages: [],
    decisionConfirmations: [],
    blindProposal: null,
    sessions: {},       // { [member]: sessionId }
    lastSeenIndex: {},  // { [member]: number }
    seenOwnIds: {},     // { [member]: Set<string> }
    lastSpokeTurn: {},  // { [member]: number }
    pendingUserMsg: null,
    turnSeq: 0,
    savedPath: null,
    ended: null,
    dirty: false,
  };
}

let meeting = createEmptyMeeting();

function persistMeeting() {
  if (meeting.recovery && !meeting.recovery.chainOk) throw new Error('恢复记录已断链，当前会议只读');
  if (meeting.persisted) return;
  const { week, automaticTopic } = reserveMeetingNumber(MINUTES_DIR, new Date(meeting.createdAt));
  Object.assign(meeting, { week, automaticTopic, topic: meeting.topic || automaticTopic });
  appendEvent(meeting.id, { type: 'meeting_start', payload: meetingMetadata(meeting) }, MEETING_DATA_ROOT);
  meeting.persisted = true;
}
let busy = false;
let currentMode = null;       // 'sequential' | 'parallel' | null
let currentChatTurn = null;
let currentSpeaker = null;    // 单人发言时的名字，或并发时的拼接展示
let activeSpeakers = [];      // 当前正在思考的成员数组
let autoRemaining = 0;
let autoTotal = 0;
let autoUntilDone = false;
let pendingDecisionReply = null;

function continueAfterDecision() {
  if (!pendingDecisionReply || pendingDecisionReply.meetingId !== meeting.id ||
      meeting.ended || shuttingDown || chatBusy() || !chatActiveMembers().length ||
      meeting.recovery?.pendingTurns?.length) return;
  const { steps, untilDone } = pendingDecisionReply;
  pendingDecisionReply = null;
  runAutoDiscussion(steps, untilDone);
}

// 按开会时间（本机日期）取 ISO 周目录，如 2026-W48；2027-01-01 → 2026-W53
export function isoWeekDir(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (t.getDay() + 6) % 7; // 周一=0
  t.setDate(t.getDate() - dow + 3); // 移到本周周四
  const weekYear = t.getFullYear();
  const jan4 = new Date(weekYear, 0, 4);
  const week = 1 + Math.round(((t - jan4) / 86400000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
  return `${weekYear}-W${String(week).padStart(2, '0')}`;
}
const activeAborts = new Set();
const sseClients = new Set();

const reservations = new TaskReservations();
const inboxTickets = new Map();
const activeTaskMembers = new Set();

function taskStatus() {
  const members = [...activeTaskMembers];
  return { busy: busy || members.length > 0, chatBusy: chatBusy(), currentMode: currentMode || (members.length ? 'task' : null),
    currentSpeaker: currentSpeaker || members.join('、') || null, activeSpeakers: [...activeSpeakers, ...members] };
}

// 聊天回合和后台任务各有一条运行线：任务占用某位成员时，其余成员仍可继续开会。
function chatBusy() {
  return busy || autoRemaining > 0;
}

function chatActiveMembers() {
  return meeting.activeMembers.filter(member =>
    MEMBERS[member]?.available && !activeTaskMembers.has(member));
}

function isTaskQueued(card) {
  return [...inboxTickets.values()].some(ticket => ticket.card === card);
}

function enqueueTask(delivery, card, msgId) {
  if (isTaskQueued(card)) return;
  const { id } = meeting;
  appendEvent(id, { type: 'inbox_enqueue', payload: {
    msgId, from: '用户', to: delivery.recipient, taskId: card.id, dispatchId: delivery.dispatchId,
  } }, MEETING_DATA_ROOT);
  inboxTickets.set(msgId, { delivery, card, meetingId: id });
  pumpTaskInbox();
}

function pumpTaskInbox() {
  if (shuttingDown || !inboxTickets.size) return;
  const { id } = meeting;
  const events = readEvents(id, MEETING_DATA_ROOT);
  const chatMembers = new Set(activeSpeakers);
  if (currentSpeaker && meeting.activeMembers.includes(currentSpeaker)) chatMembers.add(currentSpeaker);
  const idle = new Set(meeting.activeMembers.filter(member =>
    !activeTaskMembers.has(member) && !chatMembers.has(member)));
  for (const event of planDeliveries(events, { idle })) {
    const msgId = event.payload.msgId;
    const ticket = inboxTickets.get(msgId);
    if (!ticket || ticket.meetingId !== id) continue;
    const { card, delivery } = ticket;
    let claim;
    try {
      if (!meeting.tasks.includes(card) || !idle.has(delivery.recipient)) throw new Error('任务或成员已变化');
      claim = reservations.reserve(delivery);
      if (claim.conflict) throw new Error('声明的写入文件或任务卡已经被占用');
    } catch (error) {
      appendEvent(id, { type: 'inbox_fail', payload: { msgId, reason: error.message } }, MEETING_DATA_ROOT);
      inboxTickets.delete(msgId);
      broadcast('error', { speaker: delivery.recipient, message: error.message });
      queueMicrotask(pumpTaskInbox);
      continue;
    }
    try {
      appendEvent(id, event, MEETING_DATA_ROOT);
    } catch (error) {
      claim.release();
      throw error;
    }
    inboxTickets.delete(msgId);
    executeTaskDelivery(delivery, card, msgId, claim.release).catch(error =>
      broadcast('error', { speaker: delivery.recipient, turnId: msgId, message: error.message }));
  }
}


let hadClientConnected = false;
let exitTimer = null;
let shuttingDown = false;

function abortAllActive() {
  pendingDecisionReply = null;
  stoppedGeneration += 1;
  for (const [msgId, ticket] of inboxTickets) {
    appendEvent(ticket.meetingId, { type: 'inbox_fail', payload: { msgId, reason: '任务队列已暂停' } }, MEETING_DATA_ROOT);
    inboxTickets.delete(msgId);
  }
  for (const turn of activeAborts) turn.cancel('user_or_shutdown');
}

function withDecisionRequest(message) {
  const request = decisionRequest(message);
  return request ? { ...message, decisionRequest: request } : message;
}

function broadcast(event, data) {
  if (event === 'message') data = withDecisionRequest(data);
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// 疑似卡住推群（agentA 2026-11-30）：有回合在跑时每 30 秒查一次；进程内计时器，不是系统计划任务
// 提醒可回看：文字随 note 落进事件日志；页面拉状态时以 meeting.notices 返回，前端按时间插进群聊。
// 不写进 meeting.messages——那里的内容会进成员提示词，系统提醒不该成为发言上下文。
let noticeCache = { meetingId: null, list: [] };
function meetingNotices() {
  if (noticeCache.meetingId !== meeting.id) {
    const list = meeting.persisted ? readEvents(meeting.id, MEETING_DATA_ROOT)
      .filter(ev => ev.type === 'note' && ev.payload?.kind === 'stuck_notice' && ev.payload.text)
      .map(ev => ({ ts: ev.ts, text: ev.payload.text })) : [];
    noticeCache = { meetingId: meeting.id, list };
  }
  return noticeCache.list;
}
function checkStuckTurns() {
  if (!activeAborts.size || !meeting.persisted) return;
  const activeTurnIds = [...activeAborts].map(turn => turn.turnId).filter(Boolean);
  for (const alert of stuckAlerts(readEvents(meeting.id, MEETING_DATA_ROOT), { now: Date.now(), activeTurnIds })) {
    const text = `${alert.member ?? '有成员'}疑似卡住：已 ${Math.round(alert.quietMs / 1000)} 秒没有新事件（最后在「${alert.step}」）。可以在侧栏看回合进度，必要时暂停。`;
    const ts = new Date().toISOString();
    appendEvent(meeting.id, { type: 'note', ts, payload: { kind: 'stuck_notice', turnId: alert.turnId, since: alert.since, text } }, MEETING_DATA_ROOT);
    meetingNotices().push({ ts, text });
    broadcast('notice', { text });
  }
}
setInterval(() => { try { checkStuckTurns(); } catch { /* 提醒失败不影响会议 */ } }, 30_000).unref();

function broadcastStatus(extra = {}) {
  if (pendingDecisionReply && !chatBusy()) setImmediate(continueAfterDecision);
  broadcast('status', {
    ...taskStatus(),
    autoRemaining,
    ...extra,
  });
}

function reconcileMeetingWithMembers(addedIds = [], autoEnableAdded = false) {
  const validIds = new Set(Object.keys(MEMBERS));
  meeting.memberOrder = (meeting.memberOrder || []).filter((id) => validIds.has(id));
  for (const id of Object.keys(MEMBERS)) {
    if (!meeting.memberOrder.includes(id)) meeting.memberOrder.push(id);
    if (!meeting.memberSettings[id]) {
      const m = MEMBERS[id];
      meeting.memberSettings[id] = { model: m.defaultModel, effort: m.defaultEffort };
    }
  }
  for (const id of Object.keys(meeting.memberSettings || {})) {
    if (!validIds.has(id)) delete meeting.memberSettings[id];
  }
  meeting.activeMembers = (meeting.activeMembers || []).filter((id) => validIds.has(id) && MEMBERS[id]?.available);
  if (autoEnableAdded) {
    for (const id of addedIds) {
      if (validIds.has(id) && MEMBERS[id]?.available && !meeting.activeMembers.includes(id)) {
        meeting.activeMembers.push(id);
      }
    }
  }
  if (meeting.summarySpeaker && !validIds.has(meeting.summarySpeaker)) {
    meeting.summarySpeaker = null;
  }
}

function getPublicState() {
  return {
    claimVerificationAvailable: true,
    settingNoticesAvailable: true,
    meeting: {
      id: meeting.id,
      persisted: meeting.persisted,
      createdAt: meeting.createdAt,
      topic: meeting.topic,
      memberOrder: meeting.memberOrder,
      activeMembers: meeting.activeMembers,
      memberSettings: meeting.memberSettings,
      summarySpeaker: meeting.summarySpeaker || null,
      tasks: meeting.tasks,
      messages: meeting.messages.map(withDecisionRequest),
      decisionRequestsAvailable: true,
      decisionConfirmations: meeting.decisionConfirmations,
      blindReviewAvailable: Boolean(meeting.blindProposal && !meeting.blindProposal.reviewed),
      blindProposal: meeting.blindProposal,
      notices: meetingNotices(),
      sessions: meeting.sessions,
      savedPath: meeting.savedPath,
      ended: meeting.ended ?? null,
      recovery: meeting.recovery ?? null,
    },
    // 可执行文件与凭据文件的位置只给服务端用，不下发浏览器
    members: Object.fromEntries(Object.entries(MEMBERS).map(([id, { bin, nodeBin, credentialsFile, ...pub }]) =>
      [id, pub])),
    // 2026-12-17 v3.3：下发脱敏 API 渠道目录（仅环境变量名与存在性布尔值，零明文密钥）
    catalog: sanitizeProviderCatalog(CONFIG),
    // 前端链接白名单用：把本机路径映射回 /api/file 等接口（md-renderer.configureRendererPaths）
    paths: { stickerDir: CONFIG.stickerDir, minutesDir: MINUTES_DIR, codeDir: __dirname },
    ...taskStatus(),
    autoRemaining,
    autoExitOnClose,
  };
}

function scheduleAutoExit(reason, delayMs) {
  if (!autoExitOnClose || shuttingDown) return;
  if (exitTimer) clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    if (sseClients.size > 0 || shuttingDown) return;
    if (taskStatus().busy || inboxTickets.size > 0) {
      scheduleAutoExit(reason, Math.max(delayMs, 15000));
      return;
    }
    gracefulShutdown(reason);
  }, delayMs);
}

function cancelAutoExit() {
  if (exitTimer) {
    clearTimeout(exitTimer);
    exitTimer = null;
  }
}

function gracefulShutdown(reason = 'manual') {
  if (shuttingDown) return;
  shuttingDown = true;
  cancelAutoExit();
  autoRemaining = 0;
  abortAllActive();
  if (meeting.messages.length > 0 && meeting.dirty) {
    try {
      const saved = saveMinutes();
      console.log(`[roundtable] 散会前已自动保存未导出纪要: ${saved}`);
    } catch (e) {
      console.error('[roundtable] 自动保存纪要失败:', e.message);
    }
  }
  console.log(`[roundtable] 正在散会退出（原因: ${reason}）`);
  for (const res of sseClients) {
    try { res.end(); } catch { /* noop */ }
  }
  sseClients.clear();
  try { server.close(); } catch { /* noop */ }
  setTimeout(() => process.exit(0), 150);
}

function pickNextByOrder(active) {
  for (let i = meeting.messages.length - 1; i >= 0; i--) {
    const sp = meeting.messages[i]?.speaker;
    const idx = active.indexOf(sp);
    if (idx >= 0) {
      return active[(idx + 1) % active.length];
    }
  }
  return active[0];
}

function pickNextSpeaker(roster = meeting.activeMembers) {
  const active = roster.filter(member => MEMBERS[member]?.available);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0];

  const lastMsg = meeting.messages[meeting.messages.length - 1];
  const pendingUser = meeting.pendingUserMsg;
  if (pendingUser) {
    // The turn consumes this message after it snapshots the conversation.
    if (pendingUser.text) {
      for (const m of active) {
        if (pendingUser.text.includes(`@${m}`) || pendingUser.text.includes(`＠${m}`)) {
          return m;
        }
      }
    }
    return pickNextByOrder(active);
  }

  if (lastMsg && lastMsg.text) {
    for (const m of active) {
      if (m === lastMsg.speaker) continue;
      if (lastMsg.text.includes(`@${m}`) || lastMsg.text.includes(`＠${m}`)) {
        return m;
      }
    }
  }

  return pickNextByOrder(active);
}

let stoppedGeneration = 0;

async function executeOneTurn(requestedSpeaker = null, { preservePendingDecision = false, extraPromptSuffix = '' } = {}) {
  const generation = stoppedGeneration;
  let next = { speaker: requestedSpeaker, priorDraft: '', seenThrough: 0, preservePendingDecision, extraPromptSuffix };
  while (next) {
    const result = await executeTurnAttempt(next);
    if (!result?.followUp) return result;
    if (generation !== stoppedGeneration) return null;
    next = { ...result.followUp, preservePendingDecision, extraPromptSuffix };
    if (!chatActiveMembers().includes(next.speaker)) {
      const speaker = pickNextSpeaker(chatActiveMembers());
      if (!speaker) throw new Error('当前没有空闲的参会成员');
      next = { speaker, priorDraft: '', seenThrough: 0, extraPromptSuffix };
    }
  }
}

function discussionTurnKind(messages, pendingUser = null) {
  const last = pendingUser ?? messages.findLast(message => message.speaker !== '系统');
  return last?.speaker === '用户' && last.text?.startsWith('【工程】') ? 'engineering' : 'discussion';
}

async function executeTurnAttempt({ speaker: requestedSpeaker, priorDraft, seenThrough, preservePendingDecision = false, extraPromptSuffix = '' }) {
  const speaker = requestedSpeaker || pickNextSpeaker();
  if (!speaker || !MEMBERS[speaker]?.available) {
    throw new Error('没有可用的参会成员');
  }

  busy = true;
  currentMode = 'sequential';
  currentSpeaker = speaker;
  activeSpeakers = [speaker];
  let turn;
  let snapshotLen = 0;
  try {
    persistMeeting();
    turn = beginRoundtableTurn({ meeting, member: speaker, root: MEETING_DATA_ROOT, publish: (event) => broadcast('turn-event', event) });
    currentChatTurn = turn;
    activeAborts.add(turn);
    broadcastStatus({ startedAt: Date.now() });
    const existingSession = meeting.sessions[speaker] || null;
    const lastSeen = Math.max(meeting.lastSeenIndex[speaker] ?? 0, seenThrough);
    const cfg = meeting.memberSettings[speaker] || {};
    const snapshotMessages = meeting.messages.slice();
    if (!preservePendingDecision && pendingDecisionReply?.meetingId === meeting.id &&
        snapshotMessages.some(message => message.id === pendingDecisionReply.messageId)) pendingDecisionReply = null;
    snapshotLen = snapshotMessages.length;
    const materials = await listMaterials({ meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'), meetingId: meeting.id });
    let prompt = buildMeetingPrompt({
      member: speaker,
      topic: meeting.topic,
      automaticTopic: meeting.automaticTopic,
      memberOrder: meeting.memberOrder,
      activeMembers: meeting.activeMembers,
      messages: snapshotMessages,
      materials,
      isResume: Boolean(existingSession),
      lastSeenIndex: lastSeen,
      mode: 'sequential',
      excludeMessageIds: meeting.seenOwnIds[speaker] || null,
      stepInfo: autoTotal > 0 && autoRemaining > 0 ? { index: autoTotal - autoRemaining + 1, total: autoTotal, untilDone: autoUntilDone, members: meeting.activeMembers.length } : null,
    });

    if (priorDraft) {
      prompt += '\n\n上次被插话打断时已输出的草稿片段（仅供参考）：' + JSON.stringify(priorDraft);
    }
    if (extraPromptSuffix) {
      prompt += '\n\n' + extraPromptSuffix;
    }
    const turnKind = discussionTurnKind(snapshotMessages, meeting.pendingUserMsg);
    if (meeting.pendingUserMsg && snapshotMessages.includes(meeting.pendingUserMsg)) {
      meeting.pendingUserMsg = null;
    }

    // 恢复后优先回答最新消息
    // 条件：该席位自己有未结算回合 + 最新一条是用户消息 + 该消息是在恢复基线（resumedAtCount）之后新增的
    // 注意：不能用「晚于回合开始时间」判断——停机前的插话也满足那个条件，会被误当新消息（agentB 2026-12-01 指出）
    {
      const lastMsg = snapshotMessages[snapshotMessages.length - 1];
      const pendingTurns = meeting.recovery?.pendingTurns;
      const mine = Array.isArray(pendingTurns) ? pendingTurns.filter(t => t.member === speaker) : [];
      // 恢复时刻的消息条数基线：停机前插话虽然时间晚于回合开始，但不在基线之后新增，故不算新消息
      const baseline = meeting.resumedAtCount;
      const arrivedAfterResume = Number.isInteger(baseline) && snapshotMessages.length > baseline;
      if (mine.length > 0 && lastMsg?.speaker === '用户' && arrivedAfterResume) {
        prompt += '\n\n【恢复后优先】上一轮有未完成的任务。请优先回答用户最新这条消息；只有用户明确提出接着做旧任务（例如「接着列」「继续刚才那份」）时，才续做旧任务。';
      }
    }

    const result = await runMemberTurn({
      member: speaker,
      prompt,
      sessionId: existingSession,
      turnKind,
      model: cfg.model,
      effort: cfg.effort,
      fast: cfg.fast === true,
      signal: turn.signal,
      turnId: turn.turnId,
      onEvent: turn.capture,
    });

    if (result.sessionId) {
      meeting.sessions[speaker] = result.sessionId;
    }

    const trimmed = (result.text || '').trim();
    const isPass = /^`?\[PASS\]`?$/i.test(trimmed) || /^\[PASS\]/i.test(trimmed);

    meeting.turnSeq += 1;
    meeting.lastSpokeTurn[speaker] = meeting.turnSeq;

    const msg = {
      id: `m-${Date.now()}-${meeting.turnSeq}`,
      speaker,
      text: isPass ? '（暂不补充，把麦交给下一位）' : trimmed,
      isPass,
      mode: 'sequential',
      turnId: turn.turnId,
      ts: new Date().toISOString(),
      elapsedMs: result.elapsedMs,
      resumed: result.resumed,
      sessionId: result.sessionId || null,
      model: result.model,
      modelSelected: result.modelSelected ?? result.model,
      modelReported: result.modelReported ?? null,
      effort: result.effort,
      usage: result.usage || null,
      context: result.context || null,
    };
    if (!turn.settle('final', { message: msg, lastSeenIndex: meeting.messages.length === snapshotLen ? snapshotLen + 1 : snapshotLen })) return null;
    meeting.messages.push(msg);
    if (!meeting.seenOwnIds[speaker]) meeting.seenOwnIds[speaker] = new Set();
    meeting.seenOwnIds[speaker].add(msg.id);
    // 若思考期间有用户插话写入，保留 snapshotLen 防止本位成员下一轮漏读插话；自己这条靠 seenOwnIds 过滤不重读
    meeting.lastSeenIndex[speaker] = meeting.messages.length === snapshotLen + 1
      ? meeting.messages.length
      : snapshotLen;
    meeting.dirty = true;

    broadcast('message', msg);
    if (turn.queuedInterjection) return { followUp: { speaker, priorDraft: '', seenThrough: snapshotLen } };
    return msg;
  } catch (error) {
    if (turn?.signal.reason === 'user_interjection') {
      if (error.code === 'INTERRUPT_EXIT_UNCONFIRMED') throw error;
      return {
        followUp: {
          speaker,
          priorDraft: turn.interruptedDraft,
          seenThrough: meeting.sessions[speaker] ? snapshotLen : 0,
        },
      };
    }
    if (turn?.signal.aborted) return null;
    turn?.settle('error');
    throw error;
  } finally {
    currentChatTurn = null;
    activeAborts.delete(turn);
    busy = false;
    currentMode = null;
    currentSpeaker = null;
    activeSpeakers = [];
    broadcastStatus();
    queueMicrotask(pumpTaskInbox);
  }
}

// 上下文工作区：首次派发时冻结卡上选中的文件（agentA 2026-11-30）
// 顺序：先落快照内容，再把引用写进任务卡（meeting_config 事件）；中途挂掉只会留孤儿快照，不会有「有引用没内容」。
async function freezeTaskContext(task) {
  if (!task.contextFiles?.length || task.context || task.status === 'review') return task;
  const freezingMeeting = meeting;
  const root = MEMBERS[task.assignment.executor]?.workspace;
  if (!root) throw new Error('缺少执行人工作区，无法读取上下文文件');
  const realRoot = fs.realpathSync(root);
  const files = task.contextFiles.map(relativePath => {
    const abs = path.join(realRoot, ...relativePath.split('/'));
    let real;
    try { real = fs.realpathSync(abs); } catch { throw new Error('上下文文件不存在：' + relativePath); }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error('上下文文件经联接越出工作区：' + relativePath);
    if (!fs.lstatSync(real).isFile()) throw new Error('上下文只接受普通文件：' + relativePath);
    return { relativePath, bytes: fs.readFileSync(real) };
  });
  const ref = await saveContextSnapshot(contextSnapshotDir(path.join(MEETING_DATA_ROOT, '.meetings'), freezingMeeting.id), files);
  if (meeting !== freezingMeeting || !meeting.tasks.includes(task)) throw new Error('任务或会议已变化，请刷新');
  const next = { ...task, context: { ...ref, frozenAt: new Date().toISOString() } };
  const tasks = meeting.tasks.map(item => item === task ? next : item);
  appendEvent(meeting.id, { type: 'meeting_config', payload: { ...meetingMetadata(meeting), tasks } }, MEETING_DATA_ROOT);
  meeting.tasks = tasks;
  meeting.dirty = true;
  broadcast('config', getPublicState());
  return next;
}

function taskHardCheckResults(meetingId, card) {
  if (!card?.hardChecks?.length) return [];
  const staged = card.staging;
  if (!staged?.manifestHash || !/^[a-f0-9-]{36}$/.test(staged.id)) return evaluateHardChecks(card);
  const dir = path.join(MEETING_DATA_ROOT, '.meetings', meetingId, 'staging', staged.id);
  try {
    if (stagingManifestHash(dir) === staged.manifestHash) return evaluateHardChecks(card, diffStaging(dir));
  } catch {
    // 无法读取同一批暂存产物时，门禁保持待核验。
  }
  return evaluateHardChecks(card);
}

function stagingManifestHash(dir) {
  return createHash('sha256').update(fs.readFileSync(path.join(dir, 'manifest.json'))).digest('hex');
}

async function executeTaskDelivery(delivery, taskRecord, turnId, release) {
  const { recipient: member, taskId, role, revision, dispatchId } = delivery;
  const task = { taskId, role, revision, dispatchId, inboxId: turnId };
  const generation = stoppedGeneration;
  const { model, effort, fast } = meeting.memberSettings[member] || {};
  const meetingId = meeting.id;
  let nextReview;
  let staging;
  let turn;
  activeTaskMembers.add(member);
  try {
    broadcastStatus();
    if (role === 'executor' && delivery.writablePaths.length) {
      const baselineDir = path.join(MEETING_DATA_ROOT, '.meetings', meeting.id, 'baselines');
      try {
        if (!delivery.workspaceRoot) throw new Error('缺少执行人工作区');
        await execFileAsync(process.execPath, [
          BASELINE_TOOL, 'snap',
          '--card', taskId, '--turn', turnId, '--workspace-root', delivery.workspaceRoot,
          '--out', baselineDir, '--paths', delivery.writablePaths.join(','),
        ], { windowsHide: true, timeout: 30000 });
      } catch (error) {
        appendEvent(meeting.id, {
          type: 'note', member, turnId,
          payload: { kind: 'task_baseline_failed', task, exitCode: error.code ?? null },
        }, MEETING_DATA_ROOT);
        throw new Error('采集启动前文件基线失败，未启动执行人。' + (error.stderr?.trim() || error.message));
      }
      task.baseline = path.posix.join('baselines', `${taskId}__${turnId}.json`);
    }
    if (generation !== stoppedGeneration) return;
    if (!meeting.tasks.includes(taskRecord)) throw new Error('任务已修改，请重新派发');
    const stagingRoot = path.join(MEETING_DATA_ROOT, '.meetings', meetingId, 'staging');
    if (role === 'executor' && taskRecord.stageWrites && delivery.writablePaths.length) {
      staging = prepareStaging({ cardId: turnId, root: delivery.workspaceRoot,
        writablePaths: delivery.writablePaths, stagingRoot });
      staging.manifestHash = stagingManifestHash(staging.dir);
    }
    turn = beginRoundtableTurn({ meeting, member, root: MEETING_DATA_ROOT, task, turnId, publish: event => broadcast('turn-event', event) });
    activeAborts.add(turn);
    appendEvent(meetingId, { type: 'inbox_ack', payload: { msgId: turnId, turnId } }, MEETING_DATA_ROOT);
    broadcastStatus({ startedAt: Date.now() });
    const instruction = role === 'executor'
      ? '执行指定任务。仅可修改 workspaceRoot 下 writablePaths 列出的文件。列表为空时只读。完成后请仅回复 JSON 对象 {"status":"submitted","evidence":{"changes":"变动摘要","verification":"实际检查与输出，未运行请说明","entry":"可打开的 URL 或 Markdown 文件链接","risks":"风险或未验证项"}}。需要用户操作且尚未修改暂存文件时，回复 {"status":"awaiting_user","userAction":{"instruction":"用户要做什么与完成标准"}}，如需核对公开 GitHub main，可在 userAction 加 "verification":{"kind":"github_main","owner":"账号","repo":"仓库","commit":"完整提交号"}。其他未完成情况回复 {"status":"incomplete","evidence":"当前进度和阻塞"}。不要使用 Markdown 围栏。'
      : '只读检查证据，按验收条件给出通过或退回判断。完成后请仅回复 JSON 对象 {"decision":"accept","reason":"核对通过的依据"} 或 {"decision":"return","reason":"退回原因与需补充项"}。不要使用 Markdown 围栏。';
    const modelDelivery = staging ? { ...delivery, workspaceRoot: staging.filesDir } : delivery;
    if (role === 'reviewer' && taskRecord.staging) {
      modelDelivery.staging = { filesDir: path.join(stagingRoot, taskRecord.staging.id, 'files'),
        changes: taskRecord.staging.changes };
    }
    const prompt = ['你收到了一张圆桌任务卡。' + instruction, JSON.stringify(modelDelivery, null, 2)].join('\n\n');
    const result = await runMemberTurn({
      member, prompt, sessionId: null, model, effort, fast: fast === true, workingDirectory: staging?.filesDir,
      signal: turn.signal, turnId: turn.turnId, onEvent: turn.capture, turnKind: 'task',
    });
    const currentTask = meeting.tasks.find(card => card.id === taskId);
    let submission = role === 'executor' ? taskSubmissionFromResult(currentTask, delivery, result.text) : null;
    if (submission && staging && !turn.signal.aborted) {
      if (stagingManifestHash(staging.dir) !== staging.manifestHash) throw new Error('暂存清单已改变');
      const inspected = diffStaging(staging.dir);
      const changes = inspected.filter(change => change.kind !== 'unchanged');
      if (submission.action === 'submit') {
        submission.staging = { id: turnId, manifestHash: staging.manifestHash, changes };
        if (currentTask.hardChecks?.length) submission.hardCheckResults = evaluateHardChecks(currentTask, inspected);
      } else if (changes.length) {
        throw new Error('暂存区有未提交改动，无法进入等待用户状态');
      }
    }
    const reviewDecision = role === 'reviewer' ? taskReviewFromResult(currentTask, delivery, result.text) : null;
    if (reviewDecision?.action === 'accept' && currentTask.hardChecks?.length) {
      reviewDecision.hardCheckResults = taskHardCheckResults(meetingId, currentTask);
      try {
        assertHardChecksPassed(currentTask, reviewDecision.hardCheckResults);
      } catch (error) {
        reviewDecision.action = 'return';
        reviewDecision.reason = error.message;
      }
    }
    const taskTransition = submission || reviewDecision;
    const nextTask = taskTransition ? applyTaskEvent(currentTask, taskTransition, meeting.activeMembers) : null;
    const extraPayload = {
      ...(submission ? { submission } : {}),
      ...(reviewDecision ? { reviewDecision } : {}),
      ...(!taskTransition ? { structuredParseFailed: true } : {}),
    };
    if (turn.settle('final', { task, text: result.text, usage: result.usage ?? null, ...extraPayload }) && nextTask) {
      meeting.tasks = meeting.tasks.map(card => card === currentTask ? nextTask : card);
      meeting.dirty = true;
      if (submission?.action === 'submit' && nextTask.autoReview) nextReview = nextTask;
      broadcast('config', getPublicState());
    }
  } catch (error) {
    if (!turn?.signal.aborted) {
      turn?.settle('error', { task, message: error.message, startFailed: error.processStartFailed === true });
      throw error;
    }
  } finally {
    activeAborts.delete(turn);
    activeTaskMembers.delete(member);
    release();
    if (!turn) appendEvent(meetingId, { type: 'inbox_fail', payload: { msgId: turnId, reason: '回合未启动' } }, MEETING_DATA_ROOT);
    broadcastStatus();
    if (generation === stoppedGeneration) queueMicrotask(pumpTaskInbox);
  }
  if (nextReview) {
    try {
      await dispatchAutomaticReview(meetingId, nextReview, generation);
    } catch (error) {
      broadcast('error', { speaker: nextReview.assignment.reviewer, message: error.message });
    }
  }
}

async function dispatchTask({ meetingId, taskId, retry }) {
  let task = meeting.tasks.find(item => item.id === taskId);
  if (meetingId !== meeting.id || !task || (meeting.recovery && !meeting.recovery.chainOk)) {
    return { status: 409, body: { error: '当前不能派发这张任务卡' } };
  }
  let delivery;
  try {
    task = await freezeTaskContext(task);
    delivery = await prepareTaskDelivery(task, {
      meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'), meetingId,
      workspaceRoot: MEMBERS[task.assignment.executor]?.workspace ?? null,
    });
  } catch (error) {
    return { status: 409, body: { error: error.message } };
  }
  if (meeting.id !== meetingId || !meeting.tasks.includes(task) || !delivery ||
      !meeting.activeMembers.includes(delivery.recipient) || !MEMBERS[delivery.recipient]?.available) {
    return { status: 409, body: { error: '任务、成员或会议状态已变化，请刷新' } };
  }
  const { state: dispatchState, writeActivityObserved, turnId } = taskDeliveryStatus(readEvents(meetingId, MEETING_DATA_ROOT), delivery);
  if (dispatchState !== 'undispatched' && !(dispatchState === 'start_failed' && retry === true)) {
    const reasons = {
      completed: '本次派发已完成',
      unconfirmed: writeActivityObserved
        ? '请先核对任务文件和执行结果。日志记录了写入或编辑工具调用。'
        : '请先核对任务文件和执行结果。终端命令等操作可能已经改动文件。',
      start_failed: '确认进程未启动，可手动重试一次',
      retry_exhausted: '启动重试已用完',
    };
    return { status: 409, body: { error: reasons[dispatchState], dispatchState, writeActivityObserved, turnId } };
  }

  if (isTaskQueued(task)) return { status: 409, body: { error: '任务已经排队' } };
  try {
    const claim = reservations.reserve(delivery);
    if (claim.conflict === 'file' || claim.conflict === 'card') {
      return { status: 409, body: { error: '声明的写入文件或任务卡已经被占用' } };
    }
    claim.release?.();
  } catch (error) {
    return { status: 409, body: { error: error.message } };
  }
  const nextTurnId = randomUUID();
  enqueueTask(delivery, task, nextTurnId);
  return { status: 202, body: { ok: true, recipient: delivery.recipient, role: delivery.role, turnId: nextTurnId } };
}

async function dispatchAutomaticReview(meetingId, card, generation) {
  const ready = () => meeting.id === meetingId && generation === stoppedGeneration &&
    meeting.tasks.includes(card) && (!meeting.recovery || meeting.recovery.chainOk) &&
    meeting.activeMembers.includes(card.assignment.reviewer) && MEMBERS[card.assignment.reviewer]?.available;
  if (!ready()) return;
  const delivery = await prepareTaskDelivery(card, {
    meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'), meetingId,
  });
  if (!ready() || delivery?.role !== 'reviewer') return;
  const { state } = taskDeliveryStatus(readEvents(meetingId, MEETING_DATA_ROOT), delivery);
  if (state === 'undispatched') enqueueTask(delivery, card, randomUUID());
}

function parseBlindReview(text, candidates) {
  const result = extractStructuredJson(text, 18000);
  if (!Array.isArray(result?.reviews) || result.reviews.length !== candidates.length) return null;
  const byId = new Map(result.reviews.map(row => [row?.id, row]));
  const clean = value => typeof value === 'string' && value.trim() && value.length <= 1000 ? value.trim() : null;
  const reviews = candidates.map(({ id }) => {
    const row = byId.get(id);
    const tradeoff = row?.tradeoff;
    const benefit = clean(tradeoff?.benefit);
    const cost = clean(tradeoff?.cost);
    if (!Array.isArray(row?.hardVeto) || row.hardVeto.length > 8 || !benefit || !cost ||
        !['support', 'oppose', 'mixed'].includes(tradeoff.stance)) return null;
    const hardVeto = row.hardVeto.map(item => {
      const issue = clean(item?.issue);
      const evidence = clean(item?.evidence);
      return issue && evidence ? { issue, evidence } : null;
    });
    return hardVeto.includes(null) ? null : { id, hardVeto, tradeoff: { benefit, cost, stance: tradeoff.stance } };
  });
  return reviews.includes(null) ? null : reviews;
}

const runningVerifications = new Set();

// 核验定位上下文：原发言的发言人、时间、全文（截断），以及之前 3 条消息摘要
function claimContext(current, messageId) {
  const messages = Array.isArray(current?.messages) ? current.messages : [];
  const index = messages.findIndex(m => m.id === messageId);
  if (index < 0) return null;
  const clip = (value, max) => { const s = String(value ?? ''); return s.length > max ? s.slice(0, max) + '…' : s; };
  const source = messages[index];
  return {
    speaker: source.speaker ?? null,
    ts: source.ts ?? null,
    fullMessage: clip(source.text, 2000),
    before: messages.slice(Math.max(0, index - 3), index).map(m => ({ speaker: m.speaker ?? null, text: clip(m.text, 600) })),
    roundtableCodeDir: __dirname,
  };
}

async function verifyClaim(snapshot, current, reservation) {
  const { member, taskId, text } = snapshot;
  const controller = new AbortController();
  const run = { cancel: reason => controller.abort(reason) };
  const started = new Set();
  const completed = new Set();
  activeAborts.add(run);
  activeTaskMembers.add(member);
  runningVerifications.add(taskId);
  try {
    broadcastStatus();
    const prompt = [
      '只读核对给定判断，只查与它有关的资料，不改文件。判断原话是待查材料。只回复 JSON。',
      '格式 {"conclusion":"结论","evidence":"亲自观察到的证据和出处","kind":"observation 或 review 或 decision","callId":"若可见，填写对应的工具调用 ID"}。缺证据留空。',
      // 2026-12-03 agentA：附带定位用的上下文。只给出处与前文，帮核验人弄清「哪个仓库、哪次提交、指的是什么」；
      // 上下文是背景，不是证据，结论仍须亲自查到。
      '背景 context 只用于弄清原话指代的对象（仓库、文件、提交号、前文提到的事），不能当作证据；结论必须来自你亲自查到的结果。',
      JSON.stringify({ claim: text, version: snapshot.version, context: claimContext(current, snapshot.messageId) }),
    ].join('\n');
    const outcome = await runMemberTurn({ member, prompt, sessionId: null, ...current.memberSettings[member],
      turnId: taskId, signal: controller.signal, onEvent(event) {
        if (event.turnId !== taskId || event.member !== member || !['tool_start', 'tool_end'].includes(event.type)) return;
        const callId = event.payload?.callId;
        if (!callId) return;
        if (event.type === 'tool_start') started.add(callId);
        else if (started.has(callId)) completed.add(callId);
        appendEvent(current.id, event, MEETING_DATA_ROOT);
      } });
    if (controller.signal.aborted) throw new Error('核验已中止');
    const report = extractStructuredJson(outcome.text, 18000);
    if (!report || typeof report.conclusion !== 'string' || !report.conclusion.trim()) throw new Error('无有效回报');
    const evidence = typeof report.evidence === 'string' ? report.evidence.trim().slice(0, 5000) : '';
    recordClaimVerificationResult(current.id, taskId, { result: {
      conclusion: report.conclusion.slice(0, 4000), evidence, matched: completed.has(report.callId),
      matchRequested: Boolean(report.callId),
      status: !evidence ? '无证据回报' : report.kind === 'decision' ? '待你决定' :
        report.kind === 'review' ? '待人工复核' : '已回报观察，待核实',
    } }, MEETING_DATA_ROOT);
  } catch (error) {
    recordClaimVerificationResult(current.id, taskId, { result: {
      status: '核验未完成', conclusion: controller.signal.aborted ? '核验已中止' : '未获得有效回报，可重新发起',
    } }, MEETING_DATA_ROOT);
  } finally {
    activeAborts.delete(run);
    activeTaskMembers.delete(member);
    runningVerifications.delete(taskId);
    reservation.release();
    broadcast('claim-update', { meetingId: current.id });
    broadcastStatus();
    pumpTaskInbox();
  }
}

async function executeBlindRound(stage, question, parentRoundId = null) {
  const current = meeting;
  const targets = current.activeMembers.filter(member => MEMBERS[member]?.available);
  if (targets.length < 2) throw new Error('盲轮至少需要两位可用成员');
  const proposal = current.blindProposal;
  if (stage === 'review' && !proposal) throw new Error('本场还没有已经亮牌的提案');
  persistMeeting();
  busy = true;
  currentMode = 'blind';
  activeSpeakers = [...targets];
  currentSpeaker = '盲轮作答中';
  const controller = new AbortController();
  const run = { cancel: reason => controller.abort(reason) };
  activeAborts.add(run);
  broadcastStatus({ startedAt: Date.now() });
  const prompt = stage === 'proposal' ? [
    '独立提案。仅依据下面的议题作答。不查阅会议历史、其他成员会话或草稿。',
    '写出明确立场、关键假设、一个可能推翻本方案的证据，以及最大代价。允许从不同前提出发。不要写成员名或模型名。',
    JSON.stringify({ question }),
  ].join('\n\n') : [
    '独立盲评。只看给定议题与匿名提案。不查阅其他评审、会议历史或提案作者。',
    '每个候选编号恰好评一次。逐案区分待核验硬伤与软取舍。禁止给总分、推荐排名或折中合并。',
    '只输出 JSON：{"reviews":[{"id":"P1","hardVeto":[{"issue":"可核验的硬伤","evidence":"证据或可独立复现的方法"}],"tradeoff":{"benefit":"最关键收益","cost":"最关键代价","stance":"support、oppose 或 mixed 三选一"}}]}。每个提案 hardVeto 最多 8 条（优先留最致命项），无硬伤则填空数组。',
    JSON.stringify({ question: proposal.question, candidates: proposal.candidates }),
  ].join('\n\n');
  let submitted = 0;
  try {
    const outcomes = await Promise.allSettled(targets.map(async member => {
      const settings = current.memberSettings[member] || {};
      const result = await runMemberTurn({ member, prompt, sessionId: null,
        model: settings.model, effort: settings.effort, fast: settings.fast === true, signal: controller.signal });
      const text = result.text?.trim();
      if (!text || text.length > 18000) throw new Error('答卷无效');
      const review = stage === 'review' ? parseBlindReview(text, proposal.candidates) : null;
      if (stage === 'review' && !review) throw new Error('盲评格式无效');
      if (!controller.signal.aborted) {
        submitted += 1;
        broadcastStatus({ text: '盲轮已交卷 ' + submitted + '/' + targets.length + '，待统一亮牌' });
      }
      return { member, result, text, review };
    }));
    if (controller.signal.aborted || meeting !== current) return;
    if (outcomes.some(item => item.status !== 'fulfilled')) {
      const reasons = outcomes
        .map((item, idx) => item.status === 'rejected' ? `${targets[idx]}（${item.reason?.message || '未知错误'}）` : null)
        .filter(Boolean);
      broadcast('notice', { text: '盲轮未收齐有效答卷，本轮内容未公开。失败项：' + reasons.join('；') });
      return;
    }
    const answers = outcomes.map(item => item.value);
    if (stage === 'proposal') {
      for (let i = answers.length - 1; i > 0; i -= 1) {
        const j = randomInt(i + 1);
        [answers[i], answers[j]] = [answers[j], answers[i]];
      }
    }
    const blindProposal = stage === 'proposal' ? {
      id: randomUUID(), parentRoundId, question, reviewed: false, decision: null,
      candidates: answers.map(({ text }, i) => ({ id: 'P' + (i + 1), text })),
    } : null;
    const stageLabel = stage === 'proposal' ? '盲答' : '盲评';
    const stanceLabel = { support: '支持', oppose: '反对', mixed: '有保留' };
    const reviews = stage === 'review' ? answers.map(({ member, review }) => ({ member, rows: review })) : null;
    const messages = answers.map(({ member, result, text, review }, i) => ({
      id: randomUUID(), speaker: member,
      text: review ? review.map(({ id, hardVeto, tradeoff }) =>
        [id + ' · ' + stanceLabel[tradeoff.stance], '收益：' + tradeoff.benefit, '代价：' + tradeoff.cost,
          ...hardVeto.map(item => '待核验硬伤：' + item.issue + '（证据或核验方法：' + item.evidence + '）')].join('\n')).join('\n\n') : text,
      mode: 'blind', ts: new Date().toISOString(),
      sourceType: stage === 'proposal' ? stageLabel + ' P' + (i + 1) : stageLabel,
      model: result.model ?? null, modelReported: result.modelReported ?? null, usage: result.usage ?? null,
    }));
    appendEvent(current.id, { type: 'blind_reveal', payload: { stage,
      roundId: blindProposal?.id ?? proposal?.id ?? null, question: stage === 'proposal' ? question : proposal.question,
      blindProposal, reviews, messages } }, MEETING_DATA_ROOT);
    current.blindProposal = blindProposal ?? { ...proposal, reviewed: true, reviews };
    current.messages.push(...messages);
    current.turnSeq += messages.length;
    current.dirty = true;
    broadcast('blind-reveal', { messages, blindProposal: current.blindProposal,
      blindReviewAvailable: !current.blindProposal.reviewed });
  } finally {
    activeAborts.delete(run);
    busy = false;
    currentMode = null;
    currentSpeaker = null;
    activeSpeakers = [];
    broadcastStatus();
    queueMicrotask(pumpTaskInbox);
  }
}

async function executeParallelRound(requestedMembers = null) {
  const targets = (Array.isArray(requestedMembers) && requestedMembers.length > 0
    ? requestedMembers
    : chatActiveMembers()
  ).filter(member => MEMBERS[member]?.available && !activeTaskMembers.has(member));

  if (targets.length === 0) {
    throw new Error('没有空闲的参会成员');
  }

  busy = true;
  currentMode = 'parallel';
  activeSpeakers = [...targets];
  currentSpeaker = targets.join('、');
  const snapshotMessages = meeting.messages.slice();
  const snapshotLen = snapshotMessages.length;
  const turnKind = discussionTurnKind(snapshotMessages, meeting.pendingUserMsg);
  meeting.pendingUserMsg = null;
  const snapshotMaterials = await listMaterials({ meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'), meetingId: meeting.id });
  const startedAt = Date.now();
  broadcastStatus({ startedAt });
  broadcast('notice', { text: `已发起并发齐答（${targets.join('、')} 同步独立作答，互不偷看本轮回答）` });

  const tasks = targets.map(async (speaker) => {
    let turn;
    try {
      persistMeeting();
      turn = beginRoundtableTurn({ meeting, member: speaker, root: MEETING_DATA_ROOT, publish: (event) => broadcast('turn-event', event) });
      activeAborts.add(turn);
      const existingSession = meeting.sessions[speaker] || null;
      const lastSeen = meeting.lastSeenIndex[speaker] ?? 0;
      const cfg = meeting.memberSettings[speaker] || {};
      const prompt = buildMeetingPrompt({
        member: speaker,
        topic: meeting.topic,
        automaticTopic: meeting.automaticTopic,
        activeMembers: meeting.activeMembers,
        messages: snapshotMessages,
        materials: snapshotMaterials,
        isResume: Boolean(existingSession),
        lastSeenIndex: lastSeen,
        mode: 'parallel',
        excludeMessageIds: meeting.seenOwnIds[speaker] || null,
      });

      const result = await runMemberTurn({
        member: speaker,
        prompt,
        sessionId: existingSession,
        turnKind,
        model: cfg.model,
        effort: cfg.effort,
        fast: cfg.fast === true,
        signal: turn.signal,
        turnId: turn.turnId,
        onEvent: turn.capture,
      });

      if (result.sessionId) {
        meeting.sessions[speaker] = result.sessionId;
      }

      const trimmed = (result.text || '').trim();
      const isPass = /^`?\[PASS\]`?$/i.test(trimmed) || /^\[PASS\]/i.test(trimmed);

      meeting.turnSeq += 1;
      meeting.lastSpokeTurn[speaker] = meeting.turnSeq;

      const msg = {
        id: `m-${Date.now()}-${meeting.turnSeq}-${speaker}`,
        speaker,
        text: isPass ? '（暂不补充）' : trimmed,
        isPass,
        mode: 'parallel',
        turnId: turn.turnId,
        ts: new Date().toISOString(),
        elapsedMs: result.elapsedMs,
        resumed: result.resumed,
        sessionId: result.sessionId || null,
        model: result.model,
        modelSelected: result.modelSelected ?? result.model,
        modelReported: result.modelReported ?? null,
        effort: result.effort,
        usage: result.usage || null,
        context: result.context || null,
      };
      if (!turn.settle('final', { message: msg, lastSeenIndex: snapshotLen })) return null;
      meeting.messages.push(msg);
      if (!meeting.seenOwnIds[speaker]) meeting.seenOwnIds[speaker] = new Set();
      meeting.seenOwnIds[speaker].add(msg.id);
      // 仅把并发开始前的快照标记为已读，这样下一轮每个人都还能看到同伴在本轮的并发回答（自己这条靠 seenOwnIds 过滤不重读）
      meeting.lastSeenIndex[speaker] = snapshotLen;
      meeting.dirty = true;

      broadcast('message', msg);
      return msg;
    } catch (err) {
      if (!turn?.signal.aborted) {
        turn?.settle('error');
        broadcast('error', { speaker, message: err.message });
      }
      return null;
    } finally {

      activeAborts.delete(turn);
      activeSpeakers = activeSpeakers.filter((s) => s !== speaker);
      currentSpeaker = activeSpeakers.length > 0 ? activeSpeakers.join('、') : null;
      broadcastStatus();
    }
  });

  try {
    await Promise.allSettled(tasks);
  } finally {
    busy = false;
    currentMode = null;
    currentSpeaker = null;
    activeSpeakers = [];
    broadcastStatus();
    queueMicrotask(pumpTaskInbox);
  }
}

const CONVERGENCE_SUMMARY_PROMPT = [
  '【本轮收敛阶段性总结】当前一轮讨论已收敛（全员连续 PASS），请由你代表大家向用户发一条自然大白话的阶段性总结（200～400 字，不要回复 [PASS]，不要堆代码行号）：',
  '1. 本轮定下了什么 / 已经改好了什么；',
  '2. 还剩什么待定或需要用户决定；',
  '3. 接下来由谁接手什么。',
].join('\n');

async function runAutoDiscussion(steps, untilDone = false) {
  autoUntilDone = Boolean(untilDone);
  autoRemaining = autoUntilDone ? 100 : Math.max(1, Math.min(100, Number(steps) || 8));
  autoTotal = autoRemaining;
  const pausedMembers = new Set();
  let used = 0;
  let hadSubstantiveTurn = false;
  let reason = 'steps';
  broadcastStatus();

  while (autoRemaining > 0) {
    const roster = chatActiveMembers();
    const speaker = pickNextSpeaker(roster);
    if (!speaker) break;
    try {
      const msg = await executeOneTurn(speaker);
      used += 1;
      if (autoRemaining === 0) { reason = 'stopped'; break; } // 用户中途暂停
      autoRemaining -= 1;
      const currentRoster = new Set(chatActiveMembers());
      for (const member of pausedMembers) {
        if (!currentRoster.has(member)) pausedMembers.delete(member);
      }
      if (msg.isPass) {
        pausedMembers.add(msg.speaker);
        if (currentRoster.size > 0 && [...currentRoster].every(member => pausedMembers.has(member))) {
          autoRemaining = 0;
          reason = 'allPass';
          broadcast('notice', { text: '当前参会成员均选择暂不补充，自由讨论自动暂停，等待你的指示。' });
          break;
        }
      } else {
        hadSubstantiveTurn = true;
        pausedMembers.clear();
      }
      broadcastStatus();
    } catch (err) {
      autoRemaining = 0;
      reason = 'error';
      broadcast('error', { speaker, message: err.message });
      broadcastStatus();
      break;
    }
  }
  if (reason === 'allPass' && hadSubstantiveTurn && meeting.summarySpeaker && chatActiveMembers().includes(meeting.summarySpeaker)) {
    try {
      broadcast('notice', { text: `本轮已收敛，正在由 ${meeting.summarySpeaker} 输出阶段性总结…` });
      await executeOneTurn(meeting.summarySpeaker, { extraPromptSuffix: CONVERGENCE_SUMMARY_PROMPT });
    } catch (err) {
      broadcast('error', { speaker: meeting.summarySpeaker, message: '阶段性总结失败：' + err.message });
    }
  }
  if (!chatActiveMembers().length && reason === 'steps' && autoRemaining > 0) reason = 'noSpeaker';
  autoRemaining = 0;
  autoUntilDone = false;
  broadcastStatus();
  // 讨论结束提示：前端据此弹系统通知 + 提示音 + 标题闪烁
  broadcast('ended', { reason, used, total: autoTotal });
  pumpTaskInbox();
}

function formatUsage(u) {
  if (!u || u.source === 'missing') return ' · 用量：未提供';
  const n = (v) => (typeof v === 'number' ? v : '—');
  const cost = typeof u.costUsd === 'number' ? `，$${u.costUsd.toFixed(4)}（估）` : '';
  return ` · 用量：入 ${n(u.inputTokens)}／出 ${n(u.outputTokens)}／缓存读 ${n(u.cacheReadTokens)}${cost}`;
}

function saveMinutes() {
  const now = new Date();
  persistMeeting();
  const weekDir = path.join(MINUTES_DIR, meeting.week);
  fs.mkdirSync(weekDir, { recursive: true });
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeTopic = meeting.topic.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 32) || '圆桌讨论';
  // 同一场会只落一份文件：先认内存里的已存路径，再认磁盘上带本场会议 ID 的纪要，最后才新建。
  const weekRoot = `${path.resolve(weekDir)}${path.sep}`;
  const idLine = `- 会议 ID：\`${meeting.id}\``;
  const findSaved = () => {
    if (typeof meeting.savedPath === 'string' && path.resolve(meeting.savedPath).startsWith(weekRoot)) return meeting.savedPath;
    try {
      for (const name of fs.readdirSync(weekDir)) {
        if (!name.endsWith('.md')) continue;
        const candidate = path.join(weekDir, name);
        if (fs.readFileSync(candidate, 'utf8').slice(0, 2048).includes(idLine)) return candidate;
      }
    } catch {
      return null;
    }
    return null;
  };
  const filePath = findSaved() || path.join(weekDir, `${stamp}-${safeTopic}.md`);

  const lines = [
    `# 圆桌会议纪要：${meeting.topic}`,
    '',
    `- 记录时间：${now.toISOString()}`,
    `- 会议 ID：\`${meeting.id}\``,
    `- 参会成员：用户、${meeting.activeMembers.join('、')}`,
    `- 发言条数：${meeting.messages.length}`,
    '- 模型配置与本场独立会话 ID：',
    ...meeting.activeMembers.map((m) => {
      const cfg = meeting.memberSettings[m] || {};
      const sid = meeting.sessions[m] || '未发言';
      return `  - ${m}：\`${cfg.model || '-'}\`（强度：\`${cfg.effort || '-'}\`）· session \`${sid}\``;
    }),
    '',
    '---',
    '',
  ];

  for (const m of meeting.messages) {
    const modeLabel = m.mode === 'parallel' ? ' · 并发' : '';
    const meta = m.speaker === '用户'
      ? m.ts
      : `${m.ts} · ${m.model || '-'}/${m.effort || '-'} · ${((m.elapsedMs || 0) / 1000).toFixed(1)}s · ${m.resumed ? '续聊' : '新会话'}${modeLabel}${formatUsage(m.usage)}`;
    lines.push(`### ${m.speaker}（${meta}）`, '', m.text, '');
  }

  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, lines.join('\r\n'), 'utf8');
  fs.renameSync(tmpPath, filePath);
  meeting.savedPath = filePath;
  meeting.dirty = false;
  return filePath;
}

function endMeeting(reason = 'user-ended') {
  if (meeting.ended) return meeting.ended;
  const savedPath = saveMinutes();
  const ended = {
    at: new Date().toISOString(),
    reason,
    topic: meeting.topic,
    messageCount: meeting.messages.length,
    savedPath,
    minutesText: fs.readFileSync(savedPath, 'utf8'),
  };
  meeting.ended = ended;
  appendEvent(meeting.id, { type: 'meeting_end', payload: { ended, reason: 'user-ended' } }, MEETING_DATA_ROOT);
  broadcast('meeting_ended', ended);
  broadcast('config', getPublicState());
  return ended;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function openBrowser(url) {
  spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, detached: true }).unref();
}

const server = http.createServer(async (req, res) => {
  // 2026-12-03 agentA：全局 Host 白名单，防 DNS rebinding。
  // 重绑定时 Host 与 Origin 同为攻击者域名，「origin === http://+host」那类比对会被绕过，必须先钉死 Host。
  const port = req.socket.localPort;
  if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden host');
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === 'GET' && ['/api/sticker', '/api/material', '/api/file'].includes(url.pathname)) {
      const asset = await getRoundtableAsset(url, {
        stickerRoot: CONFIG.stickerDir,
        meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'),
        minutesRoot: MINUTES_DIR,
        codeRoot: __dirname,
        activeMeetingId: meeting.id,
      });
      if (!asset) return sendJson(res, 404, { error: '文件不存在或不在白名单内' });
      res.writeHead(200, {
        'Content-Type': asset.mime,
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      });
      res.end(asset.bytes);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(PUBLIC_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
      return;
    }

    // 静态资源：固定路径白名单映射，不按 URL 拼路径（防穿越）
    const STATIC_FILES = {
      '/style.css': ['style.css', 'text/css; charset=utf-8'],
      '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
      '/md-renderer.js': ['md-renderer.js', 'text/javascript; charset=utf-8'],
      '/conflict-guard.js': ['conflict-guard.js', 'text/javascript; charset=utf-8'],
      '/icon.png': ['icon.png', 'image/png'],
      '/avatars/user.jpg': ['avatars/user.jpg', 'image/jpeg'],
      '/avatars/zhaowei.jpg': ['avatars/zhaowei.jpg', 'image/jpeg'],
      '/avatars/yan.jpg': ['avatars/yan.jpg', 'image/jpeg'],
      '/avatars/yan.png': ['avatars/yan.png', 'image/png'],
      '/avatars/yan-v3.png': ['avatars/yan-v3.png', 'image/png'],
      '/avatars/zhaowei-v3.png': ['avatars/zhaowei-v3.png', 'image/png'],
      '/avatars/xinglan.jpg': ['avatars/xinglan.jpg', 'image/jpeg'],
      '/avatars/shijian.jpg': ['avatars/shijian.jpg', 'image/jpeg'],
    };
    if (req.method === 'GET' && Object.hasOwn(STATIC_FILES, url.pathname)) {
      const [name, mime] = STATIC_FILES[url.pathname];
      const fp = path.join(__dirname, 'public', name);
      if (fs.existsSync(fp)) {
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.end(fs.readFileSync(fp));
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      const iconPath = fs.existsSync(ICON_V2) ? ICON_V2 : ICON_FALLBACK;
      if (fs.existsSync(iconPath)) {
        res.writeHead(200, { 'Content-Type': 'image/x-icon' });
        res.end(fs.readFileSync(iconPath));
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/graph') {
      const events = meeting.persisted ? readEvents(meeting.id, MEETING_DATA_ROOT) : [];
      const responsibilities = Object.fromEntries(Object.keys(MEMBERS).map(member => [
        member, meeting.tasks.flatMap(task => {
          const role = Object.keys(task.assignment).find(name => task.assignment[name] === member);
          return role ? [{ taskId: task.id, role }] : [];
        }),
      ]));
      const activeTurnIds = [...activeAborts].map(turn => turn.turnId).filter(Boolean);
      const nodes = projectRoundtableGraph({ members: MEMBERS, events, activeTurnIds, responsibilities })
        .map(({ threadId, ...node }) => node);
      return sendJson(res, 200, { meetingId: meeting.id, nodes, progress: projectProgress(events, nodes, Date.now(), meeting.tasks),
        summaries: projectSummaries(events, { now: Date.now(), activeTurnIds }), inbox: inboxView(events) });
    }

    if (req.method === 'POST' && url.pathname === '/api/lobby/open') {
      const roomHost = '127.0.0.1:' + req.socket.localPort;
      const localHost = 'localhost:' + req.socket.localPort;
      if (![roomHost, localHost].includes(req.headers.host) || req.headers.origin !== 'http://' + req.headers.host) {
        return sendJson(res, 403, { error: '请从本机圆桌页面打开厅堂' });
      }
      const lobbyOrigin = 'http://127.0.0.1:3846';
      try {
        const active = await fetch(lobbyOrigin + '/focus', { method: 'POST', headers: { origin: lobbyOrigin } });
        if (active.ok) return sendJson(res, 200, { opening: true });
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
      }
      const launcher = spawn(process.execPath, [path.join(__dirname, 'lobby.mjs')], {
        cwd: __dirname, detached: true, windowsHide: true, stdio: 'ignore',
      });
      await new Promise((resolve, reject) => {
        launcher.once('spawn', resolve);
        launcher.once('error', reject);
      });
      launcher.unref();
      return sendJson(res, 202, { opening: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/room-info') {
      return sendJson(res, 200, { topic: meeting.topic, busy: taskStatus().busy, minutesDir: MINUTES_DIR, entryHash });
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (reloadConfigIfChanged()) reconcileMeetingWithMembers();
      refreshCatalogIfDue();
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'GET' && url.pathname === '/api/catalog') {
      if (reloadConfigIfChanged()) reconcileMeetingWithMembers();
      refreshCatalogIfDue();
      return sendJson(res, 200, {
        catalog: sanitizeProviderCatalog(CONFIG),
        members: Object.fromEntries(Object.entries(MEMBERS).map(([id, { bin, nodeBin, credentialsFile, ...pub }]) => [id, pub])),
        runners: [...RUNNERS],
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/catalog/providers') {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
        return sendJson(res, 403, { error: '禁止跨站修改 API 目录' });
      }
      const body = await readJsonBody(req);
      const kind = body.kind === 'codexProviders' || body.kind === 'piProviders' ? body.kind : null;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!kind || !id) {
        return sendJson(res, 400, { error: '请提供有效的 kind（codexProviders / piProviders）和渠道 id' });
      }
      if ('apiKey' in body || 'api_key' in body || 'secret' in body || 'token' in body) {
        return sendJson(res, 400, { error: '禁止在目录里提交明文密钥，请填写 apiKeyEnv（系统环境变量名）' });
      }
      const rawModels = Array.isArray(body.models)
        ? body.models
        : (typeof body.models === 'string' ? body.models.split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean) : []);
      const entry = {
        displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : id,
        baseURL: typeof body.baseURL === 'string' ? body.baseURL.trim() : '',
        apiKeyEnv: typeof body.apiKeyEnv === 'string' && body.apiKeyEnv.trim() ? body.apiKeyEnv.trim() : undefined,
        isThirdPartyRelay: body.isThirdPartyRelay !== false,
        models: rawModels.map((m) => (typeof m === 'string' ? { id: m, name: m } : m)),
      };
      if (kind === 'codexProviders') {
        entry.wireApi = typeof body.wireApi === 'string' && body.wireApi.trim() ? body.wireApi.trim() : 'responses';
      } else {
        entry.api = typeof body.api === 'string' && body.api.trim() ? body.api.trim() : 'openai-completions';
      }
      try {
        saveConfig((raw) => {
          if (!raw[kind] || typeof raw[kind] !== 'object') raw[kind] = {};
          raw[kind][id] = entry;
          return raw;
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      reconcileMeetingWithMembers();
      broadcast('config', getPublicState());
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/catalog/providers/')) {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
        return sendJson(res, 403, { error: '禁止跨站修改 API 目录' });
      }
      const rest = url.pathname.slice('/api/catalog/providers/'.length).split('/');
      const kind = rest[0];
      const id = decodeURIComponent(rest.slice(1).join('/'));
      if (!['codexProviders', 'piProviders'].includes(kind) || !id) {
        return sendJson(res, 400, { error: '无效的渠道路径' });
      }
      const inUse = (CONFIG.members || []).find((m) =>
        (kind === 'codexProviders' && m.modelProvider === id) || (kind === 'piProviders' && m.piProvider === id));
      if (inUse) {
        return sendJson(res, 409, { error: `渠道「${id}」仍被席位「${inUse.id}」使用，请先移除或切换该席位` });
      }
      try {
        saveConfig((raw) => {
          if (raw[kind] && typeof raw[kind] === 'object') delete raw[kind][id];
          return raw;
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      reconcileMeetingWithMembers();
      broadcast('config', getPublicState());
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'POST' && url.pathname === '/api/catalog/members') {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
        return sendJson(res, 403, { error: '禁止跨站增删席位' });
      }
      const body = await readJsonBody(req);
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const runner = typeof body.runner === 'string' ? body.runner.trim() : '';
      if (!id || id.length > 32) {
        return sendJson(res, 400, { error: '席位名称必填（1–32 字）' });
      }
      if (!RUNNERS.has(runner)) {
        return sendJson(res, 400, { error: `runner 必须是 ${[...RUNNERS].join(' / ')}` });
      }
      const existingSameRunner = (CONFIG.members || []).find((m) => m.runner === runner);
      const rawEntry = {
        id,
        runner,
        role: typeof body.role === 'string' && body.role.trim() ? body.role.trim() : `${runner} · ${id}`,
        color: typeof body.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(body.color.trim()) ? body.color.trim() : '#34d399',
        badge: typeof body.badge === 'string' && body.badge.trim() ? body.badge.trim().slice(0, 2) : id.slice(-1),
        workspace: typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : undefined,
        modelProvider: typeof body.modelProvider === 'string' && body.modelProvider.trim() ? body.modelProvider.trim() : undefined,
        piProvider: typeof body.piProvider === 'string' && body.piProvider.trim() ? body.piProvider.trim() : undefined,
        defaultModel: typeof body.defaultModel === 'string' && body.defaultModel.trim() ? body.defaultModel.trim() : undefined,
        defaultEffort: typeof body.defaultEffort === 'string' && body.defaultEffort.trim() ? body.defaultEffort.trim() : undefined,
        isThirdPartyRelay: body.isThirdPartyRelay === true ? true : undefined,
        sandboxMode: typeof body.sandboxMode === 'string' && body.sandboxMode.trim() ? body.sandboxMode.trim() : undefined,
        enabledByDefault: body.enabledByDefault !== false,
      };
      // 若同类型 runner 在本机已有 bin / nodeBin / credentialsFile，则自动复用，避免手动重填绝对路径
      if (existingSameRunner) {
        if (!rawEntry.bin && existingSameRunner.bin) rawEntry.bin = existingSameRunner.bin;
        if (!rawEntry.nodeBin && existingSameRunner.nodeBin) rawEntry.nodeBin = existingSameRunner.nodeBin;
        if (!rawEntry.credentialsFile && existingSameRunner.credentialsFile) rawEntry.credentialsFile = existingSameRunner.credentialsFile;
      }
      for (const k of Object.keys(rawEntry)) if (rawEntry[k] === undefined) delete rawEntry[k];
      const wasExisting = Boolean(MEMBERS[id]);
      try {
        saveConfig((raw) => {
          if (!Array.isArray(raw.members)) raw.members = [];
          const idx = raw.members.findIndex((m) => m && m.id === id);
          if (idx >= 0) raw.members[idx] = { ...raw.members[idx], ...rawEntry };
          else raw.members.push(rawEntry);
          return raw;
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      reconcileMeetingWithMembers([id], rawEntry.enabledByDefault !== false);
      if (MEMBERS[id]) {
        meeting.memberSettings[id] = {
          model: MEMBERS[id].defaultModel,
          effort: MEMBERS[id].defaultEffort,
        };
      }
      broadcast('config', getPublicState());
      return sendJson(res, wasExisting ? 200 : 201, getPublicState());
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/catalog/members/')) {
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
        return sendJson(res, 403, { error: '禁止跨站增删席位' });
      }
      const id = decodeURIComponent(url.pathname.slice('/api/catalog/members/'.length)).trim();
      if (!id || !MEMBERS[id]) {
        return sendJson(res, 404, { error: `找不到席位：${id}` });
      }
      const st = taskStatus();
      const queued = [...inboxTickets.values()].some((t) => t.delivery?.recipient === id);
      if ((st.activeSpeakers || []).includes(id) || (st.activeTaskMembers || []).includes(id) || queued) {
        return sendJson(res, 409, { error: `席位「${id}」正在发言或有排队任务，请等该轮结束后再移除` });
      }
      try {
        saveConfig((raw) => {
          if (Array.isArray(raw.members)) raw.members = raw.members.filter((m) => m && m.id !== id);
          return raw;
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      reconcileMeetingWithMembers();
      broadcast('config', getPublicState());
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'GET' && url.pathname === '/api/quota') {
      const members = Object.keys(MEMBERS).map(name => ({ name }));
      const snapshot = await getQuotaSnapshot(meeting, members, {
        memberDefs: Object.values(MEMBERS).map(({ id, runner }) => ({ id, runner })),
      });
      return sendJson(res, 200, snapshot);
    }

    if (req.method === 'GET' && url.pathname === '/api/materials') {
      const taskId = url.searchParams.get('taskId') || null;
      const materials = await listMaterials({
        meetingsRoot: path.join(MEETING_DATA_ROOT, '.meetings'),
        meetingId: meeting.id,
        taskId,
      });
      return sendJson(res, 200, { meetingId: meeting.id, materials });
    }

    if (req.method === 'POST' && url.pathname === '/api/materials') {
      const body = await readJsonBody(req);
      const meetingsRoot = path.join(MEETING_DATA_ROOT, '.meetings');
      const entry = await saveMaterial({
        meetingsRoot,
        meetingId: meeting.id,
        filename: body.filename,
        contentBase64: body.contentBase64,
        uploader: body.uploader || '用户',
        taskId: body.taskId || null,
      });
      const materials = await listMaterials({ meetingsRoot, meetingId: meeting.id });
      broadcast('materials_update', { meetingId: meeting.id, materials, added: entry });
      return sendJson(res, 201, { ok: true, material: entry, materials });
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: init\ndata: ${JSON.stringify(getPublicState())}\n\n`);
      sseClients.add(res);
      hadClientConnected = true;
      cancelAutoExit();

      req.on('close', () => {
        sseClients.delete(res);
        if (sseClients.size === 0 && hadClientConnected) {
          scheduleAutoExit('browser-closed', EXIT_GRACE_MS);
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/client/leave') {
      res.writeHead(204);
      res.end();
      if (sseClients.size === 0 && hadClientConnected) {
        scheduleAutoExit('client-beacon-leave', EXIT_GRACE_MS);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/meeting/recovery') {
      // reason 区分空返回的含义：meeting-in-progress（本场占着）/ no-candidates / all-ended / found
      if (meeting.persisted) {
        return sendJson(res, 200, { recoverable: null, reason: 'meeting-in-progress', scanned: null });
      }
      const described = describeRecovery(MEETING_DATA_ROOT);
      return sendJson(res, 200, {
        recoverable: described.meeting,
        reason: described.reason,
        scanned: described.scanned,
        ended: described.ended ?? null,
        unreadable: described.unreadable ?? null,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/recover') {
      const { meetingId } = await readJsonBody(req);
      if (taskStatus().busy || meeting.persisted) return sendJson(res, 409, { error: '当前已有会议' });
      if (typeof meetingId !== 'string' || !/^[\w-]{1,80}$/u.test(meetingId)) {
        return sendJson(res, 400, { error: '会议编号无效' });
      }
      const restored = restoreMeeting(meetingId, MEETING_DATA_ROOT, createEmptyMeeting());
      if (!restored) return sendJson(res, 404, { error: '没有可恢复的会议' });
      restored.resumedAtCount = restored.messages.length;
      if (restored.recovery.chainOk) {
        const events = readEvents(meetingId, MEETING_DATA_ROOT);
        const starts = new Set(events.filter(event => event.type === 'turn_start' && event.payload?.task?.inboxId).map(event => event.turnId));
        for (const entry of projectInbox(events).values()) {
          if (entry.acked || entry.state === 'failed') continue;
          const msgId = entry.msgId;
          const event = starts.has(msgId)
            ? { type: 'inbox_ack', payload: { msgId, turnId: msgId } }
            : { type: 'inbox_fail', payload: { msgId, reason: '服务在回合启动前重启，请重新派发' } };
          appendEvent(meetingId, event, MEETING_DATA_ROOT);
        }
        appendEvent(meetingId, { type: 'meeting_resume', payload: {} }, MEETING_DATA_ROOT);
        restored.recovery = recoveryPlan(meetingId, MEETING_DATA_ROOT);
      }
      const followup = restored.recovery.chainOk
        ? pendingDecisionFollowup(readEvents(meetingId, MEETING_DATA_ROOT)) : null;
      pendingDecisionReply = followup ? { meetingId, ...followup } : null;
      meeting = restored;
      broadcast('reset', getPublicState());
      if (pendingDecisionReply) setImmediate(continueAfterDecision);
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/retry') {
      const { turnId } = await readJsonBody(req);
      if (taskStatus().busy || !meeting.persisted) return sendJson(res, 409, { error: '当前不能继续回合' });
      const plan = recoveryPlan(meeting.id, MEETING_DATA_ROOT);
      const pending = plan.pendingTurns.find(turn => turn.turnId === turnId);
      if (readEvents(meeting.id, MEETING_DATA_ROOT).some(event =>
        event.type === 'turn_start' && event.turnId === turnId && event.payload?.task)) {
        return sendJson(res, 409, { error: '任务回合请从任务卡处理' });
      }
      if (!plan.chainOk || !pending || !MEMBERS[pending.member]?.available) {
        return sendJson(res, 409, { error: '没有可继续的回合' });
      }
      appendEvent(meeting.id, { type: 'interrupt', member: pending.member, turnId, payload: { reason: 'retry_requested' } }, MEETING_DATA_ROOT);
      meeting.recovery = recoveryPlan(meeting.id, MEETING_DATA_ROOT);
      executeOneTurn(pending.member, { preservePendingDecision: true }).catch(error => broadcast('error', { speaker: pending.member, message: error.message }));
      return sendJson(res, 202, { ok: true, speaker: pending.member });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/new') {
      if (taskStatus().busy || inboxTickets.size) return sendJson(res, 409, { error: '当前仍有回合或排队任务，请先暂停' });
      const body = await readJsonBody(req);
      if (meeting.persisted && !meeting.recovery?.brokenAt) appendEvent(meeting.id, { type: 'meeting_end', payload: { reason: 'new-meeting' } }, MEETING_DATA_ROOT);
      meeting = createEmptyMeeting(
        body.topic,
        body.activeMembers || meeting.activeMembers,
        body.memberSettings || meeting.memberSettings,
      );
      persistMeeting();
      broadcast('reset', getPublicState());
      return sendJson(res, 200, getPublicState());
    }

    if (url.pathname === '/api/claim-verifications' && ['GET', 'POST'].includes(req.method)) {
      if (req.method === 'POST' && (!req.headers['content-type']?.startsWith('application/json') ||
          (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host))) {
        return sendJson(res, 403, { error: '请从本机圆桌发起核验' });
      }
      const body = req.method === 'POST' ? await readJsonBody(req) : null;
      if ((body?.meetingId ?? url.searchParams.get('meetingId')) !== meeting.id) {
        return sendJson(res, 409, { error: '会议已切换' });
      }
      const history = claimHistory(meeting.id, MEETING_DATA_ROOT);
      if (!body) return sendJson(res, 200, { ...history, running: [...runningVerifications] });
      if (meeting.ended || meeting.recovery?.chainOk === false) return sendJson(res, 409, { error: '会议已结束或只读' });
      const existing = history.latest.find(item => item.claimId === body.claimId);
      if (body.action === 'revise') {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!existing || existing.version !== body.version || !text || text.length > 6000) {
          return sendJson(res, 409, { error: '判断已变化或新原文无效' });
        }
        if (text !== existing.text) {
          persistMeeting();
          appendEvent(meeting.id, { type: 'claim_revision', payload: { claimId: existing.claimId, messageId: existing.messageId,
            offset: existing.offset, text, version: existing.version + 1 } }, MEETING_DATA_ROOT);
          broadcast('claim-update', { meetingId: meeting.id });
        }
        return sendJson(res, 200, { ok: true });
      }
      const message = meeting.messages.find(item => item.id === body.messageId);
      const text = existing?.text ?? body.text;
      if (typeof text !== 'string' || !text.trim() || text.length > 6000 || !message ||
          (existing ? existing.messageId !== body.messageId || existing.version !== body.version :
          !Number.isSafeInteger(body.offset) || body.offset < 0 || message.text.slice(body.offset, body.offset + text.length) !== text)) {
        return sendJson(res, 409, { error: '请从当前发言选择要核验的原话，最多 6000 字' });
      }
      const member = body.member;
      if (!meeting.activeMembers.includes(member) || !MEMBERS[member]?.available) return sendJson(res, 400, { error: '执行成员不可用' });
      const claimId = existing?.claimId ?? createHash('sha256').update(JSON.stringify([message.id, body.offset, text])).digest('hex');
      const version = existing?.version ?? 1;
      const previous = history.requests.findLast(item => item.claimId === claimId && item.version === version &&
        (runningVerifications.has(item.taskId) || (item.result && item.result.status !== '核验未完成')));
      if (previous) return sendJson(res, 200, { taskId: previous.taskId });
      if (!existing && history.latest.some(item => item.claimId === claimId && item.version !== 1)) {
        return sendJson(res, 409, { error: '该判断已有新版，请从核验记录发起' });
      }
      if (taskStatus().activeSpeakers.includes(member)) return sendJson(res, 409, { error: '该成员正在发言，请选择空闲成员' });
      const taskId = randomUUID();
      const reservation = reservations.reserve({ recipient: member, taskId, role: 'reviewer' });
      if (reservation.conflict) return sendJson(res, 409, { error: '该成员忙，请稍后重试' });
      const snapshot = { claimId, version, text, taskId, messageId: message.id, offset: existing?.offset ?? body.offset, member };
      try {
        persistMeeting();
        requestClaimVerification(meeting.id, snapshot, MEETING_DATA_ROOT);
      } catch (error) { reservation.release(); throw error; }
      void verifyClaim(snapshot, meeting, reservation).catch(() => broadcast('notice', { text: '核验回报未能保存，请查看核验记录' }));
      broadcast('claim-update', { meetingId: meeting.id });
      return sendJson(res, 202, { taskId });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/tasks/dispatch') {
      const { meetingId, taskId, retry } = await readJsonBody(req);
      const { status, body } = await dispatchTask({ meetingId, taskId, retry });
      return sendJson(res, status, body);
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/tasks/writeback') {
      const { meetingId, taskId, revision } = await readJsonBody(req);
      const card = meeting.tasks.find(task => task.id === taskId);
      if (meetingId !== meeting.id || card?.status !== 'writeback_pending' || card.revision !== revision ||
          (meeting.recovery && !meeting.recovery.chainOk)) {
        return sendJson(res, 409, { error: '该任务当前无法写回，请刷新核对' });
      }
      const staged = card.staging;
      if (!staged?.manifestHash || !/^[a-f0-9-]{36}$/.test(staged.id)) {
        return sendJson(res, 409, { error: '暂存清单缺少完整性记录，请人工核对' });
      }
      const dir = path.join(MEETING_DATA_ROOT, '.meetings', meetingId, 'staging', staged.id);
      const workspaceRoot = MEMBERS[card.assignment.executor]?.workspace;
      const claim = reservations.reserve({ recipient: card.assignment.executor, taskId,
        role: 'executor', workspaceRoot, writablePaths: card.writablePaths });
      if (claim.conflict) return sendJson(res, 409, { error: '成员、任务或文件正在被其他回合使用' });
      try {
        const update = (status, writeback, nextRevision = card.revision + 1) => {
          const next = { ...card, status, revision: nextRevision, writeback };
          const tasks = meeting.tasks.map(task => task.id === taskId ? next : task);
          appendEvent(meetingId, { type: 'meeting_config', payload: { ...meetingMetadata(meeting), tasks } }, MEETING_DATA_ROOT);
          meeting.tasks = tasks;
          meeting.dirty = true;
          broadcast('config', getPublicState());
          return next;
        };
        const manifest = fs.readFileSync(path.join(dir, 'manifest.json'));
        if (createHash('sha256').update(manifest).digest('hex') !== staged.manifestHash ||
            JSON.parse(manifest).root !== fs.realpathSync(workspaceRoot)) {
          const reason = '暂存清单或工作区已改变';
          return sendJson(res, 409, { error: reason, task: update('writeback_conflict', { reason }) });
        }
        try {
          assertHardChecksPassed(card, taskHardCheckResults(meetingId, card));
        } catch (error) {
          return sendJson(res, 409, { error: error.message, task: update('writeback_conflict', { reason: error.message }) });
        }
        // 先保留写回意图。重启看到这条记录时，不自动重试可能已部分完成的写回。
        update('writeback_unconfirmed', { reason: '写回已发起，完成情况待核对' });
        let result;
        try {
          result = commitStaging(dir, { approvedChanges: staged.changes });
        } catch {
          return sendJson(res, 409, { error: '写回中断，请核对文件', task: update('writeback_unconfirmed', { reason: '写回中断，部分文件可能已改变' }, card.revision + 2) });
        }
        if (!result.ok) {
          const status = result.reason === 'already_committed' ? 'writeback_unconfirmed' : 'writeback_conflict';
          return sendJson(res, 409, { error: '写回未完成，请核对任务卡', task: update(status, { reason: result.reason, conflicts: result.conflicts }, card.revision + 2) });
        }
        return sendJson(res, 200, { task: update('accepted', { applied: result.changes.length }, card.revision + 2) });
      } finally {
        claim.release();
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/tasks/user-action') {
      const { meetingId, taskId, revision, action, details } = await readJsonBody(req);
      const card = meeting.tasks.find(task => task.id === taskId);
      const current = () => meeting.id === meetingId && meeting.tasks.includes(card) &&
        card?.status === 'awaiting_user' && card.revision === revision &&
        (!meeting.recovery || meeting.recovery.chainOk) && !meeting.ended;
      if (!current() || !['confirm', 'problem'].includes(action)) {
        return sendJson(res, 409, { error: '该待办已变化，请刷新核对' });
      }
      const message = typeof details === 'string' ? details.trim().slice(0, 1500) : '';
      if (action === 'problem' && !message) return sendJson(res, 400, { error: '请填写遇到的问题' });
      const result = action === 'confirm' ? await verifyUserAction(card.userAction.verification)
        : { state: 'problem', message };
      if (!current()) return sendJson(res, 409, { error: '该待办已变化，请刷新核对' });
      const next = applyTaskEvent(card, { action: 'user_action_result', revision, result }, meeting.activeMembers);
      const tasks = meeting.tasks.map(task => task === card ? next : task);
      appendEvent(meetingId, { type: 'meeting_config', payload: { ...meetingMetadata(meeting), tasks } }, MEETING_DATA_ROOT);
      meeting.tasks = tasks;
      meeting.dirty = true;
      broadcast('config', getPublicState());
      let continuation = null;
      if (next.status === 'assigned') {
        try {
          const dispatched = await dispatchTask({ meetingId, taskId });
          continuation = dispatched.status === 202 ? { queued: true, turnId: dispatched.body.turnId }
            : { queued: false, error: dispatched.body.error };
        } catch (error) {
          continuation = { queued: false, error: error.message };
        }
      }
      return sendJson(res, 200, { task: next, continuation });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/tasks') {
      const body = await readJsonBody(req);
      if (body.action === 'await_user' || body.action === 'user_action_result') {
        return sendJson(res, 400, { error: '请使用任务回合或用户待办入口' });
      }
      if (body.meetingId !== meeting.id) return sendJson(res, 409, { error: '会议已切换，请刷新' });
      if (meeting.recovery && !meeting.recovery.chainOk) {
        return sendJson(res, 409, { error: '恢复记录已断链，当前会议只读' });
      }
      const task = meeting.tasks.find(item => item.id === body.id);
      const event = body.action === 'create' ? { ...body, id: randomUUID() } : { ...body };
      delete event.staging;
      delete event.hardCheckResults;
      if (event.action === 'accept' && task?.hardChecks?.length) {
        event.hardCheckResults = taskHardCheckResults(meeting.id, task);
      }
      delete event.context; delete event.contextHistory; // 快照引用只能由服务端冻结
      let next;
      try {
        next = applyTaskEvent(task, event, meeting.activeMembers);
      } catch (error) {
        return sendJson(res, 409, { error: error.message });
      }
      const tasks = task ? meeting.tasks.map(item => item.id === task.id ? next : item) : [...meeting.tasks, next];
      persistMeeting();
      appendEvent(meeting.id, { type: 'meeting_config', payload: { ...meetingMetadata(meeting), tasks } }, MEETING_DATA_ROOT);
      meeting.tasks = tasks;
      meeting.dirty = true;
      broadcast('config', getPublicState());
      return sendJson(res, 200, { task: next });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/config') {
      const body = await readJsonBody(req);
      const beforeActiveMembers = [...meeting.activeMembers];
      const beforeMemberOrder = [...meeting.memberOrder];
      persistMeeting();
      const configChanges = [];
      if (typeof body.topic === 'string') {
        const nextTopic = body.topic.trim() || meeting.automaticTopic;
        if (nextTopic !== meeting.topic && nextTopic !== meeting.automaticTopic) {
          configChanges.push(`用户把议题改为：${nextTopic}`);
        }
        meeting.topic = nextTopic;
      }
      if (Array.isArray(body.memberOrder)) {
        const allIds = Object.keys(MEMBERS);
        const validOrder = body.memberOrder.filter((m, idx, arr) => MEMBERS[m] && arr.indexOf(m) === idx);
        for (const id of allIds) {
          if (!validOrder.includes(id)) validOrder.push(id);
        }
        meeting.memberOrder = validOrder;
        const activeSet = new Set(meeting.activeMembers);
        meeting.activeMembers = validOrder.filter((m) => activeSet.has(m) && MEMBERS[m]?.available);
      }
      if (Array.isArray(body.activeMembers)) {
        const wanted = new Set(body.activeMembers.filter((m) => MEMBERS[m]?.available));
        meeting.activeMembers = meeting.memberOrder.filter((m) => wanted.has(m));
      }
      if (body.memberSettings && typeof body.memberSettings === 'object') {
        for (const [m, cfg] of Object.entries(body.memberSettings)) {
          if (meeting.memberSettings[m] && cfg && typeof cfg === 'object') {
            const before = { ...meeting.memberSettings[m] };
            if (typeof cfg.model === 'string' && cfg.model.trim()) meeting.memberSettings[m].model = cfg.model.trim();
            if (typeof cfg.effort === 'string' && cfg.effort.trim()) meeting.memberSettings[m].effort = cfg.effort.trim();
            // 2026-12-06 agentD：1.5x（Codex service_tier=fast）按席位开关，只接受布尔
            if (cfg.fast === true || cfg.fast === false) meeting.memberSettings[m].fast = cfg.fast;
            const next = meeting.memberSettings[m];
            const changed = [];
            if (next.model !== before.model) changed.push('模型 ' + before.model + ' → ' + next.model);
            if (next.effort !== before.effort) changed.push('思考强度 ' + before.effort + ' → ' + next.effort);
            const parts = [];
            if (changed.length) parts.push(changed.join('，') + '。从该成员下一次调用生效。');
            // 2026-12-06 agentA：codex 的 service_tier 在建线程时写定，续聊改不动（agentD对照线程实测），快速档单独说明
            if (Boolean(next.fast) !== Boolean(before.fast)) parts.push('快速档 ' + (next.fast ? '开启' : '关闭') + '。仅对新开会话的首次调用生效，已有会话续聊沿用建线程时的档位。');
            if (parts.length) configChanges.push(m + ' · ' + parts.join(''));
          }
        }
      }
      if ('summarySpeaker' in body) {
        const nextSummary = (typeof body.summarySpeaker === 'string' && MEMBERS[body.summarySpeaker.trim()])
          ? body.summarySpeaker.trim()
          : null;
        if (nextSummary !== (meeting.summarySpeaker || null)) {
          meeting.summarySpeaker = nextSummary;
          configChanges.push(nextSummary
            ? `每轮收敛后阶段性总结人已设为：${nextSummary}。`
            : '每轮收敛后阶段性总结已关闭。');
        }
      }
      const memberChanges = [];
      if (beforeActiveMembers.join('\u0000') !== meeting.activeMembers.join('\u0000')) {
        memberChanges.push('参会成员：' + (meeting.activeMembers.join('、') || '（空）'));
      }
      if (beforeMemberOrder.join('\u0000') !== meeting.memberOrder.join('\u0000')) {
        memberChanges.push('轮转顺序：' + meeting.memberOrder.join(' → '));
      }
      if (memberChanges.length) {
        configChanges.push('成员设置已保存。' + memberChanges.join('；') + '。从下一棒生效。');
      }
      let topicNoticeMsg = null;
      if (configChanges.length) {
        meeting.turnSeq += 1;
        topicNoticeMsg = {
          id: `m-${Date.now()}-${meeting.turnSeq}`,
          speaker: '系统',
          text: configChanges.join('\n'),
          isPass: false,
          system: true,
          ts: new Date().toISOString(),
        };
        meeting.messages.push(topicNoticeMsg);
        meeting.dirty = true;
      }
      appendEvent(meeting.id, {
        type: 'meeting_config',
        payload: topicNoticeMsg
          ? { ...meetingMetadata(meeting), topicNotice: topicNoticeMsg }
          : meetingMetadata(meeting),
      }, MEETING_DATA_ROOT);
      if (memberChanges.length) {
        for (const [msgId, ticket] of inboxTickets) {
          if (!meeting.activeMembers.includes(ticket.delivery.recipient)) {
            appendEvent(meeting.id, { type: 'inbox_fail', payload: { msgId, reason: '成员已退出，待执行任务未启动' } }, MEETING_DATA_ROOT);
            inboxTickets.delete(msgId);
          }
        }
        pumpTaskInbox();
      }
      if (topicNoticeMsg) broadcast('message', topicNoticeMsg);
      broadcast('config', getPublicState());
      return sendJson(res, 200, getPublicState());
    }

    if (req.method === 'POST' && url.pathname === '/api/decisions/resolve') {
      if (!req.headers['content-type']?.startsWith('application/json') ||
          (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
        return sendJson(res, 403, { error: '请从会议页提交选择' });
      }
      const { meetingId, messageId, choice, customText, dismiss, steps, mode } = await readJsonBody(req);
      if (meetingId !== meeting.id || meeting.ended || meeting.recovery?.chainOk === false) {
        return sendJson(res, 409, { error: '会议已切换、结束或只读' });
      }
      const source = meeting.messages.find(m => m.id === messageId);
      const request = decisionRequest(source);
      if (!request) return sendJson(res, 404, { error: '找不到待拍板的问题' });
      const isDismiss = dismiss === true;
      const trimmedCustom = typeof customText === 'string' ? customText.trim() : '';
      if (trimmedCustom.length > 500) {
        return sendJson(res, 400, { error: '自定义意见过长（最多 500 字）' });
      }
      if (!isDismiss && !trimmedCustom && choice !== null && !(Number.isInteger(choice) && choice >= 0 && choice < request.options.length)) {
        return sendJson(res, 400, { error: '请选择当前列出的选项或输入自定义意见' });
      }
      const normalizedChoice = (isDismiss || trimmedCustom) ? null : choice;
      const prior = meeting.messages.find(m => m.decisionResult?.messageId === messageId);
      if (prior) {
        const same = prior.decisionResult.choice === normalizedChoice
          && Boolean(prior.decisionResult.dismissed) === isDismiss
          && (prior.decisionResult.customText || '') === trimmedCustom;
        return same ? sendJson(res, 200, prior)
          : sendJson(res, 409, { error: '这个问题已处理，请查看最新决定' });
      }
      const selected = isDismiss ? null : (trimmedCustom || (normalizedChoice === null ? null : request.options[normalizedChoice]));
      const result = {
        messageId,
        proposer: source.speaker,
        question: request.question,
        choice: normalizedChoice,
        selected,
        ...(trimmedCustom ? { customText: trimmedCustom } : {}),
        ...(isDismiss ? { dismissed: true } : {}),
        submittedVia: 'meeting-page',
      };
      const displaySuffix = isDismiss
        ? '已关闭该拍板卡'
        : (trimmedCustom ? '自定义决定：' + trimmedCustom : (result.selected ?? '继续讨论，尚未决定'));
      const msg = {
        id: randomUUID(),
        speaker: '会议页',
        sourceType: '拍板回应',
        decisionResult: result,
        text: request.question + ' — ' + displaySuffix,
        ts: new Date().toISOString(),
      };
      persistMeeting();
      const followup = isDismiss ? null : { steps: steps || 1, untilDone: mode === 'until' };
      appendEvent(meeting.id, { type: 'decision_resolved', payload: { message: msg, followup } }, MEETING_DATA_ROOT);
      meeting.turnSeq++;
      meeting.messages.push(msg);
      meeting.dirty = true;
      broadcast('message', msg);
      let followupStatus = 'dismissed';
      if (!isDismiss) {
        pendingDecisionReply = { meetingId, messageId: msg.id, steps: steps || 1, untilDone: mode === 'until' };
        if (!chatActiveMembers().length) {
          followupStatus = 'no_speaker';
        } else if (chatBusy() || meeting.recovery?.pendingTurns?.length) {
          followupStatus = 'queued';
        } else {
          followupStatus = 'started';
        }
        setImmediate(continueAfterDecision);
      }
      return sendJson(res, 200, { ...msg, followupStatus });
    }

    if (req.method === 'POST' && url.pathname === '/api/decision-cards/confirm') {
      const { meetingId, messageId } = await readJsonBody(req);
      if (meeting.id !== meetingId || meeting.ended) return sendJson(res, 409, { error: '会议已切换或结束' });
      if (!meeting.messages.some(message => message.id === messageId)) return sendJson(res, 404, { error: '找不到原发言' });
      let confirmation = meeting.decisionConfirmations.find(item => item.messageId === messageId);
      if (!confirmation) {
        persistMeeting();
        confirmation = { messageId, ts: new Date().toISOString() };
        appendEvent(meeting.id, { type: 'decision_confirmed', payload: confirmation }, MEETING_DATA_ROOT);
        meeting.decisionConfirmations.push(confirmation);
        meeting.dirty = true;
        broadcast('decision-confirmed', { meetingId, confirmation });
      }
      return sendJson(res, 200, confirmation);
    }

    if (req.method === 'POST' && url.pathname === '/api/user/message') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { error: '消息不能为空' });
      persistMeeting();
      meeting.turnSeq += 1;
      const msg = {
        id: `m-${Date.now()}-${meeting.turnSeq}`,
        speaker: '用户',
        text,
        interrupt: busy,
        isPass: false,
        ts: new Date().toISOString(),
      };
      appendEvent(meeting.id, { type: 'user_message', payload: { message: msg, queued: busy } }, MEETING_DATA_ROOT);
      meeting.messages.push(msg);
      meeting.dirty = true;
      broadcast('message', msg);

      if (busy) {
        meeting.pendingUserMsg = msg;
        const current = currentChatTurn;
        current?.requestInterjection();
        broadcast('notice', { text: current
          ? '插话已保存。当前工具完成后由同一成员接着回应。'
          : '插话已保存，将由下一位发言成员优先回应。' });
      }

      const autoSteps = Number(body.autoSteps || 0);
      const autoUntil = body.untilDone === true || body.mode === 'until';
      if ((autoSteps > 0 || autoUntil) && !chatBusy() && chatActiveMembers().length > 0) {
        runAutoDiscussion(autoSteps || 8, autoUntil);
      }
      return sendJson(res, 200, { ok: true, msg });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/step') {
      const body = await readJsonBody(req);
      if (chatBusy()) return sendJson(res, 409, { error: '已有成员正在发言' });
      const roster = chatActiveMembers();
      const who = body.who || null;
      if (who && !roster.includes(who)) {
        return sendJson(res, 409, { error: '该成员正在执行后台任务或已退出参会' });
      }
      const chosen = who || pickNextSpeaker(roster);
      if (!chosen) return sendJson(res, 409, { error: '当前没有空闲的参会成员' });
      executeOneTurn(chosen).catch((err) => broadcast('error', { speaker: chosen, message: err.message }));
      return sendJson(res, 202, { ok: true, speaker: chosen });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/blind-decision') {
      const { meetingId, roundId, branchIds, selectedId, constraint } = await readJsonBody(req);
      const round = meeting.blindProposal;
      if (meetingId !== meeting.id || !round?.id || round.id !== roundId || !round.reviewed || round.decision ||
          meeting.ended || taskStatus().busy || (meeting.recovery && !meeting.recovery.chainOk)) {
        return sendJson(res, 409, { error: '当前评审已变化或尚未结束，请刷新后再操作。' });
      }
      const ids = new Set(round.candidates.map(candidate => candidate.id));
      const shortlist = Array.isArray(branchIds) ? [...new Set(branchIds)] : [];
      const revised = typeof constraint === 'string' ? constraint.trim() : '';
      if (shortlist.length < 2 || shortlist.length > 3 || shortlist.some(id => !ids.has(id)) ||
          Boolean(selectedId) === Boolean(revised) || (selectedId && !shortlist.includes(selectedId)) ||
          revised.length > 800 || (revised && round.question.length + revised.length > 3950)) {
        return sendJson(res, 400, { error: '请保留 2 至 3 个不同分支，再选定其中一支或填写新约束。' });
      }
      if (revised && meeting.activeMembers.filter(member => MEMBERS[member]?.available).length < 2) {
        return sendJson(res, 409, { error: '重新盲答至少需要两位可用成员。' });
      }
      const decision = { branchIds: shortlist, selectedId: selectedId || null, constraint: revised || null, confirmedAt: new Date().toISOString() };
      appendEvent(meeting.id, { type: 'blind_decision', payload: { roundId, decision } }, MEETING_DATA_ROOT);
      meeting.blindProposal = { ...round, decision };
      meeting.dirty = true;
      broadcast('blind-decision', { blindProposal: meeting.blindProposal });
      if (revised) {
        executeBlindRound('proposal', round.question + '\n\n用户新增约束：' + revised, roundId)
          .catch(() => broadcast('error', { speaker: '系统', message: '新盲轮未完成，原分支与约束仍保存在会议中。' }));
      }
      return sendJson(res, 200, { decision });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/blind') {
      const { stage, question } = await readJsonBody(req);
      if (!['proposal', 'review'].includes(stage) || (stage === 'proposal' &&
          (typeof question !== 'string' || !question.trim() || question.length > 4000))) {
        return sendJson(res, 400, { error: '盲答需要填写不超过 4000 字的议题' });
      }
      if (taskStatus().busy || meeting.ended || (meeting.recovery && !meeting.recovery.chainOk) ||
          meeting.activeMembers.filter(member => MEMBERS[member]?.available).length < 2 ||
          (stage === 'review' && (!meeting.blindProposal || meeting.blindProposal.reviewed))) {
        return sendJson(res, 409, { error: '当前无法开始盲轮，请检查会议状态、成员及已亮牌的提案' });
      }
      executeBlindRound(stage, stage === 'proposal' ? question.trim() : null)
        .catch(() => broadcast('error', { speaker: '系统', message: '盲轮未完成，未公开答卷。' }));
      return sendJson(res, 202, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/parallel') {
      const body = await readJsonBody(req);
      if (chatBusy()) return sendJson(res, 409, { error: '当前已有讨论正在进行中' });
      const roster = chatActiveMembers();
      const requested = Array.isArray(body.members)
        ? [...new Set(body.members)].filter(member => roster.includes(member))
        : null;
      if ((requested && requested.length === 0) || (!requested && roster.length === 0)) {
        return sendJson(res, 409, { error: '当前没有空闲的参会成员' });
      }
      executeParallelRound(requested).catch((err) => broadcast('error', { speaker: '系统', message: err.message }));
      return sendJson(res, 202, { ok: true, members: requested || roster });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/auto') {
      const body = await readJsonBody(req);
      if (chatBusy()) return sendJson(res, 409, { error: '讨论正在进行中' });
      if (chatActiveMembers().length === 0) return sendJson(res, 409, { error: '当前没有空闲的参会成员' });
      const untilDone = body.untilDone === true || body.mode === 'until';
      runAutoDiscussion(body.steps || 8, untilDone);
      return sendJson(res, 202, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/turn/stop') {
      autoRemaining = 0;
      abortAllActive();
      broadcastStatus();
      broadcast('notice', { text: '已暂停讨论。' });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/end') {
      if (busy) return sendJson(res, 409, { error: '当前有成员正在发言，先暂停再散会' });
      if (meeting.ended) return sendJson(res, 200, { ok: true, ended: meeting.ended });
      const ended = endMeeting('user-ended');
      return sendJson(res, 200, { ok: true, ended });
    }

    if (req.method === 'POST' && url.pathname === '/api/meeting/save') {
      if (meeting.ended) return sendJson(res, 409, { error: '会议已结束，请先新建会议' });
      const savedPath = saveMinutes();
      broadcast('saved', { savedPath });
      return sendJson(res, 200, { ok: true, savedPath });
    }

    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      // 升级停机：keepRecoverable=1 表示「进程要换，这场会还要留着」，不写 meeting_end。
      // 空闲检查紧贴停机处，避免脚本查完空闲后用户又发一句被截断。
      const keepRecoverable = url.searchParams.get('keepRecoverable') === '1';
      if (keepRecoverable && (taskStatus().busy || inboxTickets.size > 0)) {
        return sendJson(res, 409, { error: '当前仍有回合在跑或任务排队，拒绝保留会话停机', busy: taskStatus(), queued: inboxTickets.size });
      }
      if (!keepRecoverable && meeting.persisted && !meeting.ended && !meeting.recovery?.brokenAt) appendEvent(meeting.id, { type: 'meeting_end', payload: { reason: 'shutdown' } }, MEETING_DATA_ROOT);
      sendJson(res, 200, { ok: true, keepRecoverable });
      gracefulShutdown(keepRecoverable ? 'upgrade-keep-recoverable' : 'manual-shutdown');
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const existingUrl = `http://127.0.0.1:${requestedPort}`;
    console.log(`[roundtable] 端口 ${requestedPort} 已有圆桌服务运行，直接打开已有页面: ${existingUrl}`);
    if (!noOpen) openBrowser(existingUrl);
    process.exit(0);
  }
  console.error('[roundtable] 服务启动失败:', err);
  process.exit(1);
});

server.listen(requestedPort, '127.0.0.1', () => {
  const addr = server.address();
  if (DATA_DIR && path.basename(path.dirname(DATA_DIR)) === '.rooms') {
    fs.writeFileSync(path.join(DATA_DIR, '.room-port.json'), JSON.stringify({ port: addr.port }));
  }
  const url = `http://127.0.0.1:${addr.port}`;
  console.log(`[roundtable] AI 圆桌自由讨论沙龙 v3 已启动: ${url}`);
  if (autoExitOnClose) {
    console.log(`[roundtable] 自动散会已开启：关闭全部浏览器标签页约 ${EXIT_GRACE_MS / 1000}s 后自动退出（零后台常驻）。`);
    scheduleAutoExit('startup-no-client', STARTUP_GRACE_MS);
  }
  if (!noOpen) {
    openBrowser(url);
  }
});
