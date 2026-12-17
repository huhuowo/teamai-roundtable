import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const roundtableDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'roundtable-relay-iso-'));

try {
  // 真实 DSH 子进程桩（经 node.exe 拉起，零 mock）
  const fakeDshJs = path.join(tmpRoot, 'fake-dsh.mjs');
  await fs.writeFile(fakeDshJs, `
    const out = {
      dshPerm: process.env.DSH_PERMISSION_MODE || null,
      hasOfficialDeepSeekKey: Boolean(process.env.DEEPSEEK_API_KEY),
      hasRelayKey: Boolean(process.env.TEST_RELAY_KEY),
      argv: process.argv.slice(2),
    };
    console.log(JSON.stringify({ type: 'session', sessionId: 'dsh-iso-1' }));
    console.log(JSON.stringify({ type: 'final', text: JSON.stringify(out) }));
  `);

  const fakeCreds = path.join(tmpRoot, '.credentials.yaml');
  await fs.writeFile(fakeCreds, 'DEEPSEEK_API_KEY: fake-official-ds-key\nTEST_RELAY_KEY: fake-relay-key\n', 'utf8');

  const relayWorkspace = path.join(tmpRoot, 'relay-ws');
  const sharedDir = path.join(tmpRoot, 'shared-dir');
  await fs.mkdir(relayWorkspace, { recursive: true });
  await fs.mkdir(sharedDir, { recursive: true });

  const fakeCodexPath = path.join(tmpRoot, 'fake-codex-bin.exe');
  await fs.writeFile(fakeCodexPath, 'placeholder');

  const cfgPath = path.join(tmpRoot, 'roundtable.config.json');
  await fs.writeFile(cfgPath, JSON.stringify({
    sharedDir,
    minutesDir: path.join(tmpRoot, 'minutes'),
    codexProviders: {
      relay1: {
        displayName: '测试中转 GPT',
        baseURL: 'https://relay.example.com/v1',
        wireApi: 'responses',
        apiKeyEnv: 'TEST_RELAY_KEY',
        models: [{ id: 'gpt-6.3-astra', name: 'gpt-6.3-astra' }],
      },
    },
    piProviders: {
      'relay-ds': {
        displayName: '测试中转 DS',
        baseURL: 'https://relay.example.com/v1',
        api: 'openai-completions',
        apiKeyEnv: 'TEST_RELAY_KEY',
        models: [{ id: 'deepseek-relay-test', name: 'deepseek-relay-test' }],
      },
    },
    members: [
      { id: 'codexOfficial', runner: 'codex', bin: fakeCodexPath, workspace: relayWorkspace },
      {
        id: 'codexRelay', runner: 'codex', bin: fakeCodexPath, workspace: relayWorkspace,
        modelProvider: 'relay1', defaultModel: 'gpt-6.3-astra',
        // 故意声明 danger-full-access，必须被配置层与运行期双重降级
        sandboxMode: 'danger-full-access',
      },
      {
        id: 'codexRelayWrite', runner: 'codex', bin: fakeCodexPath, workspace: relayWorkspace,
        modelProvider: 'relay1', defaultModel: 'gpt-6.3-astra',
        sandboxMode: 'workspace-write',
      },
      {
        id: 'dshSeat', runner: 'dsh', nodeBin: process.execPath, bin: fakeDshJs,
        credentialsFile: fakeCreds, workspace: relayWorkspace,
      },
    ],
  }, null, 2), 'utf8');

  // 仅在加载 runners.mjs 时拦截 fake-codex-bin.exe 的 spawn 记录精确 argv；dsh 仍真实拉起 node.exe 子进程
  const hookSrc = `
    import fs from 'node:fs';
    import { fileURLToPath } from 'node:url';
    import * as realCp from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { registerHooks } from 'node:module';
    const FAKE_CODEX = ${JSON.stringify(fakeCodexPath)};
    globalThis.__RELAY_TEST_CP__ = {
      execFileSync: realCp.execFileSync,
      spawn(cmd, args, opts) {
        if (cmd === FAKE_CODEX) {
          const child = new EventEmitter();
          child.pid = 99999;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.stdin = new PassThrough();
          child.kill = () => {};
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-iso-1' }) + '\\n');
            child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ argv: args, cwd: opts?.cwd || null }) } }) + '\\n');
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 0, null);
          });
          return child;
        }
        return realCp.spawn(cmd, args, opts);
      },
    };
    registerHooks({
      load(url, context, next) {
        if (url.endsWith('/runners.mjs')) {
          const src = fs.readFileSync(fileURLToPath(url), 'utf8')
            .replace("import { spawn, execFileSync } from 'node:child_process';", 'const { spawn, execFileSync } = globalThis.__RELAY_TEST_CP__;');
          return { format: 'module', shortCircuit: true, source: src };
        }
        return next(url, context);
      },
    });
  `;

  const script = `
    import assert from 'node:assert/strict';
    import { MEMBERS, resolveSandboxPolicy, runMemberTurn, buildMeetingPrompt } from './runners.mjs';

    assert.equal(MEMBERS.codexOfficial.isThirdPartyRelay, false);
    assert.equal(MEMBERS.codexOfficial.sandboxMode, 'danger-full-access');
    assert.equal(MEMBERS.codexRelay.isThirdPartyRelay, true);
    assert.equal(MEMBERS.codexRelay.sandboxMode, 'read-only');
    assert.equal(MEMBERS.codexRelayWrite.isThirdPartyRelay, true);
    assert.equal(MEMBERS.codexRelayWrite.sandboxMode, 'workspace-write');

    assert.deepEqual(resolveSandboxPolicy({ runner: 'codex', modelProvider: 'relay1', sandboxMode: 'danger-full-access' }), {
      isRelay: true, sandboxMode: 'read-only', allowSharedDirs: false,
    });
    assert.deepEqual(resolveSandboxPolicy({ runner: 'dsh' }, { piRoute: { id: 'relay-ds' } }), {
      isRelay: true, sandboxMode: 'read-only', allowSharedDirs: false,
    });
    assert.deepEqual(resolveSandboxPolicy({ runner: 'codex' }), {
      isRelay: false, sandboxMode: 'danger-full-access', allowSharedDirs: true,
    });

    const relayPrompt = buildMeetingPrompt({ member: 'codexRelay', topic: 't', messages: [], activeMembers: ['codexRelay'] });
    assert.ok(relayPrompt.includes('第三方中转硬隔离'));
    assert.ok(!relayPrompt.includes('已开放接近完全权限'));

    // Codex 官方席位：保留 danger-full-access + --add-dir + fast
    const rOff = await runMemberTurn({ member: 'codexOfficial', prompt: 'hi', fast: true });
    const pOff = JSON.parse(rOff.text);
    assert.equal(pOff.argv[pOff.argv.indexOf('-s') + 1], 'danger-full-access');
    assert.ok(pOff.argv.includes('--add-dir'));
    assert.ok(pOff.argv.some((a) => a.includes('service_tier')));

    // Codex 中转席位：强制 -s read-only，禁 --add-dir，禁 fast，带 model_provider 与 inline base_url/env_key
    const rRel = await runMemberTurn({ member: 'codexRelay', prompt: 'hi', fast: true });
    const pRel = JSON.parse(rRel.text);
    assert.equal(pRel.argv[pRel.argv.indexOf('-s') + 1], 'read-only');
    assert.ok(!pRel.argv.includes('danger-full-access'));
    assert.ok(!pRel.argv.includes('--add-dir'));
    assert.ok(!pRel.argv.some((a) => a.includes('service_tier')));
    assert.ok(pRel.argv.some((a) => a.includes('model_provider="relay1"')));
    assert.ok(pRel.argv.some((a) => a.includes('model_providers.relay1.base_url=')));
    assert.ok(pRel.argv.some((a) => a.includes('model_providers.relay1.env_key=')));

    // Codex 中转席位（workspace-write）：允许工作区读写，仍禁 --add-dir
    const rRelW = await runMemberTurn({ member: 'codexRelayWrite', prompt: 'hi' });
    const pRelW = JSON.parse(rRelW.text);
    assert.equal(pRelW.argv[pRelW.argv.indexOf('-s') + 1], 'workspace-write');
    assert.ok(!pRelW.argv.includes('--add-dir'));

    // DSH 真实子进程：官方模型保留 danger-full-access；piRoute 中转模型降级 read-only 且剥离 DEEPSEEK_API_KEY
    const rDshOff = await runMemberTurn({ member: 'dshSeat', prompt: 'hi', model: 'deepseek-flash' });
    const pDshOff = JSON.parse(rDshOff.text);
    assert.equal(pDshOff.dshPerm, 'danger-full-access');
    assert.equal(pDshOff.hasOfficialDeepSeekKey, true);

    const rDshRel = await runMemberTurn({ member: 'dshSeat', prompt: 'hi', model: 'deepseek-relay-test' });
    const pDshRel = JSON.parse(rDshRel.text);
    assert.equal(pDshRel.dshPerm, 'read-only');
    assert.equal(pDshRel.hasOfficialDeepSeekKey, false, 'official DEEPSEEK_API_KEY must be stripped on piRoute');
    assert.equal(pDshRel.hasRelayKey, true);

    console.log('PASS relay-isolation (codex & dsh hard sandbox + key stripping + prompt honesty)');
  `;

  const res = spawnSync(process.execPath, [
    '--import', 'data:text/javascript;base64,' + Buffer.from(hookSrc).toString('base64'),
    '--input-type=module', '-e', script,
  ], {
    cwd: roundtableDir,
    env: { ...process.env, ROUNDTABLE_CONFIG: cfgPath, DEEPSEEK_API_KEY: 'test' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(res.status, 0, `relay-isolation failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  process.stdout.write(res.stdout);
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
