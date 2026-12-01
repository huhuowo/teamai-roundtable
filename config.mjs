// 圆桌本机配置（agentA 2026-12-01，v3.1 配置外置）
// 所有本机路径、成员与 CLI 位置都从 roundtable.config.json 读；代码里不再写死任何盘符路径。
// 查找顺序：环境变量 ROUNDTABLE_CONFIG → 代码目录下 roundtable.config.json。
// 找不到配置文件时用空配置启动（只能看界面，成员不可用），并在启动日志里说明。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNERS = new Set(['codex', 'dsh', 'agy', 'claude']);

function resolveFrom(base, p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const expanded = p.replace(/^~(?=$|[\\/])/, os.homedir());
  return path.resolve(base, expanded);
}

export function loadConfig(file = process.env.ROUNDTABLE_CONFIG || path.join(CODE_DIR, 'roundtable.config.json')) {
  let raw = {};
  let source = null;
  if (fs.existsSync(file)) {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    source = file;
  }
  const base = source ? path.dirname(source) : CODE_DIR;
  const members = [];
  const seen = new Set();
  for (const m of Array.isArray(raw.members) ? raw.members : []) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) throw new Error('配置 members[].id 必填');
    if (seen.has(m.id)) throw new Error(`配置成员重复：${m.id}`);
    if (!RUNNERS.has(m.runner)) throw new Error(`成员 ${m.id} 的 runner 必须是 ${[...RUNNERS].join(' / ')}`);
    seen.add(m.id);
    members.push({
      ...m,
      workspace: resolveFrom(base, m.workspace),
      bin: resolveFrom(base, m.bin),
      nodeBin: resolveFrom(base, m.nodeBin),
      credentialsFile: resolveFrom(base, m.credentialsFile),
    });
  }
  return {
    source,
    sharedDir: resolveFrom(base, raw.sharedDir),
    minutesDir: resolveFrom(base, raw.minutesDir),
    stickerDir: resolveFrom(base, raw.stickerDir),
    baselineTool: resolveFrom(base, raw.baselineTool) || path.join(CODE_DIR, 'card-baseline.mjs'),
    members,
  };
}

export const CONFIG = loadConfig();
