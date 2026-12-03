import assert from 'node:assert/strict';
import { decisionRequest } from '../decision-request.mjs';

const msg = { speaker: 'agentA', mode: 'sequential', text: '请你拍板：先修哪一处？\nA. 先修顶部\nB. 先修输入框' };
assert.deepEqual(decisionRequest(msg), { question: '先修哪一处？', options: ['先修顶部', '先修输入框'] });
for (const text of ['举例：\nA. 甲\nB. 乙', '```text\n' + msg.text, '> ' + msg.text,
  msg.text + '\n后面还有正文', msg.text.replace('B.', 'C.'), msg.text.replace('先修输入框', '先修顶部')]) {
  assert.equal(decisionRequest({ ...msg, text }), null);
}
assert.equal(decisionRequest({ ...msg, speaker: '用户' }), null);
console.log('PASS explicit decision request and ordinary discussion');
