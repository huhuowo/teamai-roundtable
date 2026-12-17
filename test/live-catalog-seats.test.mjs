import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-live-catalog-'));
const cfgPath = path.join(root, 'roundtable.config.json');
const fakeDshJs = path.join(root, 'fake-dsh.mjs');
const fakeCreds = path.join(root, '.credentials.yaml');

await fs.writeFile(fakeDshJs, `
  console.log(JSON.stringify({ type: 'session', sessionId: 'dsh-' + Math.random().toString(36).slice(2, 8) }));
  console.log(JSON.stringify({ type: 'final', text: 'ok-perm=' + (process.env.DSH_PERMISSION_MODE || '') }));
`);
await fs.writeFile(fakeCreds, 'DEEPSEEK_API_KEY: fake-ds\nRELAY_TEST_ENV: dummy-not-secret\n', 'utf8');

await fs.writeFile(cfgPath, JSON.stringify({
  sharedDir: null,
  minutesDir: path.join(root, 'minutes'),
  piProviders: {},
  codexProviders: {},
  members: [
    { id: '席1', runner: 'dsh', nodeBin: process.execPath, bin: fakeDshJs, credentialsFile: fakeCreds, defaultModel: 'deepseek-flash' },
    { id: '席2', runner: 'dsh', nodeBin: process.execPath, bin: fakeDshJs, credentialsFile: fakeCreds, defaultModel: 'deepseek-flash' },
    { id: '席3', runner: 'dsh', nodeBin: process.execPath, bin: fakeDshJs, credentialsFile: fakeCreds, defaultModel: 'deepseek-flash' },
    { id: '席4', runner: 'dsh', nodeBin: process.execPath, bin: fakeDshJs, credentialsFile: fakeCreds, defaultModel: 'deepseek-flash' },
  ],
}, null, 2), 'utf8');

const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const child = spawn(process.execPath, [
  server, '--port', '0', '--data', root, '--no-open', '--no-auto-exit',
], {
  windowsHide: true,
  env: { ...process.env, ROUNDTABLE_CONFIG: cfgPath, RELAY_TEST_ENV: 'dummy-not-secret' },
});
const closed = once(child, 'close');
let stderr = '';
child.stderr.on('data', (c) => { stderr += c.toString(); });

try {
  const origin = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('server did not start: ' + stderr)), 5000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const addr = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (addr) { clearTimeout(timer); resolve(addr); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${stderr}`)); });
  });

  async function api(route, { method = 'GET', body, expected = 200 } = {}) {
    const opts = { method, signal: AbortSignal.timeout(4000) };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(origin + route, opts);
    const data = await res.json();
    assert.equal(res.status, expected, `${method} ${route}: ${JSON.stringify(data)}`);
    return data;
  }

  // 1. 拒绝写入明文 apiKey
  await api('/api/catalog/providers', {
    method: 'POST',
    body: { kind: 'piProviders', id: 'bad', baseURL: 'https://api.example.com/v1', apiKey: 'dummy' },
    expected: 400,
  });

  // 2. 实时登记 piProviders 与 codexProviders 渠道（仅记环境变量名，且不回传真实值）
  const stProv = await api('/api/catalog/providers', {
    method: 'POST',
    body: {
      kind: 'piProviders',
      id: 'relay6',
      displayName: '测试中转6',
      baseURL: 'https://relay6.example.com/v1',
      apiKeyEnv: 'RELAY_TEST_ENV',
      models: ['deepseek-relay-6'],
    },
  });
  assert.equal(stProv.catalog.piProviders.length, 1);
  assert.equal(stProv.catalog.piProviders[0].hasEnvKey, true);
  assert.ok(!JSON.stringify(stProv).includes('dummy-not-secret'), 'must never leak env value to browser');

  // 3. 实时添加第 5、6 席位（自动继承同 runner 的 nodeBin/bin/credentialsFile，且中转席自动硬隔离）
  const st5 = await api('/api/catalog/members', {
    method: 'POST',
    body: { id: '席5·中转', runner: 'dsh', piProvider: 'relay6', defaultModel: 'deepseek-relay-6', sandboxMode: 'danger-full-access' },
    expected: 201,
  });
  assert.equal(st5.members['席5·中转'].isThirdPartyRelay, true);
  assert.equal(st5.members['席5·中转'].sandboxMode, 'read-only');

  const st6 = await api('/api/catalog/members', {
    method: 'POST',
    body: { id: '席6·中转', runner: 'dsh', piProvider: 'relay6', defaultModel: 'deepseek-relay-6', sandboxMode: 'workspace-write' },
    expected: 201,
  });
  assert.equal(Object.keys(st6.members).length, 6);
  assert.equal(st6.meeting.activeMembers.length, 6);
  assert.equal(st6.members['席6·中转'].sandboxMode, 'workspace-write');

  // 4. 被席位引用的渠道禁止直接删除（409）
  await api('/api/catalog/providers/piProviders/relay6', { method: 'DELETE', expected: 409 });

  // 5. 6 席真实子进程并发齐答验证（且核验第 5/6 席实际收到 read-only / workspace-write 沙盒！）
  await api('/api/user/message', { method: 'POST', body: { text: '6人齐答测试' } });
  await api('/api/turn/parallel', { method: 'POST', body: {}, expected: 202 });
  const deadline = Date.now() + 12000;
  let doneState = null;
  while (Date.now() < deadline) {
    const s = await api('/api/state');
    const replies = s.meeting.messages.filter((m) => m.speaker && m.speaker.startsWith('席'));
    if (!s.chatBusy && replies.length >= 6) {
      doneState = s;
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(doneState, '6-seat parallel round did not finish in time');
  const bySpeaker = Object.fromEntries(doneState.meeting.messages.filter((m) => m.speaker?.startsWith('席')).map((m) => [m.speaker, m.text]));
  assert.equal(Object.keys(bySpeaker).length, 6);
  assert.equal(bySpeaker['席1'], 'ok-perm=danger-full-access');
  assert.equal(bySpeaker['席5·中转'], 'ok-perm=read-only');
  assert.equal(bySpeaker['席6·中转'], 'ok-perm=workspace-write');

  // 6. 移除第 5、6 席位后再删除渠道
  await api(`/api/catalog/members/${encodeURIComponent('席5·中转')}`, { method: 'DELETE' });
  await api(`/api/catalog/members/${encodeURIComponent('席6·中转')}`, { method: 'DELETE' });
  const stFinal = await api('/api/catalog/providers/piProviders/relay6', { method: 'DELETE' });
  assert.equal(Object.keys(stFinal.members).length, 4);
  assert.equal(stFinal.catalog.piProviders.length, 0);
  assert.ok(stFinal.meeting.messages.some((m) => m.speaker === '席6·中转'));

  console.log('PASS live-catalog-seats (reject plaintext key, live 6-seat parallel round with hard sandbox, 409 guard, clean delete)');
} finally {
  child.kill();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
