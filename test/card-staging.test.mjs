import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prepareStaging, diffStaging, commitStaging } from '../card-staging.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-test-'));
const root = path.join(base, 'project');
const stagingRoot = path.join(base, 'staging');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'A0\n');
fs.writeFileSync(path.join(root, 'b.txt'), 'B0\n');
fs.writeFileSync(path.join(root, 'del.txt'), 'D0\n');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
let pass = 0; const ok = (n, f) => { f(); pass++; console.log('PASS', n); };

ok('1 验收前原文件不变；diff 识别 修改/新建/删除/未改', () => {
  const s = prepareStaging({ cardId: 'c1', root, stagingRoot, writablePaths: ['src/a.txt', 'new/n.txt', 'del.txt', 'b.txt'] });
  fs.writeFileSync(path.join(s.filesDir, 'src', 'a.txt'), 'A1\r\n');
  fs.mkdirSync(path.join(s.filesDir, 'new'), { recursive: true });
  fs.writeFileSync(path.join(s.filesDir, 'new', 'n.txt'), 'N1\n');
  fs.rmSync(path.join(s.filesDir, 'del.txt'));
  assert.equal(read('src/a.txt'), 'A0\n');
  assert.ok(fs.existsSync(path.join(root, 'del.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'new')));
  const kinds = Object.fromEntries(diffStaging(s.dir).map(c => [c.rel.replace(/\\/g, '/'), c.kind]));
  assert.deepEqual(kinds, { 'src/a.txt': 'modified', 'new/n.txt': 'created', 'del.txt': 'deleted', 'b.txt': 'unchanged' });
});

ok('2 验收通过写回：字节一致（含 CRLF），删除生效，第二次写回被拒', () => {
  const dir = path.join(stagingRoot, 'c1');
  const r = commitStaging(dir);
  assert.equal(r.ok, true); assert.equal(r.changes.length, 3);
  assert.equal(read('src/a.txt'), 'A1\r\n');
  assert.equal(read('new/n.txt'), 'N1\n');
  assert.ok(!fs.existsSync(path.join(root, 'del.txt')));
  assert.equal(commitStaging(dir).reason, 'already_committed');
});

ok('3 期间有人改了原文件：整批拒绝，一个都不写', () => {
  const s = prepareStaging({ cardId: 'c2', root, stagingRoot, writablePaths: ['b.txt', 'src/a.txt'] });
  fs.writeFileSync(path.join(s.filesDir, 'b.txt'), 'B-card\n');
  fs.writeFileSync(path.join(s.filesDir, 'src', 'a.txt'), 'A-card\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'B-someone-else\n'); // 并发改动
  const r = commitStaging(s.dir);
  assert.equal(r.ok, false); assert.equal(r.reason, 'original_changed');
  assert.deepEqual(r.conflicts.map(c => c.rel), ['b.txt']);
  assert.equal(read('src/a.txt'), 'A1\r\n'); // 未冲突的那个也没写
  assert.equal(read('b.txt'), 'B-someone-else\n');
});

ok('4 派发时不存在的文件，期间被别人建了：拒绝', () => {
  const s = prepareStaging({ cardId: 'c3', root, stagingRoot, writablePaths: ['later.txt'] });
  fs.writeFileSync(path.join(s.filesDir, 'later.txt'), 'card\n');
  fs.writeFileSync(path.join(root, 'later.txt'), 'other\n');
  assert.equal(commitStaging(s.dir).reason, 'original_changed');
});

ok('5 路径越界全拒：..、绝对路径、盘符、非法 cardId、重复 cardId', () => {
  for (const bad of ['../x.txt', 'src/../../x.txt', path.join(base, 'x.txt'), 'C:x.txt']) {
    assert.throws(() => prepareStaging({ cardId: 'bad' + pass + Math.random().toString(36).slice(2, 6), root, stagingRoot, writablePaths: [bad] }));
  }
  assert.throws(() => prepareStaging({ cardId: '../evil', root, stagingRoot, writablePaths: ['b.txt'] }));
  assert.throws(() => prepareStaging({ cardId: 'c1', root, stagingRoot, writablePaths: ['b.txt'] }));
});

ok('6 Windows 目录联接跳出项目根：拒绝', () => {
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  const link = path.join(root, 'jx');
  if (process.platform === 'win32') execSync(`cmd /c mklink /J "${link}" "${outside}"`, { stdio: 'ignore' });
  else fs.symlinkSync(outside, link);
  assert.throws(() => prepareStaging({ cardId: 'cj', root, stagingRoot, writablePaths: ['jx/evil.txt'] }), /联接越界/);
});

fs.rmSync(base, { recursive: true, force: true });
console.log(`card-staging: ${pass}/6 PASS`);
