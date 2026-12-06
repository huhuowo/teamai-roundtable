// 2026-12-06 agentC：agy 席位上下文占用取数。
// 分子 = transcript.jsonl 末条模型步骤的 input_tokens + cache_read_tokens；
// 分母 = 已知 Gemini 4/3/2.5 系列 1M 窗口，未知模型返回 null 并标 missing。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAgyContextUsage } from '../runners.mjs';

let failed = 0;
const check = (name, fn) => { try { fn(); console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } };

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-agy-ctx-'));
const writeTranscript = (sid, lines) => {
  const dir = path.join(tmpRoot, sid, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');
};

try {
  check('命中缓存时取末尾模型步骤 input_tokens + cache_read_tokens，跳过尾部坏行与非模型行', () => {
    writeTranscript('sess-1', [
      JSON.stringify({ step_index: 87, model: 'gemini-4-neon-medium', input_tokens: 58583, cache_read_tokens: 0 }),
      JSON.stringify({ step_index: 93, model: 'gemini-4-neon-medium', input_tokens: 2526, cache_read_tokens: 57958 }),
      JSON.stringify({ step_index: 94, source: 'user', content: 'hi' }),
      '{bad-json',
    ]);
    const res = readAgyContextUsage('sess-1', 'gemini-4-neon', tmpRoot);
    assert.deepEqual(res, { used: 60484, window: 1000000, source: 'session_log' });
  });

  check('未知模型分母返回 null 并标 missing，不猜分母', () => {
    writeTranscript('sess-2', [
      JSON.stringify({ step_index: 1, model: 'custom-unknown', input_tokens: 1200, cache_read_tokens: 800 }),
    ]);
    const res = readAgyContextUsage('sess-2', 'custom-unknown', tmpRoot);
    assert.deepEqual(res, { used: 2000, window: null, source: 'missing' });
  });

  check('不存在或非法 sessionId 返回 missing', () => {
    assert.deepEqual(readAgyContextUsage('not-exist', 'gemini-4-neon', tmpRoot), { used: null, window: null, source: 'missing' });
    assert.deepEqual(readAgyContextUsage('../escape', 'gemini-4-neon', tmpRoot), { used: null, window: null, source: 'missing' });
    assert.deepEqual(readAgyContextUsage('', 'gemini-4-neon', tmpRoot), { used: null, window: null, source: 'missing' });
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failed) process.exit(1);
