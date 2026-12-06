import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverCatalogs, effortsOf } from '../model-discovery.mjs';
import { pendingDecisionFollowup } from '../decision-request.mjs';
import { meetingMetadata, restoreMeeting } from '../meeting-recovery.mjs';
import { appendEvent } from '../eventlog.mjs';

// 1. Claude (agentA) default 模型思考强度档位不锁死在 ['default']
const catalogs = discoverCatalogs();
const claudeDefaultEfforts = effortsOf(catalogs.claude, 'default');
assert.ok(claudeDefaultEfforts.includes('low'), 'claude default 应包含 low');
assert.ok(claudeDefaultEfforts.includes('medium'), 'claude default 应包含 medium');
assert.ok(claudeDefaultEfforts.includes('high'), 'claude default 应包含 high');
assert.ok(claudeDefaultEfforts.includes('max'), 'claude default 应包含 max');

// 2. 拍板事件：dismiss (followup=null) 不恢复续聊；customText 带 followup 正常恢复
const customEvents = [
  { seq: 1, type: 'decision_resolved', payload: { message: { id: 'custom-1', decisionResult: { customText: '走方案D' } }, followup: { steps: 1, untilDone: true } } },
];
assert.deepEqual(pendingDecisionFollowup(customEvents), { messageId: 'custom-1', steps: 1, untilDone: true });

const dismissedEvents = [
  { seq: 1, type: 'decision_resolved', payload: { message: { id: 'dismiss-1', decisionResult: { dismissed: true } }, followup: null } },
];
assert.equal(pendingDecisionFollowup(dismissedEvents), null);

// 3. summarySpeaker 元数据与事件恢复
const meta = meetingMetadata({
  id: 'm-ux-1',
  createdAt: '2026-12-06T04:30:00.000Z',
  week: '2026-W49',
  automaticTopic: '2026week49-第1次',
  topic: '测试收敛总结人',
  memberOrder: ['agentC', 'agentA'],
  activeMembers: ['agentC', 'agentA'],
  memberSettings: {},
  summarySpeaker: 'agentC',
});
assert.equal(meta.summarySpeaker, 'agentC');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-ux-'));
try {
  appendEvent('m-ux-1', { type: 'meeting_start', payload: { ...meta, summarySpeaker: null } }, tmpRoot);
  appendEvent('m-ux-1', { type: 'meeting_config', payload: { ...meta, summarySpeaker: 'agentA' } }, tmpRoot);
  const restored = restoreMeeting('m-ux-1', tmpRoot, { messages: [], tasks: [], sessions: {}, lastSeenIndex: {}, seenOwnIds: {}, lastSpokeTurn: {}, decisionConfirmations: [] });
  assert.equal(restored.summarySpeaker, 'agentA');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('PASS v3.2 UX upgrades (claude efforts, custom/dismiss decision, summarySpeaker recovery)');
