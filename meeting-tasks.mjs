import path from 'node:path';
import { listMaterials } from './materials.mjs';
import { loadContextSnapshot } from './context-snapshot.mjs';

// 上下文快照目录：每场会议一个，避免跨场清理误删（agentD 2026-11-30 提醒）
export const contextSnapshotDir = (meetingsRoot, meetingId) => path.join(meetingsRoot, meetingId, 'context-snapshots');

const evidenceKeys = ['changes', 'verification', 'entry', 'risks'];
function structuredEvidence(value) {
  return value && evidenceKeys.every(key => typeof value[key] === 'string' &&
    value[key].trim() && value[key].length <= 1600);
}

export function applyTaskEvent(task, event, memberIds, { replay = false } = {}) {
  const { action, actor } = event;
  if (action === 'create' || action === 'assign') {
    const { executor, reviewer } = event.assignment ?? {};
    if (!memberIds.includes(executor) || !memberIds.includes(reviewer) || executor === reviewer) {
      throw new Error('Invalid executor or reviewer');
    }
    const assignment = { executor, reviewer };
    if (action === 'create') {
      if (task || !event.title?.trim() || !event.criteria?.trim()) throw new Error('Invalid task');
      const writablePaths = normalizeWritablePaths(event.writablePaths);
      const hardChecks = normalizeHardChecks(event.hardChecks, writablePaths, event.stageWrites === true);
      return { id: event.id, title: event.title, criteria: event.criteria, assignment,
        writablePaths, ...(hardChecks.length ? { hardChecks } : {}),
        contextFiles: normalizeContextFiles(event.contextFiles), context: null,
        autoReview: event.autoReview === true,
        stageWrites: event.stageWrites === true,
        status: 'assigned', revision: 1, dispatchId: 1, evidence: null, review: null };
    }
    checkRevision(task, event);
    if (executor !== task.assignment.executor) {
      return { ...task, assignment, status: 'assigned', evidence: null, review: null, staging: null,
        dispatchId: task.revision + 1, revision: task.revision + 1, userAction: null,
        ...(task.hardChecks?.length ? { hardCheckResults: [] } : {}) };
    }
    return { ...task, assignment, revision: task.revision + 1, dispatchId: currentDispatchId(task) };
  }
  if (action === 'submit' && task && actor === task.assignment.executor &&
      ['assigned', 'returned'].includes(task.status)) {
    if (!structuredEvidence(event.evidence) && !(replay && typeof event.evidence === 'string' && event.evidence.trim())) {
      throw new Error('交付须填写变动摘要、验证输出、入口和风险，每项不超过 1600 字');
    }
    if (event.dispatchId !== currentDispatchId(task)) throw new Error('Unavailable task dispatch');
    if (task.stageWrites && task.writablePaths.length && !event.staging) throw new Error('暂存任务缺少运行器登记的改动清单');
    return { ...task, revision: task.revision + 1, dispatchId: currentDispatchId(task),
      status: 'review', evidence: event.evidence, review: null, staging: event.staging ?? null,
      ...(task.hardChecks?.length ? { hardCheckResults: event.hardCheckResults ?? [] } : {}) };
  }
  if (action === 'await_user' && task && actor === task.assignment.executor &&
      ['assigned', 'returned'].includes(task.status) && event.dispatchId === currentDispatchId(task)) {
    checkRevision(task, event);
    return { ...task, revision: task.revision + 1, status: 'awaiting_user', userAction: event.userAction };
  }
  checkRevision(task, event);
  const next = { ...task, revision: task.revision + 1 };
  if (task.status === 'awaiting_user' && action === 'user_action_result') {
    const userAction = { ...task.userAction, result: event.result };
    if (event.result.state === 'verified' || event.result.state === 'reported') {
      return { ...next, status: 'assigned', dispatchId: next.revision, userAction };
    }
    return { ...next, userAction };
  }
  // 主持人「更新上下文」：只在待提交/已退回时清掉冻结快照，下次派发重新读取源文件
  if (action === 'refresh_context') {
    if (!['assigned', 'returned'].includes(task.status) || !task.contextFiles?.length) throw new Error('当前不能更新上下文');
    return { ...next, context: null, contextHistory: [...(task.contextHistory ?? []), ...(task.context ? [task.context] : [])] };
  }
  if (task.status === 'review' && actor === task.assignment.reviewer) {
    if (action === 'accept') {
      assertHardChecksPassed(task, event.hardCheckResults);
      const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : null;
      return { ...next, status: task.staging ? 'writeback_pending' : 'accepted', review: reason ? { actor, reason } : { actor },
        ...(task.hardChecks?.length ? { hardCheckResults: event.hardCheckResults } : {}) };
    }
    if (action === 'return' && event.reason?.trim()) {
      return { ...next, status: 'returned', reworkCount: (task.reworkCount ?? 0) + 1, dispatchId: next.revision, review: { actor, reason: event.reason.trim() },
        ...(event.hardCheckResults ? { hardCheckResults: event.hardCheckResults } : {}) };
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
  if (result?.status === 'awaiting_user') {
    const userAction = parseUserAction(result.userAction);
    return userAction ? { action: 'await_user', id: task.id, actor: delivery.recipient,
      revision: task.revision, dispatchId: delivery.dispatchId, userAction } : null;
  }
  if (!result || result.status !== 'submitted' || !structuredEvidence(result.evidence)) return null;
  return { action: 'submit', id: task.id, actor: delivery.recipient,
    dispatchId: delivery.dispatchId, evidence: Object.fromEntries(evidenceKeys.map(key => [key, result.evidence[key].trim()])) };
}

function parseUserAction(value) {
  if (typeof value?.instruction !== 'string' || !value.instruction.trim() || value.instruction.length > 1500) return null;
  const instruction = value.instruction.trim();
  const check = value.verification;
  if (check === undefined) return { instruction };
  if (check?.kind !== 'github_main' || typeof check.owner !== 'string' ||
      !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(check.owner) || typeof check.repo !== 'string' ||
      !/^[a-z\d_.-]{1,100}$/i.test(check.repo) || check.repo === '.' || check.repo === '..' ||
      typeof check.commit !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(check.commit)) return null;
  return { instruction, verification: { kind: check.kind, owner: check.owner, repo: check.repo,
    commit: check.commit.toLowerCase() } };
}

export async function verifyUserAction(check) {
  if (!check) return { state: 'reported', message: '用户已确认操作完成，尚无自动核对结果。' };
  const url = new URL('https://api.github.com');
  url.pathname = ['/repos', check.owner, check.repo, 'git', 'ref', 'heads', 'main'].join('/');
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/vnd.github+json' } });
    if (!response.ok) return { state: 'blocked', message: '暂未读到公开的 main 分支（HTTP ' + response.status + '）。' };
    const sha = (await response.json()).object?.sha?.toLowerCase();
    if (sha === check.commit) return { state: 'verified', message: 'GitHub main 已核对：' + sha };
    return { state: 'blocked', message: 'GitHub main 当前提交与目标不一致：' + (sha || '未返回提交号') };
  } catch {
    return { state: 'blocked', message: '暂时无法连接 GitHub 核对 main，可以稍后重试。' };
  }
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
    ...(task.userAction?.result ? { userAction: task.userAction } : {}),
    ...(task.hardChecks?.length ? { hardChecks: task.hardChecks, hardCheckResults: task.hardCheckResults ?? [] } : {}),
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

function normalizeHardChecks(checks, writablePaths, stagingEnabled) {
  if (checks === undefined || (Array.isArray(checks) && checks.length === 0)) return [];
  if (!Array.isArray(checks) || checks.length > 20 || !stagingEnabled) {
    throw new Error('硬门禁需要开启暂存写入，每张卡最多设置 20 项。');
  }
  const allowed = new Map(writablePaths.map(rel => [rel.toLowerCase(), rel]));
  const seen = new Set();
  return checks.map(check => {
    if (check?.kind !== 'staged_sha256' || typeof check.path !== 'string' ||
        typeof check.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(check.sha256)) {
      throw new Error('硬门禁需要填写完整的 SHA-256 和暂存文件路径。');
    }
    const [rel] = normalizeWritablePaths([check.path]);
    const key = rel.toLowerCase();
    if (!allowed.has(key) || seen.has(key)) throw new Error('硬门禁文件必须在可写清单中，每个文件只能指定一次。');
    seen.add(key);
    return { kind: check.kind, path: allowed.get(key), sha256: check.sha256.toLowerCase() };
  });
}

export function evaluateHardChecks(task, changes = null) {
  const byPath = new Map((changes ?? []).map(change => [change.rel.replace(/\\/g, '/').toLowerCase(), change]));
  return (task?.hardChecks ?? []).map(check => {
    const file = byPath.get(check.path.toLowerCase());
    const actual = file?.after ?? null;
    return { path: check.path, expected: check.sha256, actual,
      status: !file ? 'pending' : actual === check.sha256 ? 'pass' : 'fail' };
  });
}

export function assertHardChecksPassed(task, results) {
  if (!task?.hardChecks?.length) return;
  if (!Array.isArray(results) || results.length !== task.hardChecks.length ||
      task.hardChecks.some((check, i) => results[i]?.path !== check.path ||
        results[i]?.expected !== check.sha256 || results[i]?.actual !== check.sha256 || results[i]?.status !== 'pass')) {
    throw new Error('硬门禁未全部通过，无法通过验收或写回。');
  }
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
