#!/usr/bin/env node
/**
 * 圆桌 v3.1（agentA 2026-11-30）：agentA席位子代理闸门，作为 Claude Code PreToolUse hook 运行。
 * 只在 runners.mjs 的agentA分支通过 --settings 挂载；平时一对一会话不受影响。
 *
 * 规则（用户 2026-11-30 圆桌原话）：
 *   - 每次发言最多 2 个子代理（按 RT_TURN_ID 计数，runners 每次发言生成新值）
 *   - 只用来查资料、读文件：subagent_type 必须是 roundtable-reader（工具仅 Read/Grep/Glob/WebSearch/WebFetch）
 *   - 不许后台跑（run_in_background），保证沿用单轮超时、随进程树一起被 taskkill
 * 拦截方式：exit 2 + stderr 说明，Claude Code 会把说明回给模型并拒绝该次调用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_SUBAGENTS_PER_TURN = 2;
export const READER_AGENT = 'roundtable-reader';

export function judge(input, count) {
  const tool = String(input?.tool_name || '');
  if (tool !== 'Agent' && tool !== 'Task') return { allow: true };
  const ti = input?.tool_input || {};
  if (ti.subagent_type !== READER_AGENT) {
    return { allow: false, reason: `圆桌内子代理只能用 subagent_type="${READER_AGENT}"（只读查资料/读文件）。` };
  }
  if (ti.run_in_background === true) {
    return { allow: false, reason: '圆桌内子代理不许后台运行，请去掉 run_in_background。' };
  }
  if (count >= MAX_SUBAGENTS_PER_TURN) {
    return { allow: false, reason: `本次发言子代理已用满 ${MAX_SUBAGENTS_PER_TURN} 个，剩下的请自己直接查。` };
  }
  return { allow: true, consume: true };
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* 无输入按空处理 */ }
  let input = {};
  try { input = JSON.parse(raw || '{}'); } catch { /* 解析失败按非子代理放行 */ }
  const turn = String(process.env.RT_TURN_ID || 'no-turn').replace(/[^\w.-]/g, '_');
  const dir = path.join(os.tmpdir(), 'roundtable-subagent-guard');
  fs.mkdirSync(dir, { recursive: true });
  const counter = path.join(dir, `${turn}.count`);
  let count = 0;
  try { count = Number(fs.readFileSync(counter, 'utf8')) || 0; } catch { /* 首次 */ }
  const r = judge(input, count);
  if (!r.allow) {
    process.stderr.write(r.reason);
    process.exit(2);
  }
  if (r.consume) fs.writeFileSync(counter, String(count + 1));
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
