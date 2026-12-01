// 材料包并发保存回归（agentA 2026-11-30）。未加锁时：同名 12 路并发会互相覆盖、报 EPERM、index.json 丢条目与 taskId。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveMaterial, listMaterials } from '../materials.mjs';

const b64 = s => Buffer.from(s).toString('base64');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mat-race-'));
let pass = 0; const ok = async (n, f) => { await f(); pass++; console.log('PASS', n); };

await ok('1 同名 12 路并发：12 个文件、内容各不相同、无报错、索引 12 条', async () => {
  const res = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
    saveMaterial({ meetingsRoot: root, meetingId: 'meetA', filename: 'note.md', contentBase64: b64('c' + i), taskId: 'A' + i })));
  assert.equal(res.filter(r => r.status === 'rejected').length, 0);
  const dir = path.join(root, 'meetA', 'materials');
  const files = fs.readdirSync(dir).filter(f => f.startsWith('note'));
  assert.equal(files.length, 12);
  assert.equal(new Set(files.map(f => fs.readFileSync(path.join(dir, f), 'utf8'))).size, 12);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).length, 12);
});

await ok('2 不同名 12 路并发：taskId 元数据一条不丢', async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    saveMaterial({ meetingsRoot: root, meetingId: 'meetB', filename: `f${i}.md`, contentBase64: b64('x' + i), taskId: 'T' + i })));
  const listed = await listMaterials({ meetingsRoot: root, meetingId: 'meetB' });
  assert.equal(listed.length, 12);
  assert.equal(listed.filter(m => !m.taskId).length, 0);
});

await ok('3 一次失败不卡住队列：非法后缀报错后，后续保存照常', async () => {
  const bad = saveMaterial({ meetingsRoot: root, meetingId: 'meetC', filename: 'x.exe', contentBase64: b64('x') });
  const good = saveMaterial({ meetingsRoot: root, meetingId: 'meetC', filename: 'y.md', contentBase64: b64('y') });
  await assert.rejects(bad, /不支持的文件类型/);
  assert.equal((await good).storedName, 'y.md');
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`materials-race: ${pass}/3 PASS`);
