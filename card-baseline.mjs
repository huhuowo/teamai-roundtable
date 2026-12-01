#!/usr/bin/env node
/**
 * card-baseline.mjs（v3.1 起随圆桌代码一起发布；原件在共享工具目录）
 * 派工基线：按任务卡「可写范围」在启动执行人之前拍快照，执行后比对，产出人可读的变更证据。
 *
 * 设计边界（2026-11-30 agentD，采纳agentB的反对意见）：
 * - 基线只在启动前拍才有意义；事后补拍会把已改过的文件当原样，本工具不提供「事后补拍」。
 * - 比对结果只是证据，不是放行票。hash 一致只说明「范围内的文件没有可见变化」，
 *   不覆盖范围外写入、新建文件、外部副作用（发消息、调接口）。因此报告里
 *   永远带 scopeCoverage 与 unlockable:false，禁止被上层当成「可以安全重派」。
 * - 只读扫描：不写目标目录，只写自己的快照目录。
 * - 按「派工回合」存快照，不按卡号：换执行人后 workspaceRoot 会变，同号覆盖会张冠李戴。
 * - 路径校验走 realpath：junction / 符号链接指向根目录外一律拒绝，不能只看字符串前缀。
 *
 * 用法：
 *   node card-baseline.mjs snap --card <cardId> --turn <turnId> --workspace-root <目录> --paths "a.md,sub/b.js" [--out <目录>]
 *   node card-baseline.mjs diff --card <cardId> --turn <turnId> [--out <目录>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const mode = argv[0];
const opt = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const cardId = opt('card');
const roundId = opt('turn') || opt('round'); // 传 turnId；--round 是旧名兼容
if (!mode || !cardId || !roundId) {
  console.error('用法: node card-baseline.mjs <snap|diff> --card <cardId> --turn <turnId> [--workspace-root <目录>] [--paths "a,b"] [--out <目录>]');
  process.exit(2);
}
for (const [label, value] of [['cardId', cardId], ['roundId', roundId]]) {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    console.error(`${label} 只允许字母数字点横线下划线`);
    process.exit(2);
  }
}

// v3.1 随圆桌一起发布：--out 由服务端传入（.meetings/<会议>/baselines）；单独使用时默认写到当前目录下 _baselines
const outDir = path.resolve(opt('out', '_baselines'));
const key = `${cardId}__${roundId}`;
const snapFile = path.join(outDir, `${key}.json`);

function hashFile(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// realpath 校验：链接目标必须仍在根目录内，否则拒绝（防 junction / 符号链接逃逸）
// 目标不存在时，回溯到最近的已存在祖先再核 —— 否则 link/new.txt 会以「普通缺失」混过去。
function probeWithin(rootReal, rel) {
  const abs = path.resolve(rootReal, rel);
  // 逐级检查已存在的路径前缀，任何一个前缀的 realpath 出根都算逃逸
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      const real = fs.realpathSync.native(cur);
      const inside = real === rootReal || real.startsWith(rootReal + path.sep) || real === abs;
      return { abs, exists: cur === abs, anchor: cur, real, escaped: !inside };
    }
    const parent = path.dirname(cur);
    if (parent === cur) return { abs, exists: false, anchor: null, real: null, escaped: true };
    cur = parent;
  }
}

function scan(root, relPaths) {
  const rootReal = fs.realpathSync.native(path.resolve(root));
  const files = {};
  const missing = [];
  const rejected = [];
  for (const rel of relPaths) {
    const r = probeWithin(rootReal, rel);
    if (r.escaped) { rejected.push({ path: rel, reason: 'realpath_escapes_root', anchor: r.anchor }); continue; }
    if (!r.exists || !fs.statSync(r.abs).isFile()) { missing.push({ path: rel, anchor: r.anchor }); continue; }
    const st = fs.statSync(r.abs);
    files[rel] = { sha256: hashFile(r.abs), size: st.size, mtimeMs: Math.round(st.mtimeMs), realPath: r.real };
  }
  return { rootReal, files, missing, rejected };
}

if (mode === 'snap') {
  const root = opt('workspace-root');
  const relPaths = (opt('paths', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!root || relPaths.length === 0) {
    console.error('snap 需要 --workspace-root 和 --paths');
    process.exit(2);
  }
  if (fs.existsSync(snapFile)) {
    console.error(`拒绝覆盖已存在基线: ${snapFile}（基线只能拍一次，事后补拍会把已改文件当原样）`);
    process.exit(3);
  }
  let scanned;
  try {
    scanned = scan(root, relPaths);
  } catch (e) {
    console.error(`基线失败: ${e.message}`);
    process.exit(5);
  }
  if (scanned.rejected.length > 0) {
    console.error(`拒绝采集，路径指向根目录外: ${JSON.stringify(scanned.rejected)}`);
    process.exit(6);
  }
  const payload = {
    cardId,
    turnId: roundId,
    capturedAtScoped: new Date().toISOString(),
    phase: 'before_dispatch',
    workspaceRoot: scanned.rootReal,
    scope: relPaths,
    files: scanned.files,
    missingAtBaseline: scanned.missing,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(snapFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, snapFile, turnId: roundId, captured: Object.keys(scanned.files).length, missing: scanned.missing }, null, 2));
  process.exit(0);
}

if (mode === 'diff') {
  if (!fs.existsSync(snapFile)) {
    console.error(`没有基线: ${snapFile}（不得事后补拍）`);
    process.exit(4);
  }
  const base = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  let scanned;
  try {
    scanned = scan(base.workspaceRoot, base.scope);
  } catch (e) {
    console.error(`比对失败: ${e.message}`);
    process.exit(5);
  }
  const changes = [];
  for (const rel of base.scope) {
    const b = base.files[rel];
    const n = scanned.files[rel];
    const rej = scanned.rejected.find((x) => x.path === rel);
    if (rej) changes.push({ path: rel, kind: 'rejected_path', reason: rej.reason });
    else if (!b && n) changes.push({ path: rel, kind: 'created_after_baseline', size: n.size });
    else if (b && !n) changes.push({ path: rel, kind: 'disappeared', size: b.size });
    else if (b && n) {
      if (b.sha256 !== n.sha256) changes.push({ path: rel, kind: 'modified', sizeBefore: b.size, sizeAfter: n.size });
      else if (b.mtimeMs !== n.mtimeMs) changes.push({ path: rel, kind: 'touched_same_hash', size: n.size });
    }
  }
  const report = {
    cardId,
    roundId,
    workspaceRoot: base.workspaceRoot,
    baselineAt: base.capturedAtScoped,
    checkedAt: new Date().toISOString(),
    scope: base.scope,
    changes,
    unchanged: base.scope.filter((r) => !changes.some((c) => c.path === r)),
    missingNow: scanned.missing,
    rejectedNow: scanned.rejected,
    scopeCoverage: 'declared_only',
    unlockable: false,
    note: '本报告只覆盖取景范围内的文件；hash 一致不构成重派依据。',
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(changes.length > 0 ? 1 : 0);
}

console.error('未知模式');
process.exit(2);
