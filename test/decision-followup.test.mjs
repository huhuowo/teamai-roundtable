import assert from 'node:assert/strict';
import { pendingDecisionFollowup } from '../decision-request.mjs';

const decision = (seq, followup, id = 'm1') => ({
  seq, type: 'decision_resolved',
  payload: { message: { id }, ...(followup ? { followup } : {}) },
});
const turn = (seq) => ({ seq, type: 'turn_start' });

assert.deepEqual(
  pendingDecisionFollowup([decision(3, { steps: 2, untilDone: false })]),
  { messageId: 'm1', steps: 2, untilDone: false },
);
assert.equal(pendingDecisionFollowup([decision(3, { steps: 2 }), turn(4)]), null);
assert.deepEqual(
  pendingDecisionFollowup([decision(3, { steps: 2 }), turn(4), decision(7, { steps: 1, untilDone: true }, 'm2')]),
  { messageId: 'm2', steps: 1, untilDone: true },
);
assert.equal(pendingDecisionFollowup([decision(3, { steps: 2 }),
  { ...turn(4), payload: { task: { inboxId: 'background' } } }]).messageId, 'm1');
assert.equal(pendingDecisionFollowup([decision(3, null)]), null);
assert.equal(pendingDecisionFollowup([{ seq: 1, type: 'decision_resolved', payload: { message: { id: 'old' } } }]), null);
assert.equal(pendingDecisionFollowup([decision(3, { steps: 0 }, 'm3')]).steps, 1);
assert.equal(
  pendingDecisionFollowup([decision(3, { steps: 2 }), { seq: 4, type: 'meeting_resume' }]).messageId,
  'm1',
);
console.log('PASS decision followup survives restart and stops after a turn');
