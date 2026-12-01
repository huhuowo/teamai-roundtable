import path from 'node:path';
import { listMaterials } from './materials.mjs';
import { loadContextSnapshot } from './context-snapshot.mjs';

// 上下文快照目录：每场会议一个，避免跨场清理误删（agentD 2026-11-30 提醒）
export const contextSnapshotDir = (meetingsRoot, meetingId) => path.join(meetingsRoot, meetingId, 'context-snapshots');

export function applyTaskEvent(task, event, memberIds) {
  const { action, actor } = event;
  if (action === 'create' || action === 'assign') {
    const { executor, reviewer } = event.assignment ?? {};
    if (!memberIds.includes(executor) || !memberIds.includes(reviewer) || executor === reviewer) {
      throw new Error('Invalid executor or reviewer');
    }
    const assignment = { executor, reviewer };
    if (action === 'create') {
      if (task || !event.title?.trim() || !event.criteria?.trim()) throw new Error('Invalid task');
      return { id: event.id, title: event.title, criteria: event.criteria, assignment,
        writablePaths: normalizeWritablePaths(event.writablePaths),
        contextFiles: normalizeContextFiles(event.contextFiles), context: null,
        autoReview: event.autoReview === true,
        stageWrites: event.stageWrites === true,
        status: 'assigned', revision: 1, dispatchId: 1, evidence: null, review: null };
    }
    checkRevision(task, event);
    if (executor !== task.assignment.executor) {
      return { ...task, assignment, status: 'assigned', evidence: null, review: null, staging: null,
        dispatchId: task.revision + 1, revision: task.revision + 1 };
    }
    return { ...task, assignment, revision: task.revision + 1, dispatchId: currentDispatchId(task) };
  }
  if (action === 'submit' && task && actor === task.assignment.executor &&
      ['assigned', 'returned'].includes(task.status) && event.evidence?.trim()) {
    if (event.dispatchId !== currentDispatchId(task)) throw new Error('Unavailable task dispatch');
    if (task.stageWrites && task.writablePaths.length && !event.staging) throw new Error('暂存任务缺少运行器登记的改动清单');
    return { ...task, revision: task.revision + 1, dispatchId: currentDispatchId(task),
      status: 'review', evidence: event.evidence, review: null, staging: event.staging ?? null };
  }
  checkRevision(task, event);
  const next = { ...task, revision: task.revision + 1 };
  // 主持人「更新上下文」：只在待提交/已退回时清掉冻结快照，下次派发重新读取源文件
  if (action === 'refresh_context') {
    if (!['assigned', 'returned'].includes(task.status) || !task.contextFiles?.length) throw new Error('当前不能更新上下文');
    return { ...next, context: null, contextHistory: [...(task.contextHistory ?? []), ...(task.context ? [task.context] : [])] };
  }
  if (task.status === 'review' && actor === task.assignment.reviewer) {
    if (action === 'accept') {
      const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : null;
      return { ...next, status: task.staging ? 'writeback_pending' : 'accepted', review: reason ? { actor, reason } : { actor } };
    }
    if (action === 'return' && event.reason?.trim()) {
      return { ...next, status: 'returned', dispatchId: next.revision, review: { actor, reason: event.reason.trim() } };
    }
  }
  throw new Error('Invalid task transition');
}

export function extractStructuredJson(text, maxLength = 8000) {
  if (typeof text !== 'string' || !text.trim() || text.length > maxLength) return null;
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]?.trim()) candidates.push(fenceMatch[1].trim());
  // 若模型在 JSON 前后附带了说明文字，提取首个平衡的大括号对象
  const start = trimmed.indexOf('{');
  if (start !== -1) {
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inStr) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          candidates.push(trimmed.slice(start, i + 1));
          break;
        }
      }
    }
  }
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function taskSubmissionFromResult(task, delivery, text) {
  if (delivery.role !== 'executor' || task?.id !== delivery.taskId || task?.revision !== delivery.revision ||
      task.assignment.executor !== delivery.recipient || currentDispatchId(task) !== delivery.dispatchId ||
      !['assigned', 'returned'].includes(task.status)) return null;
  const result = extractStructuredJson(text, 8000);
  if (!result || result.status !== 'submitted' || typeof result.evidence !== 'string' ||
      !result.evidence.trim() || result.evidence.length > 4000) return null;
  return { action: 'submit', id: task.id, actor: delivery.recipient,
    dispatchId: delivery.dispatchId, evidence: result.evidence.trim() };
}

