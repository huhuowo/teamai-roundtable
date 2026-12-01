// 上下文工作区接线测试（模块级）。agentB验收场景：派发后删原资料 → 另起进程 → 换验收人 → 同内容同哈希；更新上下文后下次读新版。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { applyTaskEvent, prepareTaskDelivery, contextSnapshotDir } = await import(pathToFileURL(path.join(MAIN, 'meeting-tasks.mjs')));
const { saveContextSnapshot } = await import(pathToFileURL(path.join(MAIN, 'context-snapshot.mjs')));

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-flow-'));
const ws = path.join(base, 'ws'); const meetingsRoot = path.join(base, '.meetings'); const meetingId = 'm1';
fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ws, 'docs', 'spec.md'), '需求 v1\r\n');
fs.writeFileSync(path.join(ws, 'notes.txt'), '备注\n');
const members = ['agentB', 'agentD', 'agentC', 'agentA'];
let pass = 0; const ok = async (n, f) => { await f(); pass++; console.log('PASS', n); };

// 模拟 server.freezeTaskContext 的核心：读源文件 → 存快照 → 写引用
async function freeze(task) {
  const files = task.contextFiles.map(rel => ({ relativePath: rel, bytes: fs.readFileSync(path.join(ws, ...rel.split('/'))) }));
  const ref = await saveContextSnapshot(contextSnapshotDir(meetingsRoot, meetingId), files);
  return { ...task, context: { ...ref, frozenAt: 'x' } };
}

let task = applyTaskEvent(null, { action: 'create', id: 't1', title: 'T', criteria: 'C',
  assignment: { executor: 'agentB', reviewer: 'agentD' }, contextFiles: ['docs\\spec.md', 'notes.txt'] }, members);

await ok('1 新建卡：上下文路径规范化，未冻结时拒绝派发', async () => {
  assert.deepEqual(task.contextFiles, ['docs/spec.md', 'notes.txt']);
  assert.equal(task.context, null);
  await assert.rejects(prepareTaskDelivery(task, { meetingsRoot, meetingId }), /尚未冻结/);
});

let hash1;
await ok('2 冻结后派发：交付里带全文和逐文件哈希，CRLF 保留', async () => {
  task = await freeze(task);
  const d = await prepareTaskDelivery(task, { meetingsRoot, meetingId });
  hash1 = d.context.bundleHash;
  assert.equal(d.context.files.find(f => f.relativePath === 'docs/spec.md').text, '需求 v1\r\n');
  assert.ok(d.context.files.every(f => /^[a-f0-9]{64}$/.test(f.sha256)));
});

await ok('3 删原资料 + 另起进程 + 换验收人：仍是同一份内容、同一哈希', async () => {
  fs.rmSync(path.join(ws, 'docs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'notes.txt'));
  task = applyTaskEvent(task, { action: 'assign', id: 't1', revision: task.revision, assignment: { executor: 'agentB', reviewer: 'agentC' } }, members);
  assert.equal(task.context.bundleHash, hash1);
  const script = `import { pathToFileURL } from 'node:url';
    const { prepareTaskDelivery } = await import(pathToFileURL(${JSON.stringify(path.join(MAIN, 'meeting-tasks.mjs'))}));
    const task = JSON.parse(process.argv[1]);
    const d = await prepareTaskDelivery({ ...task, status: 'review' }, { meetingsRoot: ${JSON.stringify(meetingsRoot)}, meetingId: 'm1' });
    console.log(JSON.stringify({ role: d.role, recipient: d.recipient, hash: d.context.bundleHash, text: d.context.files[0].text }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(task)], { encoding: 'utf8' }));
  assert.deepEqual(out, { role: 'reviewer', recipient: 'agentC', hash: hash1, text: '需求 v1\r\n' });
});

await ok('4 篡改快照文件：派发报完整性错误，不静默放行', async () => {
  const file = path.join(contextSnapshotDir(meetingsRoot, meetingId), hash1 + '.json');
  const saved = fs.readFileSync(file, 'utf8');
  const j = JSON.parse(saved); j.entries[0].contentBase64 = Buffer.from('偷换\r\n').toString('base64');
  fs.writeFileSync(file, JSON.stringify(j));
  await assert.rejects(prepareTaskDelivery(task, { meetingsRoot, meetingId }), /完整性/);
  fs.writeFileSync(file, saved);
});

await ok('5 更新上下文：仅待提交/已退回可用，旧快照进历史，下次冻结读到新版', async () => {
  fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'docs', 'spec.md'), '需求 v2\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), '备注\n');
  assert.throws(() => applyTaskEvent({ ...task, status: 'review' }, { action: 'refresh_context', id: 't1', revision: task.revision }, members));
  task = applyTaskEvent(task, { action: 'refresh_context', id: 't1', revision: task.revision }, members);
  assert.equal(task.context, null);
  assert.deepEqual(task.contextHistory.map(c => c.bundleHash), [hash1]);
  task = await freeze(task);
  const d = await prepareTaskDelivery(task, { meetingsRoot, meetingId });
  assert.notEqual(d.context.bundleHash, hash1);
  assert.equal(d.context.files.find(f => f.relativePath === 'docs/spec.md').text, '需求 v2\n');
});

await ok('6 旧卡（无 contextFiles）照常派发，交付里不带 context', async () => {
  const old = applyTaskEvent(null, { action: 'create', id: 't2', title: 'T', criteria: 'C', assignment: { executor: 'agentD', reviewer: 'agentB' } }, members);
  const d = await prepareTaskDelivery(old, { meetingsRoot, meetingId });
  assert.equal(d.context, undefined);
  assert.throws(() => applyTaskEvent(null, { action: 'create', id: 't3', title: 'T', criteria: 'C', assignment: { executor: 'agentD', reviewer: 'agentB' },
    contextFiles: Array.from({ length: 21 }, (_, i) => `f${i}.txt`) }, members), /20/);
});

fs.rmSync(base, { recursive: true, force: true });
console.log(`context-flow: ${pass}/6 PASS`);
