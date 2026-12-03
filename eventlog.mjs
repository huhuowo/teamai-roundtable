/**
 * 圆桌 v3 事件哈希日志（append-only）+ 草稿快照 + 恢复判据
 * 作者：agentD　2026-11-29　契约见 handoff\20261129-agentD-onEvent接口契约.md
 *
 * 目录约定（root 默认为代码所在目录）：
 *   <root>\.meetings\<meetingId>\events.jsonl      哈希链，append-only
 *   <root>\.meetings\<meetingId>\drafts\<member>.json  草稿，覆盖写，挂 turnId
 *   <root>\.meetings\<meetingId>\materials\         本场材料包（agentB的 /api/material 已按此接）
 *
 * 铁律：
 *   1. 高频 delta 不进链（写入会抛错），只进草稿快照。
 *   2. 链只追加，不改不删；发现断链不自动修复，交给恢复流程。
 *   3. 判「回合结算」只看 turnId：有 turn_start、无 final/error/interrupt。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { INBOX_EVENT_TYPES } from './task-inbox.mjs';

export const CHAIN_EVENT_TYPES = Object.freeze([
  'history_import', 'decision_confirmed', 'decision_resolved',
  ...INBOX_EVENT_TYPES,
  'claim_verification_requested', 'claim_verification_completed', 'claim_revision',
  'session', 'turn_start', 'final', 'error', 'interrupt', 'note', 'tool_start', 'tool_end', 'meeting_start', 'meeting_resume', 'meeting_config', 'user_message', 'meeting_end', 'blind_reveal', 'blind_decision',
]);

// v3.1：默认根 = 代码所在目录（正式部署时即圆桌目录），不再写死盘符
const DEFAULT_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SAFE_ID = /^[\w\-\u4e00-\u9fa5]{1,80}$/;

function assertMeetingId(meetingId) {
  if (!SAFE_ID.test(String(meetingId || ''))) {
    throw new Error(`非法 meetingId（只允许中英文数字下划线短横，1~80 字符）: ${meetingId}`);
  }
}

export function meetingDir(meetingId, root = DEFAULT_ROOT) {
  assertMeetingId(meetingId);
  return path.join(root, '.meetings', String(meetingId));
}

export function eventsPath(meetingId, root = DEFAULT_ROOT) {
  return path.join(meetingDir(meetingId, root), 'events.jsonl');
}

export function draftsDir(meetingId, root = DEFAULT_ROOT) {
  return path.join(meetingDir(meetingId, root), 'drafts');
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 事件的稳定摘要：只哈希业务字段，不含 hash 自身。 */
function eventDigest(record) {
  return sha256(canonical({
    seq: record.seq,
    ts: record.ts,
    meetingId: record.meetingId,
    member: record.member,
    turnId: record.turnId,
    type: record.type,
    payload: record.payload,
    prevHash: record.prevHash,
  }));
}

/** 读链：逐行解析；坏行不丢，标记为 parse_error 交给 verifyChain 判断。 */
export function readEvents(meetingId, root = DEFAULT_ROOT) {
  const file = eventsPath(meetingId, root);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push({ __parseError: line.slice(0, 200) });
    }
  }
  return out;
}

/**
 * 追加一条事件。同步写：一行一次 writeSync，进程内不交错。
 * 跨进程并发只保证「行不撕裂」，不保证顺序合理——顺序由 server.mjs 单写者保证。
 */
const writerHeads = new Map();