export function taskReviewFromResult(task, delivery, text) {
  if (delivery.role !== 'reviewer' || task?.id !== delivery.taskId || task?.revision !== delivery.revision ||
      task.assignment.reviewer !== delivery.recipient || task.status !== 'review') return null;
  const result = extractStructuredJson(text, 8000);
  if (!result || !['accept', 'return'].includes(result.decision)) return null;
  const reason = typeof result.reason === 'string' ? result.reason.trim() : '';
  if (reason.length > 2000) return null;
  if (result.decision === 'return' && !reason) return null;
  return {
    action: result.decision,
    id: task.id,
    actor: delivery.recipient,
    revision: task.revision,
    ...(reason ? { reason } : {}),
  };
}

export async function prepareTaskDelivery(task, { meetingsRoot, meetingId, workspaceRoot = null }) {
  if (!task?.id || !['assigned', 'returned', 'review'].includes(task.status)) return null;

  const role = task.status === 'review' ? 'reviewer' : 'executor';
  const materials = await listMaterials({ meetingsRoot, meetingId, taskId: task.id });
  // 冻结快照随卡交付：执行人与验收人读同一份，读不出或校验失败就不派发
  let context = null;
  if (task.contextFiles?.length) {
    if (!task.context) throw new Error('上下文尚未冻结，不能派发');
    const files = await loadContextSnapshot(contextSnapshotDir(meetingsRoot, meetingId), task.context);
    context = { snapshotId: task.context.snapshotId, bundleHash: task.context.bundleHash,
      files: files.map(({ relativePath, bytes }) => ({ relativePath,
        sha256: task.context.manifest.find(m => m.relativePath === relativePath)?.sha256, text: bytes.toString('utf8') })) };
  }
  return {
    taskId: task.id,
    role,
    recipient: task.assignment[role],
    revision: task.revision,
    dispatchId: currentDispatchId(task),
    title: task.title,
    criteria: task.criteria,
    writablePaths: normalizeWritablePaths(task.writablePaths),
    workspaceRoot,
    evidence: role === 'reviewer' ? task.evidence : null,
    returnReason: task.status === 'returned' ? task.review?.reason ?? null : null,
    materials: materials.map(({ filename, localPath }) => ({ filename, localPath })),
    ...(context ? { context } : {}),
  };
}

// 上下文文件沿用可写路径的校验，但单独限 20 项（快照模块上限）
export function normalizeContextFiles(paths) {
  const list = normalizeWritablePaths(paths);
  if (list.length > 20) throw new Error('上下文文件最多 20 项');
  return list;
}

export function normalizeWritablePaths(paths) {
  if (paths === undefined) return [];
  if (!Array.isArray(paths)) throw new Error('可写路径必须是相对文件路径列表');
  const unique = new Map();
  for (const value of paths) {
    if (typeof value !== 'string') throw new Error('可写路径必须是相对文件路径');
    const relative = value.trim().replace(/\\/g, '/');
    const segments = relative.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..' ||
      /[<>:"|?*,\u0000-\u001f]/.test(segment) || /[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment))) {
      throw new Error('可写路径必须指向工作区内的具体文件');
    }
    const key = relative.toLowerCase();
    if (!unique.has(key)) unique.set(key, relative);
  }
  return [...unique.values()];
}

function currentDispatchId(task) {
  return task.dispatchId ?? task.submissionRevision ?? task.revision;
}

function checkRevision(task, event) {
  if (!task || ['accepted', 'writeback_pending', 'writeback_conflict', 'writeback_unconfirmed'].includes(task.status) || task.revision !== event.revision) {
    throw new Error('Unavailable task revision');
  }
}

export function taskDeliveryStatus(events, delivery) {
  const attempts = events.filter(event => {
    const prior = event.payload?.task;
    return event.type === 'turn_start' && event.member === delivery.recipient &&
      prior?.taskId === delivery.taskId && prior.role === delivery.role &&
      (prior.role === 'executor' ? prior.dispatchId === delivery.dispatchId : prior.revision === delivery.revision);
  });
  const latest = attempts.at(-1);
  if (!latest) return { state: 'undispatched', writeActivityObserved: false };

  const history = events.filter(event => event.turnId === latest.turnId);
  const writeActivityObserved = history.some(event => event.type === 'tool_start' &&
    ['write', 'edit'].includes(event.payload?.kind));
  if (history.some(event => event.type === 'final')) return { state: 'completed', writeActivityObserved };
  const hasProcess = history.some(event => event.type === 'note' && event.payload?.kind === 'process' &&
    Number.isInteger(event.payload.pid) && event.payload.pid > 0);
  const confirmedStartFailure = history.some(event => event.type === 'error' && event.payload?.startFailed === true);
  if (hasProcess || writeActivityObserved || !confirmedStartFailure) {
    return { state: 'unconfirmed', writeActivityObserved, turnId: latest.turnId };
  }
  return { state: attempts.length === 1 ? 'start_failed' : 'retry_exhausted', writeActivityObserved };
}
