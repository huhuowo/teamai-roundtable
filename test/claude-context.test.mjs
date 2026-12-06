// 2026-12-06 agentA：Claude 席位上下文占用取数。
// 分子 = 本人最后一次请求 usage 的 input + cache_read + cache_creation；子代理不计。
// 分母 = result.modelUsage[本人型号].contextWindow。取不到给 null，不估算。
import assert from 'node:assert/strict';
import { claudeStreamToEvents } from '../runners.mjs';

const asst = (usage, parent = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [], usage } });
const u = (i, r, c) => ({ input_tokens: i, cache_read_input_tokens: r, cache_creation_input_tokens: c });
let failed = 0;
const check = (name, fn) => { try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } };

check('多次请求取最后一次，三项相加，不用 result 累计账单', () => {
  const st = { model: null, texts: [], tools: new Map() };
  claudeStreamToEvents({ type: 'system', subtype: 'init', model: 'claude-x' }, st);
  claudeStreamToEvents(asst(u(2, 15194, 10883)), st);
  claudeStreamToEvents(asst(u(2, 26077, 391)), st);
  claudeStreamToEvents({ type: 'result', usage: u(4, 41271, 11274), modelUsage: { 'claude-x': { contextWindow: 1000000 } } }, st);
  assert.deepEqual(st.context, { used: 26470, window: 1000000, source: 'cli_stream' });
});

check('子代理请求不覆盖本人占用；多型号时只认本人型号的窗口', () => {
  const st = { model: null, texts: [], tools: new Map() };
  claudeStreamToEvents({ type: 'system', subtype: 'init', model: 'claude-main' }, st);
  claudeStreamToEvents(asst(u(10, 5000, 0)), st);
  claudeStreamToEvents(asst(u(1, 900000, 0), 'toolu_sub'), st);
  claudeStreamToEvents({ type: 'result', usage: u(11, 905000, 0), modelUsage: { 'claude-sub': { contextWindow: 200000 }, 'claude-main': { contextWindow: 1000000 } } }, st);
  assert.deepEqual(st.context, { used: 5010, window: 1000000, source: 'cli_stream' });
});

check('没有 modelUsage 时窗口为 null、标 missing，不填假数', () => {
  const st = { model: 'claude-x', texts: [], tools: new Map() };
  claudeStreamToEvents(asst(u(3, 100, 0)), st);
  claudeStreamToEvents({ type: 'result', usage: u(3, 100, 0) }, st);
  assert.deepEqual(st.context, { used: 103, window: null, source: 'missing' });
});

if (failed) process.exit(1);
