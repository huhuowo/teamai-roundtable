import { isDeepStrictEqual } from 'node:util';
import { appendEvent, readEvents, verifyChain } from './eventlog.mjs';

function verificationEvents(meetingId, root) {
  const events = readEvents(meetingId, root);
  const chain = verifyChain(events);
  if (!chain.ok) throw new Error('无法记录核验：会议日志校验失败');
  return events;
}

export function requestClaimVerification(meetingId, snapshot, root) {
  const { taskId, claimId, version } = snapshot;
  if (!taskId || !claimId || !Number.isInteger(version) || version < 1) {
    throw new Error('核验请求缺少任务 ID、判断 ID 或有效版本');
  }
  const previous = verificationEvents(meetingId, root).find(event =>
    event.type === 'claim_verification_requested' && event.payload.taskId === taskId);
  if (previous) {
    if (previous.payload.claimId !== claimId || previous.payload.version !== version ||
        (snapshot.text && (previous.payload.text !== snapshot.text || previous.payload.member !== snapshot.member))) {
      throw new Error('该核验任务已绑定到另一条判断或版本');
    }
    return previous;
  }
  return appendEvent(meetingId, {
    type: 'claim_verification_requested',
    payload: { taskId, claimId, version, ...(snapshot.text ? {
      text: snapshot.text, messageId: snapshot.messageId, offset: snapshot.offset, member: snapshot.member,
    } : {}) },
  }, root);
}

export function claimHistory(meetingId, root) {
  const requests = new Map();
  const latest = new Map();
  for (const { type, payload } of verificationEvents(meetingId, root)) {
    if (type === 'claim_verification_requested') {
      requests.set(payload.taskId, { ...payload });
      if (!latest.has(payload.claimId)) latest.set(payload.claimId, payload);
    } else if (type === 'claim_revision') latest.set(payload.claimId, payload);
    else if (type === 'claim_verification_completed' && requests.has(payload.taskId)) {
      requests.get(payload.taskId).result = payload.result;
    }
  }
  return { requests: [...requests.values()], latest: [...latest.values()] };
}

// Transport metadata belongs outside result. The event timestamp records first acceptance.
export function recordClaimVerificationResult(meetingId, taskId, { result }, root) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('核验回报缺少结果内容');
  }
  const events = verificationEvents(meetingId, root);
  const requested = events.find(event =>
    event.type === 'claim_verification_requested' && event.payload.taskId === taskId);
  if (!requested) throw new Error('找不到该核验任务的发起记录');

  const { claimId, version } = requested.payload;
  const payload = { taskId, claimId, forVersion: version, result };
  const previous = events.find(event =>
    event.type === 'claim_verification_completed' && event.payload.taskId === taskId);
  if (previous) {
    if (!isDeepStrictEqual(previous.payload.result, result)) {
      throw new Error('该核验任务已有结果，重复回报的内容不一致');
    }
    return previous;
  }
  return appendEvent(meetingId, { type: 'claim_verification_completed', payload }, root);
}
