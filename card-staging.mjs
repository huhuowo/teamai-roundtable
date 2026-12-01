// 每卡暂存区（写入隔离，替代 git worktree；agentA 2026-11-30，隔离模块）
//
// 流程：派发 prepareStaging → 执行人只改暂存区 → 交付 diffStaging 出改动清单 → 验收通过 commitStaging 写回。
// 保证：
// - 验收前原文件一个字节不变（执行人改的是副本）。
// - 写回前逐个核对原文件当前哈希 = 派发时哈希（不存在的仍不存在）；任何一项对不上，动手前整批拒绝。
//   注意：这只防「哈希冲突」。核对通过后写到一半若遇 I/O 错误，仍可能半写——不是事务；
//   服务端据此把卡停在「写回待核对」交人处理（agentD 2026-11-30 校正）。
// - 路径只能是项目根内的相对路径；拒绝 ..、绝对路径，以及经目录联接/符号链接跳出根目录的路径。
// - 同一暂存区只能写回一次。
// 边界：运行器若仍是 danger-full-access，代理可以绕开暂存区直接写原文件；这层要靠降权，不归本模块管。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const MANIFEST = 'manifest.json';

function safeTarget(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new Error(`非法路径：${rel}`);
  const norm = path.normalize(rel);
  if (norm.split(/[\\/]/).includes('..')) throw new Error(`路径越界：${rel}`);
  const realRoot = fs.realpathSync(root);
  const abs = path.join(realRoot, norm);
  // 沿路径找到已存在的最深祖先，取真实路径，防联接跳出
  let probe = abs;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const realProbe = fs.realpathSync(probe);
  const inside = p => p === realRoot || p.startsWith(realRoot + path.sep);
  if (!inside(realProbe)) throw new Error(`经联接越界：${rel}`);
  return { abs, norm };
}

function readState(abs) {
  if (!fs.existsSync(abs)) return { existed: false, sha256: null, size: 0 };
  const st = fs.lstatSync(abs);
  if (!st.isFile()) throw new Error(`不是普通文件：${abs}`);
  const buf = fs.readFileSync(abs);
  return { existed: true, sha256: sha(buf), size: buf.length };
}

function atomicWrite(abs, buf) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.staging-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
}

export function prepareStaging({ cardId, root, writablePaths, stagingRoot }) {
  if (!/^[\w-][\w.-]*$/.test(cardId || '')) throw new Error('cardId 只允许字母数字 . _ -');
  const dir = path.join(stagingRoot, cardId);
  if (fs.existsSync(dir)) throw new Error(`暂存区已存在：${cardId}`);
  const entries = writablePaths.map(rel => {
    const { abs, norm } = safeTarget(root, rel);
    const state = readState(abs);
    const staged = path.join(dir, 'files', norm);
    // 新建类文件也先建好父目录，执行人才有地方写
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    if (state.existed) atomicWrite(staged, fs.readFileSync(abs));
    return { rel: norm, ...state };
  });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const manifest = { cardId, root: fs.realpathSync(root), createdAt: new Date().toISOString(), entries, committedAt: null };
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
  return { dir, filesDir: path.join(dir, 'files'), manifest };
}

const loadManifest = dir => JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));

export function diffStaging(dir) {
  const m = loadManifest(dir);
  return m.entries.map(e => {
    const { abs } = safeTarget(path.join(dir, 'files'), e.rel);
    const now = readState(abs);
    let kind = 'unchanged';
    if (e.existed && !now.existed) kind = 'deleted';
    else if (!e.existed && now.existed) kind = 'created';
    else if (e.existed && now.sha256 !== e.sha256) kind = 'modified';
    return { rel: e.rel, kind, before: e.sha256, after: now.sha256 };
  });
}

export function commitStaging(dir, { approvedChanges } = {}) {
  const m = loadManifest(dir);
  if (m.committedAt) return { ok: false, reason: 'already_committed', conflicts: [] };
  const changes = diffStaging(dir).filter(c => c.kind !== 'unchanged');
  if (approvedChanges !== undefined && JSON.stringify(changes) !== JSON.stringify(approvedChanges)) {
    return { ok: false, reason: 'staging_changed_after_review', conflicts: [] };
  }
  const stagedBytes = new Map();
  for (const c of changes) {
    if (c.kind === 'deleted') continue;
    const { abs } = safeTarget(path.join(dir, 'files'), c.rel);
    const bytes = fs.readFileSync(abs);
    if (sha(bytes) !== c.after) return { ok: false, reason: 'staging_changed_after_review', conflicts: [] };
    stagedBytes.set(c.rel, bytes);
  }
  // 先核对所有原文件。发现基线冲突时，在写入任何文件前返回。
  const conflicts = [];
  for (const c of changes) {
    const e = m.entries.find(x => x.rel === c.rel);
    const { abs } = safeTarget(m.root, c.rel);
    const cur = readState(abs);
    if (cur.existed !== e.existed || cur.sha256 !== e.sha256) conflicts.push({ rel: c.rel, expected: e.sha256, actual: cur.sha256 });
  }
  if (conflicts.length) return { ok: false, reason: 'original_changed', conflicts };
  for (const c of changes) {
    const { abs } = safeTarget(m.root, c.rel);
    if (c.kind === 'deleted') fs.rmSync(abs, { force: true });
    else atomicWrite(abs, stagedBytes.get(c.rel));
  }
  m.committedAt = new Date().toISOString();
  m.committed = changes;
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(m, null, 2));
  return { ok: true, changes };
}