function fileSignature(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function verifiedHead(meetingId, root, file) {
  const signature = fileSignature(file);
  const cached = writerHeads.get(file);
  if (cached && cached.signature === signature) return cached.event;
  const events = readEvents(meetingId, root);
  const chain = verifyChain(events);
  if (!chain.ok) throw new Error('会议日志校验失败：' + chain.reason);
  return events.at(-1) ?? null;
}

export function appendEvent(meetingId, event, root = DEFAULT_ROOT) {
  const type = String(event?.type || '');
  if (!CHAIN_EVENT_TYPES.includes(type)) {
    throw new Error(`事件类型 ${type || '(空)'} 不允许进哈希链（delta 请写草稿快照）`);
  }
  const dir = meetingDir(meetingId, root);
  fs.mkdirSync(dir, { recursive: true });
  const file = eventsPath(meetingId, root);

  const last = verifiedHead(meetingId, root, file);
  const record = {
    seq: last ? Number(last.seq) + 1 : 1,
    ts: event.ts || new Date().toISOString(),
    meetingId: String(meetingId),
    member: event.member ?? null,
    turnId: event.turnId ?? null,
    type,
    payload: JSON.parse(JSON.stringify(event.payload ?? {})),
    prevHash: last ? last.hash : null,
  };
  record.hash = eventDigest(record);
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  writerHeads.set(file, { signature: fileSignature(file), event: { seq: record.seq, hash: record.hash } });
  return record;
}

/** 校验链：返回第一条出问题的位置与原因，不做任何修复。 */
export function verifyChain(events) {
  let prevHash = null;
  let expectedSeq = 1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || ev.__parseError) {
      return { ok: false, index: i, seq: null, reason: 'parse_error', detail: ev?.__parseError ?? '事件不是有效对象' };
    }
    if (Number(ev.seq) !== expectedSeq) {
      return { ok: false, index: i, seq: ev.seq, reason: 'seq_gap', detail: `期望 seq=${expectedSeq}，实际 ${ev.seq}` };
    }
    if ((ev.prevHash ?? null) !== prevHash) {
      return { ok: false, index: i, seq: ev.seq, reason: 'prev_hash_mismatch', detail: `seq=${ev.seq} 的 prevHash 与上一条 hash 不符` };
    }
    const recomputed = eventDigest(ev);
    if (recomputed !== ev.hash) {
      return { ok: false, index: i, seq: ev.seq, reason: 'hash_mismatch', detail: `seq=${ev.seq} 内容被改过（重算 ${recomputed.slice(0, 12)}… ≠ 记录 ${String(ev.hash).slice(0, 12)}…）` };
    }
    prevHash = ev.hash;
    expectedSeq += 1;
  }
  return { ok: true, index: -1, seq: null, reason: null, detail: null };
}

/** 未结算回合：有 turn_start，但同 turnId 没有 final/error/interrupt。 */
export function unsettledTurns(events) {
  const settled = new Set();
  const started = new Map();
  for (const ev of events) {
    if (!ev || ev.__parseError) continue;
    const id = ev.turnId;
    if (!id) continue;
    if (ev.type === 'turn_start') started.set(id, ev);
    else if (ev.type === 'final' || ev.type === 'error' || ev.type === 'interrupt') settled.add(id);
  }
  const out = [];
  for (const [turnId, ev] of started) {
    if (!settled.has(turnId)) out.push({ turnId, member: ev.member, startedAt: ev.ts, seq: ev.seq });
  }
  return out;
}

/* ---------------- 草稿快照（高频，覆盖写，不进链） ---------------- */

export function writeDraft(meetingId, member, draft, root = DEFAULT_ROOT) {
  assertMeetingId(meetingId);
  const dir = draftsDir(meetingId, root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(member).replace(/[^\w\-\u4e00-\u9fa5]/g, '_')}.json`);
  const body = { meetingId: String(meetingId), member, updatedAt: new Date().toISOString(), ...draft };
  const pending = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(pending, JSON.stringify(body), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(pending, file);
  } catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  }
  return body;
}

export function readDraft(meetingId, member, root = DEFAULT_ROOT) {
  const file = path.join(draftsDir(meetingId, root), `${String(member).replace(/[^\w\-\u4e00-\u9fa5]/g, '_')}.json`);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 恢复计划。返回的是「事实 + 建议」，不自动续跑：
 *   chainOk=false        → 停在断链处，需要人工确认
 *   pendingTurns 非空    → 每个都要用户点一次「继续本轮」
 *   drafts 有内容        → 附在半截发言上展示
 */
export function recoveryPlan(meetingId, root = DEFAULT_ROOT) {
  const events = readEvents(meetingId, root);
  const chain = verifyChain(events);
  const pending = chain.ok ? unsettledTurns(events) : unsettledTurns(events.slice(0, chain.index));
  const pendingById = new Map(pending.map(turn => [turn.turnId, turn.member]));
  const drafts = [];
  const dir = draftsDir(meetingId, root);
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (d && pendingById.has(d.turnId) && pendingById.get(d.turnId) === d.member && (d.text || d.content)) drafts.push(d);
      } catch { /* 坏草稿忽略，不阻塞恢复 */ }
    }
  }
  const lastSeq = chain.ok ? (events.length ? Number(events[events.length - 1].seq) : 0) : chain.seq;
  return {
    meetingId,
    chainOk: chain.ok,
    brokenAt: chain.ok ? null : { seq: chain.seq, index: chain.index, reason: chain.reason, detail: chain.detail },
    lastSeq,
    replayCount: chain.ok ? events.length : chain.index,
    pendingTurns: pending,
    drafts,
    needsUserConfirm: !chain.ok || pending.length > 0,
  };
}
