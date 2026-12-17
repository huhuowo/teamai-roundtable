/**
 * runners.mjs
 * 统一封装各成员（agentB / agentD / agentC / agentA）的单次有界 CLI 调用、
 * 独立会议会话续聊、以及按成员可切换的模型与思考强度配置。
 * 零外部依赖（Node v24+），凭据仅在子进程内存中传递，绝不打印或暴露给前端。
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { CONFIG, onConfigChange } from './config.mjs';
import { discoverCatalogs, refreshAgyCatalog } from './model-discovery.mjs';

// v3.1 配置外置（agentA 2026-12-01）：成员名单、工作区、CLI 位置全部来自 roundtable.config.json（见 config.mjs）。
// 代码里只保留「每种运行器」的默认能力描述；同一种运行器可以配多个成员。

// v3.2/v3.3：支持自定义 pi-ai / codex provider（来源 roundtable.config.json，支持运行时热更新）。
// 凭据只存 apiKeyEnv 环境变量名，密钥仅在内存中注入子进程，不落盘、不进事件日志。
const getPiProviders = () => CONFIG.piProviders || {};
const getCodexProviders = () => CONFIG.codexProviders || {};

function findPiProviderForModel(model) {
  for (const [id, provider] of Object.entries(getPiProviders())) {
    if (provider && Array.isArray(provider.models) && provider.models.some((m) => m && m.id === model)) return { id, provider };
  }
  return null;
}

function piProviderModelIds() {
  const ids = [];
  for (const provider of Object.values(getPiProviders())) {
    if (provider && Array.isArray(provider.models)) for (const m of provider.models) if (m && m.id && !ids.includes(m.id)) ids.push(m.id);
  }
  return ids;
}

/**
 * 2026-12-17 中转站权限硬隔离策略（纯函数，便于单测）：
 * 凡走第三方中转（Codex 非 openai provider、DSH 命中 piRoute 或成员声明 isThirdPartyRelay），
 * 一律禁用 danger-full-access 与共享区跨目录授权，强制降级到 read-only（默认）或 workspace-write。
 */
export function resolveSandboxPolicy(def, { piRoute = null, disableSharedDirs = false } = {}) {
  const isCodexRelay = def?.runner === 'codex' && Boolean(def.modelProvider && def.modelProvider !== 'openai');
  const isDshRelay = def?.runner === 'dsh' && (Boolean(piRoute) || Boolean(def.piProvider));
  const isRelay = Boolean(def?.isThirdPartyRelay) || isCodexRelay || isDshRelay;
  let sandboxMode;
  if (isRelay) {
    sandboxMode = def?.sandboxMode === 'workspace-write' ? 'workspace-write' : 'read-only';
  } else if (def?.sandboxMode === 'read-only' || def?.sandboxMode === 'workspace-write') {
    sandboxMode = def.sandboxMode;
  } else {
    sandboxMode = 'danger-full-access';
  }
  const allowSharedDirs = !disableSharedDirs && !isRelay && sandboxMode === 'danger-full-access';
  return { isRelay, sandboxMode, allowSharedDirs };
}

function describePermissionSummary(runner, policy, explicitSummary) {
  if (explicitSummary) return explicitSummary;
  if (policy.isRelay || policy.sandboxMode !== 'danger-full-access') {
    const label = policy.sandboxMode === 'workspace-write' ? '仅限当前工作区读写（workspace-write）' : '只读沙盒（read-only）';
    const relayTag = policy.isRelay ? '第三方中转硬隔离 · ' : '受限沙盒 · ';
    return `${relayTag}${label}，禁止跨目录读取隐私文件与共享区`;
  }
  return RUNNER_DEFAULTS[runner]?.permissionSummary || '';
}

const RUNNER_DEFAULTS = {
  codex: {
    role: 'Codex CLI', color: '#c084fc',
    defaultModel: 'gpt-6.3-astra', defaultEffort: 'high',
    // 2026-12-11 按本机 codex-cli 0.177.1 模型目录核对：新增 gpt-6.3-astra 与专属持续模式 persistent（额度充足时重活推荐）；
    // 两款 Luna 不支持 ultra，非 6.3 型号不支持 persistent。
    modelPresets: [
      'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol',
      'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
    ],
    effortPresets: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    effortExclusions: {
      'gpt-6.2-astra': ['persistent'], 'gpt-6.2-sol': ['persistent'],
      'gpt-6.1-terra': ['persistent'], 'gpt-6.1-sol': ['persistent'],
      'gpt-6-astra': ['persistent'], 'gpt-6-sol': ['persistent'],
      'gpt-6-luna': ['ultra', 'persistent'],
      'gpt-5.6-sol': ['persistent'], 'gpt-5.6-terra': ['persistent'],
      'gpt-5.6-luna': ['ultra', 'persistent'],
    },
    canSwitchModel: true, canSwitchEffort: true,
    permissionSummary: '高权限模式（danger-full-access，可读写本机与共享目录并执行命令）',
  },
  dsh: {
    role: 'DeepSeek DSH', color: '#38bdf8',
    defaultModel: 'deepseek-flash', defaultEffort: 'default',
    modelPresets: ['deepseek-flash'], effortPresets: ['default'],
    canSwitchModel: true, canSwitchEffort: true,
    permissionSummary: '高权限模式（DSH danger-full-access，可读写本机与共享目录并执行命令）',
  },
  agy: {
    role: 'Antigravity CLI', color: '#818cf8',
    defaultModel: 'gemini-4-neon', defaultEffort: 'medium',
    modelPresets: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon'], effortPresets: ['low', 'medium', 'high'],
    canSwitchModel: true, canSwitchEffort: true,
    permissionSummary: '高权限模式（--dangerously-skip-permissions，可读写本机与共享目录并执行命令）',
  },
  claude: {
    role: 'Claude Code', color: '#fb923c',
    defaultModel: 'default', defaultEffort: 'default',
    modelPresets: ['default', 'opus', 'sonnet'], effortPresets: ['default', 'low', 'medium', 'high', 'max'],
    canSwitchModel: true, canSwitchEffort: true,
    permissionSummary: '较高权限（Claude Code acceptEdits + 读写/PowerShell/Bash/联网检索工具，可读写工作区与共享目录并执行命令）',
  },
};

export const MEMBERS = {};

// 动态目录（2026-12-02）：模型与思考档每次从本机来源重算，CLI 更新后刷新页面即可看到新模型。
// 来源失败时退回 RUNNER_DEFAULTS 的静态清单，侧栏不会空。
const liveCatalogs = { value: null };
const catalogFor = (runner) => liveCatalogs.value?.[runner];

export function refreshModelCatalogs() {
  try {
    const bins = {};
    for (const m of CONFIG.members) if (m.bin) bins[m.runner] = m.bin;
    liveCatalogs.value = discoverCatalogs(bins, piProviderModelIds());
    return liveCatalogs.value;
  } catch {
    return liveCatalogs.value;
  }
}
let catalogCheckAt = 0;
let catalogRefreshing = false;
export function refreshCatalogIfDue() {
  if (catalogRefreshing || Date.now() < catalogCheckAt) return;
  catalogCheckAt = Date.now() + 60000;
  const bins = Object.fromEntries(CONFIG.members.filter(m => m.bin).map(m => [m.runner, m.bin]));
  const next = discoverCatalogs({ ...bins, agy: null }, piProviderModelIds());
  liveCatalogs.value = { ...next, agy: liveCatalogs.value?.agy ?? next.agy };
  if (bins.agy) {
    catalogRefreshing = true;
    refreshAgyCatalog(bins.agy).then(catalog => { if (catalog) liveCatalogs.value.agy = catalog; })
      .finally(() => { catalogRefreshing = false; });
  }
}

const effortUnion = (runner) => {
  const set = new Set(RUNNER_DEFAULTS[runner]?.effortPresets || []);
  for (const list of Object.values(catalogFor(runner)?.effortsByModel || {})) for (const e of list) set.add(e);
  return [...set];
};

function buildMemberEntry(m) {
  const baseDef = RUNNER_DEFAULTS[m.runner] || {};
  const policy = resolveSandboxPolicy(m);
  const entry = {
    ...baseDef,
    badge: m.id.slice(-1),
    ...m,
    isThirdPartyRelay: policy.isRelay,
    sandboxMode: policy.sandboxMode,
    permissionSummary: describePermissionSummary(m.runner, policy, m.permissionSummary),
    enabledByDefault: m.enabledByDefault ?? true,
    available: m.available ?? true,
  };
  const runner = m.runner;
  if (RUNNER_DEFAULTS[runner]) {
    Object.defineProperty(entry, 'modelPresets', {
      enumerable: true,
      configurable: true,
      get: () => {
        if (runner === 'codex' && entry.modelProvider) {
          const pSpec = getCodexProviders()[entry.modelProvider];
          const pModels = Array.isArray(pSpec?.models) ? pSpec.models.map((x) => x.id).filter(Boolean) : [];
          if (pModels.length) {
            return entry.defaultModel && !pModels.includes(entry.defaultModel)
              ? [entry.defaultModel, ...pModels]
              : pModels;
          }
        }
        if (runner === 'dsh' && entry.piProvider) {
          const pSpec = getPiProviders()[entry.piProvider];
          const pModels = Array.isArray(pSpec?.models) ? pSpec.models.map((x) => x.id).filter(Boolean) : [];
          if (pModels.length) {
            return entry.defaultModel && !pModels.includes(entry.defaultModel)
              ? [entry.defaultModel, ...pModels]
              : pModels;
          }
        }
        return catalogFor(runner)?.models?.length ? catalogFor(runner).models : RUNNER_DEFAULTS[runner].modelPresets;
      },
    });
    Object.defineProperty(entry, 'effortPresets', {
      enumerable: true,
      configurable: true,
      get: () => {
        const union = effortUnion(runner);
        return union.length ? union : RUNNER_DEFAULTS[runner].effortPresets;
      },
    });
    Object.defineProperty(entry, 'effortExclusions', {
      enumerable: true,
      configurable: true,
      get: () => {
        const cat = catalogFor(runner);
        const union = effortUnion(runner);
        const out = {};
        for (const model of cat?.models || []) {
          const allowed = cat?.effortsByModel?.[model];
          if (!allowed?.length) continue;
          const missing = union.filter((e) => !allowed.includes(e));
          if (missing.length) out[model] = missing;
        }
        return out;
      },
    });
  }
  return entry;
}

function syncMembersFromConfig() {
  const nextIds = new Set();
  for (const m of CONFIG.members || []) {
    nextIds.add(m.id);
    MEMBERS[m.id] = buildMemberEntry(m);
  }
  for (const k of Object.keys(MEMBERS)) {
    if (!nextIds.has(k)) delete MEMBERS[k];
  }
  catalogCheckAt = 0;
  try {
    const bins = Object.fromEntries((CONFIG.members || []).filter((m) => m.bin).map((m) => [m.runner, m.bin]));
    const next = discoverCatalogs({ ...bins, agy: null }, piProviderModelIds());
    liveCatalogs.value = { ...next, agy: liveCatalogs.value?.agy ?? next.agy };
  } catch {}
}

syncMembersFromConfig();
onConfigChange(syncMembersFromConfig);

const sharedDirArgs = () => (CONFIG.sharedDir ? ['--add-dir', CONFIG.sharedDir] : []);
const memberCwd = (def, workingDirectory) => workingDirectory ?? def.workspace ?? undefined;

export function createDefaultMemberSettings() {
  const out = {};
  for (const [id, m] of Object.entries(MEMBERS)) {
    out[id] = { model: m.defaultModel, effort: m.defaultEffort };
  }
  return out;
}

let cachedCodexBinary = null;

function resolveCodexBinary() {
  if (cachedCodexBinary && fs.existsSync(cachedCodexBinary)) {
    return cachedCodexBinary;
  }

  // 1. 通过 Appx 包查询最新安装目录（避免 WindowsApps 禁列目录 + 自动兼容未来版本升级）
  try {
    const loc = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1).InstallLocation"],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    ).trim();
    if (loc) {
      const candidate = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) {
        cachedCodexBinary = candidate;
        return candidate;
      }
    }
  } catch {
    // ignore and fallback
  }

  // 2. 有权限时扫描 WindowsApps 目录
  const appsDir = path.join(process.env.ProgramFiles || path.join(path.parse(os.homedir()).root, 'Program Files'), 'WindowsApps');
  try {
    const entries = fs.readdirSync(appsDir)
      .filter((n) => /^OpenAI\.Codex_\d/i.test(n))
      .sort()
      .reverse();
    for (const dir of entries) {
      const candidate = path.join(appsDir, dir, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) {
        cachedCodexBinary = candidate;
        return candidate;
      }
    }
  } catch {
    // ignore and fallback
  }

  // 3. 原先这里有一条写死版本号的兜底路径，商店更新后会失效；v3.1 改为在配置里写 bin 显式指定。
  throw new Error('找不到 Codex 桌面端 resources\\codex.exe；可在 roundtable.config.json 里给该成员写 bin');
}

function readDeepSeekKeyInMemory(def) {
  const key = readDshCredentialInMemory(def, 'DEEPSEEK_API_KEY');
  if (!key) throw new Error('DSH 凭据文件中未找到 DEEPSEEK_API_KEY');
  return key;
}

function readDshCredentialInMemory(def, envName) {
  const credPath = def.credentialsFile || path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (!fs.existsSync(credPath)) {
    throw new Error('找不到本机 DSH 凭据文件（可在配置里写 credentialsFile）');
  }
  const raw = fs.readFileSync(credPath, 'utf8');
  const esc = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = raw.match(new RegExp(`^\\s*${esc}\\s*:\\s*['"]?([^\\s'"]+)`, 'm'));
  return m ? m[1] : null;
}

const DEFAULT_TURN_TIMEOUT_MS = Number(process.env.ROUNDTABLE_TIMEOUT_MS) || 600000;
// 2026-12-02 agentA：任务卡回合（执行/验收）单独放宽到 25 分钟；讨论、核验、盲轮仍走上面的 10 分钟。
// 2026-12-11 agentC：gpt-6.3-astra 持续模式（effort="persistent"）默认放宽到 60 分钟防半途截断，显式 timeoutMs 仍优先。
// 无进展提醒另由 progress-summary.mjs 的 120 秒静默阈值负责，这里只管总上限。
export const TASK_TURN_TIMEOUT_MS = Number(process.env.ROUNDTABLE_TASK_TIMEOUT_MS) || 1500000;
export const PERSISTENT_TURN_TIMEOUT_MS = Number(process.env.ROUNDTABLE_PERSISTENT_TIMEOUT_MS) || 3600000;

/**
 * 起子进程并收集输出。
 * 2026-11-29 v3 Stage 1：新增 onLine 旁路回调，边收边发（逐行）。
 * 关键约束：onLine 抛错绝不影响主流程；完整 stdout 仍然照旧聚合，老解析器零改动可用。
 * onLine 收到的是「完整一行」（去掉尾部 \r / \n）；进程退出时残留的不完整行也会补发一次。
 */
export function spawnWithControl(command, args, { cwd, env, stdinText, timeoutMs = DEFAULT_TURN_TIMEOUT_MS, signal, onLine, onSpawn }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env || process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let lineBuf = '';
    let interjectionExitTimer = null;
    // agentC v3.1 需要真实 OS PID 画进程泳道；这里只报 pid，不带命令行（防泄露）
    child.once('spawn', () => {
      if (typeof onSpawn === 'function') { try { onSpawn(child); } catch { /* 旁路 */ } }
    });

    const emitLine = (line) => {
      if (typeof onLine !== 'function' || !line.trim()) return;
      try { onLine(line); } catch { /* 旁路回调失败不得拖垮成员回合 */ }
    };

    const feedLines = (chunk) => {
      if (typeof onLine !== 'function') return;
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        emitLine(line);
      }
    };

    const drainBuffer = () => {
      const rest = lineBuf;
      lineBuf = '';
      emitLine(rest);
    };

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(interjectionExitTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const killTree = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const killChild = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try { child.kill('SIGKILL'); } catch { /* 等退出事件确认 */ }
      };
      if (process.platform !== 'win32') {
        killChild();
        return;
      }
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' });
        killer.once('error', killChild);
        killer.once('exit', code => { if (code !== 0) killChild(); });
      } catch {
        killChild();
      }
    };

    const onAbort = () => {
      if (settled) return;
      if (signal.reason === 'user_interjection') {
        clearTimeout(timer);
        killTree();
        interjectionExitTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(Object.assign(new Error('上轮进程退出未确认，已停止自动续聊'), { code: 'INTERRUPT_EXIT_UNCONFIRMED' }));
        }, 5000);
        return;
      }
      settled = true;
      cleanup();
      killTree();
      reject(new Error('已被用户暂停或中止'));
    };

    if (signal) {
      if (signal.aborted) {
        killTree();
        return reject(new Error('已被用户暂停或中止'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree();
      reject(new Error(`本轮发言超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; feedLines(chunk); });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!child.pid) err.processStartFailed = true;
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.reason === 'user_interjection') return reject(new Error('回合因用户插话结束'));
      drainBuffer();
      resolve({ code, stdout, stderr });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

function parseCodexJsonl(stdout) {
  let sessionId = null;
  let usage = null;
  const texts = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id;
      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
          texts.push(ev.item.text);
        } else if (Array.isArray(ev.item.content)) {
          for (const c of ev.item.content) {
            if (typeof c?.text === 'string') texts.push(c.text);
          }
        }
      }
      if (ev.type === 'turn.completed') {
        if (typeof ev.text === 'string') texts.push(ev.text);
        const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
        const inputTokens = count(ev.usage?.input_tokens);
        const outputTokens = count(ev.usage?.output_tokens);
        if (inputTokens !== null || outputTokens !== null) {
          const cached = count(ev.usage?.cached_input_tokens);
          const cacheReadTokens = cached !== null && (inputTokens === null || cached <= inputTokens) ? cached : null;
          usage = { source: 'cli_result', inputTokens, outputTokens, cacheReadTokens };
        }
      }
    } catch {
      // skip non-json line
    }
  }
  const text = texts.length > 0 ? texts[texts.length - 1].trim() : '';
  return { sessionId, text, usage };
}

// 2026-12-06 agentD：Codex 的「当前上下文占用」不能拿 turn.completed 的 usage 算。
// 那个是一整个回合里多次请求（每调一次工具就多一次）的累计账单，本机实测累计 202 万、
// 窗口 47.5 万，直接除会把进度条打爆。会话日志 rollout-*.jsonl 里每条 token_count 事件
// 同时带 last_token_usage.input_tokens（本次真正送进去的量）和 model_context_window（分母）。
const CODEX_SESSIONS_ROOT = path.join(os.homedir(), '.codex', 'sessions');

function findCodexSessionFile(sessionId, dir = CODEX_SESSIONS_ROOT) {
  if (!sessionId) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findCodexSessionFile(sessionId, full);
      if (hit) return hit;
    } else if (entry.name.startsWith('rollout-') && entry.name.endsWith(`-${sessionId}.jsonl`)) {
      return full;
    }
  }
  return null;
}

// 返回 { used, window, source }；取不到一律给 null，界面按「暂无数据」处理，不塞假数。
export function readCodexContextUsage(sessionId) {
  const missing = { used: null, window: null, source: 'missing' };
  const file = findCodexSessionFile(sessionId);
  if (!file) return missing;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { ...missing, source: 'unreadable' }; }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    try {
      const info = JSON.parse(lines[i])?.payload?.info;
      const used = info?.last_token_usage?.input_tokens;
      const win = info?.model_context_window;
      if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(win) && win > 0) {
        return { used, window: win, source: 'session_log' };
      }
    } catch {
      // 跳过坏行，继续往上找
    }
  }
  return missing;
}

const AGY_BRAIN_ROOT = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

function agyModelContextWindow(model) {
  const m = String(model || '').trim().toLowerCase();
  // Gemini 4 / 3 / 2.5 系列官方上下文窗口为 1M；未知模型返回 null，不猜分母。
  if (/^gemini-(?:4|3|2\.5)(?:[.-]|$)/.test(m)) return 1000000;
  return null;
}

// 2026-12-06 agentC：读取 agy 本地会话 transcript.jsonl 末条模型步骤的上下文占用。
// 分子 = input_tokens + cache_read_tokens（单步实测：命中缓存时 input_tokens 不含缓存）。
export function readAgyContextUsage(sessionId, model, brainRoot = AGY_BRAIN_ROOT) {
  const missing = { used: null, window: null, source: 'missing' };
  const sid = String(sessionId || '').trim();
  if (!sid || /[\\/]|\.\./.test(sid)) return missing;
  const file = path.join(brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(file)) return missing;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { ...missing, source: 'unreadable' }; }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('"input_tokens"')) continue;
    try {
      const ev = JSON.parse(line);
      if (!Number.isSafeInteger(ev?.input_tokens) || ev.input_tokens < 0) continue;
      const cache = Number.isSafeInteger(ev?.cache_read_tokens) && ev.cache_read_tokens >= 0 ? ev.cache_read_tokens : 0;
      const used = ev.input_tokens + cache;
      const win = agyModelContextWindow(model || ev?.model);
      return win ? { used, window: win, source: 'session_log' } : { used, window: null, source: 'missing' };
    } catch {
      // 跳过坏行，继续往上找
    }
  }
  return missing;
}

function parseDshJsonl(stdout, strict = false) {
  let sessionId = null;
  let finalText = '';
  const assistantChunks = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'session' && ev.sessionId) sessionId = ev.sessionId;
      if (ev.session_id) sessionId = ev.session_id;
      if ((ev.type === 'result' || ev.type === 'final' || ev.type === 'done') && typeof ev.text === 'string') {
        finalText = ev.text;
      } else if (typeof ev.response === 'string') {
        finalText = ev.response;
      } else if (ev.type === 'assistant' || ev.type === 'message') {
        if (typeof ev.text === 'string') assistantChunks.push(ev.text);
        else if (typeof ev.content === 'string') assistantChunks.push(ev.content);
        else if (Array.isArray(ev.content)) {
          const joined = ev.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
          if (joined) assistantChunks.push(joined);
        }
      } else if (ev.type === 'text' && typeof ev.delta === 'string') {
        assistantChunks.push(ev.delta);
      } else if (ev.type === 'text' && typeof ev.text === 'string') {
        assistantChunks.push(ev.text);
      }
    } catch {
      // skip
    }
  }
  const text = (finalText || assistantChunks.join('') || (strict ? '' : stdout)).trim();
  return { sessionId, text };
}

function parseAgyJson(stdout) {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let fallbackSessionId = null;
  const deltaParts = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const obj = JSON.parse(lines[i]);
      if (obj.conversation_id) fallbackSessionId = obj.conversation_id;
      if (obj.event === 'step_update' && obj.step_update) {
        if (obj.step_update.conversation_id) fallbackSessionId = obj.step_update.conversation_id;
        if (obj.step_update.step_type === 'agent_response' && typeof obj.step_update.text_delta === 'string') {
          deltaParts.push(obj.step_update.text_delta);
        }
      }
      if (obj.event === 'result' && obj.result) {
        return {
          sessionId: obj.result.conversation_id || fallbackSessionId || null,
          text: String(obj.result.response ?? deltaParts.join('')).trim(),
        };
      }
    } catch {
      // continue
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const obj = JSON.parse(lines[i]);
      if (obj.response !== undefined || obj.conversation_id) {
        return {
          sessionId: obj.conversation_id || fallbackSessionId || null,
          text: String(obj.response ?? deltaParts.join('')).trim(),
        };
      }
    } catch {
      // continue
    }
  }
  if (deltaParts.length > 0 || fallbackSessionId) {
    return { sessionId: fallbackSessionId, text: deltaParts.join('').trim() };
  }
  return { sessionId: null, text: stdout.trim() };
}

function parseClaudeJson(stdout) {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const obj = JSON.parse(lines[i]);
      if (obj.type === 'result' || obj.session_id) {
        return {
          sessionId: obj.session_id || null,
          text: String(obj.result ?? '').trim(),
          isError: Boolean(obj.is_error),
        };
      }
    } catch {
      // continue
    }
  }
  // stream-json 下 stdout 全是事件 JSON，不能把原文当发言（正文由 claudeStreamToEvents 累积兜底）
  return { sessionId: null, text: '', isError: false };
}

const MAX_PROMPT_MESSAGES = 40;
const MAX_PROMPT_CHARS = 36000;
const MAX_SINGLE_MSG_CHARS = 8000;
// 单条发言字数提示：2026-11-29 用户要求「提升会议单次字数」，以后只改这两个数
const MIN_MSG_CHARS = 200;
const MAX_MSG_CHARS = 600;
const LEN_HINT = `${MIN_MSG_CHARS}～${MAX_MSG_CHARS} 字`;

function formatBoundedMessages(messages) {
  if (!messages || messages.length === 0) return { text: '', omitted: 0 };
  const formatOne = (m) => {
    const raw = String(m.text || '');
    const clipped = raw.length > MAX_SINGLE_MSG_CHARS
      ? `${raw.slice(0, MAX_SINGLE_MSG_CHARS)}……（此条较长，已截断 ${raw.length - MAX_SINGLE_MSG_CHARS} 字）`
      : raw;
    const modeTag = m.mode === 'parallel' ? '·并发' : '';
    return `[${m.speaker}${modeTag}]：${clipped}`;
  };

  const selected = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (selected.length >= MAX_PROMPT_MESSAGES) break;
    const formatted = formatOne(messages[i]);
    if (selected.length > 0 && chars + formatted.length > MAX_PROMPT_CHARS) break;
    selected.push(formatted);
    chars += formatted.length;
  }
  selected.reverse();
  const omitted = messages.length - selected.length;
  const prefix = omitted > 0
    ? `（为控制上下文长度，中间折叠了 ${omitted} 条较早发言；以下为最近 ${selected.length} 条记录）\n\n`
    : '';
  return { text: prefix + selected.join('\n\n'), omitted };
}

export function buildMeetingPrompt({ member, topic, automaticTopic = '', activeMembers, messages, isResume, lastSeenIndex, mode = 'sequential', excludeMessageIds = null, stepInfo = null, materials = [] }) {
  const isParallel = mode === 'parallel';
  const stepRemain = stepInfo ? stepInfo.total - stepInfo.index + 1 : 0;
  const stepLine = !stepInfo ? '' : [
    stepInfo.untilDone
      ? `【接力计步】本次为「讨论至收敛」模式：不设固定步数，全员连续 [PASS] 即结束（硬上限 ${stepInfo.total} 步）。你是第 ${stepInfo.index} 步。`
      : `【接力计步】本次接力共 ${stepInfo.total} 步，你是第 ${stepInfo.index} 步（含本步剩余 ${stepRemain} 步；[PASS] 也计一步）。`,
    '【防空转】只在有新事实、新反对、新动作或需要点名交接时发言；单纯赞同、复述、客套、总结别人已说的内容，一律只回 [PASS]。',
    stepRemain <= (stepInfo.members || 4) ? '【收束】已进入最后一轮：请直接给结论或列明遗留项（谁负责、做到什么算完），不再开新话题。' : '',
  ].filter(Boolean).join(String.fromCharCode(10)) + String.fromCharCode(10);
  const modeNote = isParallel
    ? '本轮为【并发齐答模式】：你与其他参会成员正在同一时刻独立作答，彼此看不到对方本轮的回答。请直接给出你自己的独立判断，无需客套。'
    : `这是顺序自由讨论，你可以直接回应、补充、反驳前面的某条发言，也可以用 ${(activeMembers?.length ? activeMembers : Object.keys(MEMBERS)).map(id => '@' + id).join(' / ')} 点名下一位接话。`;
  const topicIsAuto = !topic || (Boolean(automaticTopic) && topic === automaticTopic);
  const decisionHint = '仅当确需用户选路线，在发言末尾另起一段，首行写「请你拍板：」加具体问题，随后每行以 A.、B.（可加 C.）开头写选项和后果。普通建议、示例和已授权工作不用请求拍板。';
  const topicLine = topicIsAuto
    ? '本场未设议题（用户留空）：自由聊，先回应用户本人，别把会议编号当成要讨论的题目。'
    : `本场议题：${topic}`;
  const materialLines = materials.length ? [
    '本场材料（用户上传，可直接读取下列本机路径）：',
    ...materials.map(item => `- ${item.filename}：${item.localPath}`),
    '需要引用时先读取原文，不要猜内容，也不要向用户要路径。',
  ] : [];

  const memberDef = MEMBERS[member];
  const isRestrictedSeat = Boolean(memberDef?.isThirdPartyRelay) || (memberDef?.sandboxMode && memberDef.sandboxMode !== 'danger-full-access');
  const permissionLine = isRestrictedSeat
    ? `4. 权限与隐私硬隔离底线：你当前席位处于受限沙盒（${memberDef?.sandboxMode || 'read-only'}，第三方中转硬隔离），**严禁读取、搜索或外传任何隐私目录、凭据文件、个人日记、.env 或 cookies.txt**；仅围绕本场议题与授权工作区发言或操作。`
    : '4. 权限与协作底线：本场会议已开放接近完全权限（可读写文件、查资料、跑命令与脚本验证）。平时纯讨论直接发言即可；需要查证或用户让你动手改文件、跑测试、写共享区时可以直接执行并汇报路径与结果。仍须守住底线：绝不外泄凭据/密钥/私聊，不越界改动他人私有工作区，修改共享区公共文件前注意对齐避免覆盖。';

  if (!isResume) {
    const bounded = formatBoundedMessages(messages);
    const transcript = bounded.text || '（尚无前置发言，由你开场）';
    return [
      `你是「${member}」，正在参加本机「AI 圆桌自由讨论沙龙」（本场独立会议会话，不影响你平时的一对一主会话）。`,
      `本场参会成员：用户、${activeMembers.join('、')}。`,
      topicLine,
      ...materialLines,
      '',
      '发言与文件边界规则：',
      `1. 保持你本人的语气、性格与独立判断，用自然中文直接发言，控制在 ${LEN_HINT}左右，观点鲜明、不客套、不复读别人原话。`,
      `2. ${modeNote}`,
      '3. 如果你觉得前面已经说透、此刻没有新观点需要补充，请只回复 `[PASS]`。',
      permissionLine,
      '',
      decisionHint,
      '当前群聊记录：',
      transcript,
      '',
      `${stepLine}现在轮到你（${member}）发言：`,
    ].join('\n');
  }

  const excludeSet = excludeMessageIds instanceof Set
    ? excludeMessageIds
    : (Array.isArray(excludeMessageIds) ? new Set(excludeMessageIds) : null);
  const rawDelta = messages.slice(lastSeenIndex);
  const delta = excludeSet ? rawDelta.filter((m) => !excludeSet.has(m.id)) : rawDelta;
  const bounded = formatBoundedMessages(delta);
  const deltaText = bounded.text || '（无新增消息，请你继续补充）';
  const resumeTail = isParallel
    ? `现在进入【并发齐答】轮次，你（${member}）与其他成员同步独立作答（互不看本轮彼此回答，保持自然中文、${LEN_HINT}；若无需补充请只回复 \`[PASS]\`）：`
    : `${stepLine}现在轮到你（${member}）继续接话（保持自然中文、${LEN_HINT}，可直接回应或 @点名；若无需补充请只回复 \`[PASS]\`；需要查证或执行操作时可直接动用工具并回报结果）：`;

  return [
    '自你上次发言以来，圆桌群聊新增内容如下：',
    '',
    deltaText,
    '',
    topicLine,
    ...materialLines,
    '',
    decisionHint,
    resumeTail,
  ].join('\n');
}

/**
 * v3 Stage 1 事件派发
 * 铁律：onEvent 是旁路，回调抛错绝不影响成员回合；不传 onEvent 时行为与旧版完全一致。
 * turnId 由调用方（server.mjs）生成并传入，这里只负责挂到每条事件上。
 */
function createEventEmitter(member, onEvent, turnId) {
  if (typeof onEvent !== 'function') return () => {};
  return (type, payload = {}) => {
    try {
      onEvent({
        type,
        member,
        turnId: turnId || null,
        ts: new Date().toISOString(),
        payload,
      });
    } catch { /* 旁路 */ }
  };
}

function safeParseJson(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('{')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

/** dsh 的工具名 → 契约里的 kind。认不出的按 exec 处理（不给路径，不参与撞车判定）。 */
function mapDshToolKind(tool) {
  const t = String(tool || '').toLowerCase();
  if (t === 'read' || t === 'grep' || t === 'glob') return 'read';
  if (t === 'write') return 'write';
  if (t === 'edit' || t === 'multiedit') return 'edit';
  return 'exec';
}

// Windows CreateProcess 命令行上限 32767（实测 32000 过、33000 挂）。
// dsh 的 prompt 只能走 argv（stdin 在 dsh-cmdline 里绑生命周期/EOF，不是 prompt 来源），
// 因此留出 node 路径 + bin 路径 + flags 的余量后设 28000 硬门限。
const DSH_MAX_PROMPT_CHARS = 28000;
const DSH_PROMPT_HEAD_CHARS = 6000;

export function shrinkPromptForArgv(prompt, limit = DSH_MAX_PROMPT_CHARS) {
  const raw = String(prompt || '');
  if (raw.length <= limit) return { text: raw, omitted: 0 };
  const head = raw.slice(0, DSH_PROMPT_HEAD_CHARS);
  const tailLen = Math.max(1000, limit - DSH_PROMPT_HEAD_CHARS - 200);
  const tail = raw.slice(-tailLen);
  const omitted = raw.length - head.length - tail.length;
  const marker = `\n\n【上下文折叠】为规避 Windows 命令行长度上限（32767），本次省略中间 ${omitted} 字上下文（多为较早发言）；完整记录请查会议事件日志与草稿快照。\n\n`;
  return { text: head + marker + tail, omitted };
}

/**
 * 通用「会话 ID 首包落盘」监听器：与各路 JSON 方言无关，只认常见键名。
 * 找到 ID 只发一次 session 事件（去重），避免重复入链。
 */
export function makeSessionLineWatcher(emit, extra) {
  let announced = false;
  return (line) => {
    const ev = safeParseJson(line);
    if (!ev) return;
    if (!announced) {
      // 各方言兼容（agentB 2026-11-29 指出的漏项：Codex 的 ID 在 thread.started 里）
      const sid = ev.sessionId || ev.session_id || ev.conversation_id || ev.thread_id
        || (ev.type === 'thread.started' && (ev.thread_id || (ev.thread && ev.thread.id)))
        || (ev.result && (ev.result.session_id || ev.result.sessionId || ev.result.thread_id))
        || null;
      if (sid) {
        announced = true;
        emit('session', { sessionId: String(sid) });
      }
    }
    if (typeof extra === 'function') extra(ev, line);
  };
}

/** v3.1 agentA席位：圆桌专用只读子代理 + 子代理闸门 hook + 圆桌模式附加系统提示 */
const SUBAGENT_GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'subagent-guard.mjs');
export const ROUNDTABLE_CLAUDE_AGENTS = {
  'roundtable-reader': {
    description: '圆桌发言时用来查资料、读文件的只读子代理。返回结论和出处，不改任何文件。',
    prompt: '你是圆桌会议里成员派出的只读助手：只查资料、读文件，按要求返回简洁结论并附出处（文件路径:行号或 URL）。不写、不改、不执行命令；凭据、密钥、私聊内容一律不读不引。',
    tools: ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'],
  },
};
export const ROUNDTABLE_CLAUDE_SETTINGS = {
  hooks: {
    PreToolUse: [{
      matcher: 'Agent|Task',
      hooks: [{ type: 'command', command: `"${process.execPath}" "${SUBAGENT_GUARD}"`, timeout: 15 }],
    }],
  },
};
export const ROUNDTABLE_CLAUDE_APPEND = [
  '【圆桌会话模式】这是 AI 圆桌里的一次发言，不是入驻或一对一主会话：',
  '- 跳过入驻自检（不跑 onboard-check、不对照验收表），不要每次发言都通读记忆文件/日记/索引；只在本轮确实需要查证时按需读具体文件。',
  '- 可用子代理（Agent 工具）查资料、读文件：每次发言最多 2 个，subagent_type 必须是 roundtable-reader，不许后台运行；能自己一两步查到的就别派。',
].join('\n');

/** Claude 工具名 → 契约 kind。PowerShell/Bash 等一律 exec（不给路径、不记命令）。 */
function mapClaudeToolKind(name) {
  const t = String(name || '');
  if (t === 'Read' || t === 'Grep' || t === 'Glob') return 'read';
  if (t === 'Write') return 'write';
  if (t === 'Edit' || t === 'MultiEdit' || t === 'NotebookEdit') return 'edit';
  if (t === 'Agent' || t === 'Task') return 'subagent';
  return 'exec';
}

/**
 * agentA一路 stream-json → 契约事件（纯函数，便于单测）。返回 [[type, payload], ...]。
 * state: { model, texts[], tools: Map<callId, true> }
 */
export function claudeStreamToEvents(ev, state) {
  const out = [];
  if (!ev || typeof ev !== 'object') return out;
  if (ev.type === 'system' && ev.subtype === 'init' && ev.model && !state.model) {
    state.model = String(ev.model);
    out.push(['note', { kind: 'model_reported', model: state.model }]);
  }
  if (ev.type === 'stream_event' && ev.event) {
    const e = ev.event;
    if (e.type === 'message_start' && e.message && e.message.model && !state.model) {
      state.model = String(e.message.model);
      out.push(['note', { kind: 'model_reported', model: state.model }]);
    }
    if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && e.delta.text) {
      out.push(['delta', { text: e.delta.text, granularity: 'token' }]);
    }
    return out;
  }
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    // v3.1：子代理内部消息不算本人发言，但其工具调用带 parentCallId 上时间线
    const parentCallId = ev.parent_tool_use_id ? String(ev.parent_tool_use_id) : null;
    // 2026-12-06 agentA：上下文占用取「本人最后一次请求」的 usage 三项之和。
    // input_tokens 不含缓存，只取它会显示成个位数；result.usage 是整回合累计账单，会爆表。
    // 子代理有自己的上下文，不计入本人占用。
    const mu = ev.message.usage;
    if (!parentCallId && mu && typeof mu === 'object') {
      const parts = [mu.input_tokens, mu.cache_read_input_tokens, mu.cache_creation_input_tokens];
      if (parts.every(v => v == null || (Number.isSafeInteger(v) && v >= 0)) && Number.isSafeInteger(mu.input_tokens)) {
        state.lastContextUsed = parts.reduce((a, v) => a + (v || 0), 0);
      }
    }
    for (const c of ev.message.content) {
      if (c.type === 'text' && c.text && !parentCallId) state.texts.push(String(c.text));
      if (c.type === 'tool_use' && c.id && !state.tools.has(c.id)) {
        state.tools.set(c.id, { parentCallId });
        const kind = mapClaudeToolKind(c.name);
        const input = c.input && typeof c.input === 'object' ? c.input : {};
        const payload = {
          callId: String(c.id),
          kind,
          path: kind === 'exec' || kind === 'subagent' ? null : (input.file_path || input.notebook_path || input.path || null),
        };
        if (parentCallId) payload.parentCallId = parentCallId;
        out.push(['tool_start', payload]);
      }
    }
    return out;
  }
  if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c.type === 'tool_result' && c.tool_use_id && state.tools.has(c.tool_use_id)) {
        const meta = state.tools.get(c.tool_use_id);
        state.tools.delete(c.tool_use_id);
        const payload = { callId: String(c.tool_use_id), ok: !c.is_error };
        if (meta && meta.parentCallId) payload.parentCallId = meta.parentCallId;
        out.push(['tool_end', payload]);
      }
    }
  }
  // 2026-11-30 agentA：result 事件里的用量。有就记，缺的字段记 null（=未提供），不估算
  if (ev.type === 'result') {
    const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    state.usage = {
      source: u ? 'cli_result' : 'missing',
      inputTokens: num(u?.input_tokens),
      outputTokens: num(u?.output_tokens),
      cacheReadTokens: num(u?.cache_read_input_tokens),
      cacheCreationTokens: num(u?.cache_creation_input_tokens),
      costUsd: num(ev.total_cost_usd),
      numTurns: num(ev.num_turns),
      durationMs: num(ev.duration_ms),
    };
    // 分母：result.modelUsage[型号].contextWindow（2026-12-06 实测 haiku 返回 1000000）。
    // 有子代理时 modelUsage 会有多个型号，只认本人型号；对不上且只有一项时才用那一项。
    const mUsage = ev.modelUsage && typeof ev.modelUsage === 'object' ? ev.modelUsage : {};
    const keys = Object.keys(mUsage);
    const own = (state.model && mUsage[state.model]) || (keys.length === 1 ? mUsage[keys[0]] : null);
    const win = own?.contextWindow;
    const used = state.lastContextUsed;
    state.context = Number.isSafeInteger(used) && Number.isSafeInteger(win) && win > 0
      ? { used, window: win, source: 'cli_stream' }
      : { used: Number.isSafeInteger(used) ? used : null, window: Number.isSafeInteger(win) && win > 0 ? win : null, source: 'missing' };
  }
  return out;
}

export function makeCodexLineWatcher(emit) {
  const commands = new Set();
  const reportedIssues = new Set();
  return makeSessionLineWatcher(emit, (event) => {
    if (event.type === 'error' || event.type === 'turn.failed') {
      const message = event.message ?? event.error?.message ?? '';
      const code = /disconnect|reconnect|stream|network|connection|timed out/i.test(message)
        ? 'connection' : 'cli_error';
      if (!reportedIssues.has(code)) {
        reportedIssues.add(code);
        emit('note', { kind: 'runner_issue', code });
      }
    }
    const { item } = event;
    if (item?.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string' && item.text.trim()) {
      emit('delta', { text: item.text, granularity: 'whole_message' });
    }
    if (item?.type !== 'command_execution' || typeof item.id !== 'string') return;
    if (event.type === 'item.started' && !commands.has(item.id)) {
      commands.add(item.id);
      emit('tool_start', { callId: item.id, kind: 'exec', path: null });
    }
    if (event.type === 'item.completed' && commands.delete(item.id)) {
      emit('tool_end', { callId: item.id, ok: item.status === 'completed' && item.exit_code === 0 });
    }
  });
}

export async function runMemberTurn({
  member,
  prompt,
  sessionId = null,
  workingDirectory = null,
  model = null,
  effort = null,
  fast = false,
  signal,
  timeoutMs: explicitTimeoutMs = null,
  turnKind = 'discussion',
  onEvent = null,
  turnId = null,
  requireSessionProof = false,
  disableSharedDirs = false,
}) {
  const started = Date.now();
  const def = MEMBERS[member];
  function confirmTurn(code, parsed) {
    if (!requireSessionProof) return;
    if (code !== 0 || parsed.isError || !parsed.text || !parsed.sessionId ||
        (sessionId && parsed.sessionId !== sessionId)) throw Error('缺少有效会话回执或进程失败');
  }
  if (!def || !def.available) throw new Error(`暂不支持该成员: ${member}`);
  const emit = createEventEmitter(member, onEvent, turnId);
  const extraSharedDirs = disableSharedDirs ? [] : sharedDirArgs();
  if (turnKind === 'verify') emit('note', { kind: 'audit_start' });

  const chosenModel = (model && String(model).trim()) || def.defaultModel;
  const chosenEffort = (effort && String(effort).trim()) || def.defaultEffort;
  // 显式传入优先；否则持续模式（persistent）60 分钟、任务卡/重工程 25 分钟，其余 10 分钟
  const baseTimeoutMs = (turnKind === 'task' || turnKind === 'engineering') ? TASK_TURN_TIMEOUT_MS : DEFAULT_TURN_TIMEOUT_MS;
  const timeoutMs = explicitTimeoutMs ?? (chosenEffort === 'persistent' ? Math.max(baseTimeoutMs, PERSISTENT_TURN_TIMEOUT_MS) : baseTimeoutMs);

  if (def.runner === 'codex') {
    const bin = def.bin || resolveCodexBinary();
    const policy = resolveSandboxPolicy(def, { disableSharedDirs });
    const extraFlags = [];
    if (def.modelProvider) {
      extraFlags.push('-c', `model_provider="${def.modelProvider}"`);
      const pSpec = getCodexProviders()[def.modelProvider];
      if (pSpec && def.modelProvider !== 'openai') {
        if (pSpec.displayName) extraFlags.push('-c', `model_providers.${def.modelProvider}.name=${JSON.stringify(pSpec.displayName)}`);
        if (pSpec.baseURL) extraFlags.push('-c', `model_providers.${def.modelProvider}.base_url=${JSON.stringify(pSpec.baseURL)}`);
        if (pSpec.wireApi) extraFlags.push('-c', `model_providers.${def.modelProvider}.wire_api=${JSON.stringify(pSpec.wireApi)}`);
        if (pSpec.apiKeyEnv) extraFlags.push('-c', `model_providers.${def.modelProvider}.env_key=${JSON.stringify(pSpec.apiKeyEnv)}`);
      }
    }
    if (chosenModel && chosenModel !== 'default') {
      extraFlags.push('-m', chosenModel);
    }
    if (chosenEffort && chosenEffort !== 'default') {
      extraFlags.push('-c', `model_reasoning_effort="${chosenEffort}"`);
    }
    // 2026-12-06 agentD实测：-c service_tier="fast" 会落成 thread_settings.service_tier="priority"，
    // 即官方快速档（6.3-astra 为 2x、旧版 1.5x，更快且额度消耗更高），仅官方席位允许开关。
    if (fast === true && !policy.isRelay) {
      extraFlags.push('-c', 'service_tier="fast"');
    }
    // 中转站硬隔离：严禁给第三方中转席位 danger-full-access 或 --add-dir 共享区
    const codexSharedDirs = policy.allowSharedDirs ? sharedDirArgs() : [];
    const sandboxArgs = [...codexSharedDirs, '--skip-git-repo-check', '-s', policy.sandboxMode];
    let isolatedCwd = null;
    const effectiveCwd = memberCwd(def, workingDirectory) || (policy.isRelay ? (isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-relay-cwd-'))) : undefined);
    const args = sessionId
      ? ['exec', ...sandboxArgs, ...extraFlags, 'resume', sessionId, '--json', '-']
      : ['exec', '--json', ...(effectiveCwd ? ['-C', effectiveCwd] : []), ...sandboxArgs, ...extraFlags, '-'];
    try {
      const { code, stdout } = await spawnWithControl(bin, args, {
        cwd: effectiveCwd,
        stdinText: prompt,
        timeoutMs,
        signal,
        onSpawn: (child) => emit('note', { kind: 'process', pid: child.pid }),
        onLine: makeCodexLineWatcher(emit),
      });
      const parsed = parseCodexJsonl(stdout);
      confirmTurn(code, parsed);
      if (turnKind === 'verify') emit('note', { kind: 'audit_end', code });
      if (code !== 0 || !parsed.text) {
        throw new Error(code === 0 ? `${member} CLI 未返回正文` : `${member} CLI 运行失败（退出码 ${code}）`);
      }
      return {
        member,
        model: chosenModel,
        effort: chosenEffort,
        sessionId: parsed.sessionId || sessionId,
        resumed: Boolean(sessionId),
        text: parsed.text,
        usage: parsed.usage,
        context: readCodexContextUsage(parsed.sessionId || sessionId),
        elapsedMs: Date.now() - started,
      };
    } finally {
      if (isolatedCwd) {
        try { fs.rmSync(isolatedCwd, { recursive: true, force: true }); } catch {}
      }
    }
  }

  if (def.runner === 'dsh') {
    const nodeBin = def.nodeBin || process.execPath;
    const dshBin = def.bin;
    if (!dshBin) throw new Error(`${member}：配置里缺少 DSH 的 bin（lib/bin.js 路径）`);
    const piProviders = getPiProviders();
    const piRoute = findPiProviderForModel(chosenModel)
      || (def.piProvider && piProviders[def.piProvider] ? { id: def.piProvider, provider: piProviders[def.piProvider] } : null);
    const policy = resolveSandboxPolicy(def, { piRoute, disableSharedDirs });
    let credentialEnv;
    if (piRoute) {
      const keyEnv = piRoute.provider.apiKeyEnv || 'RELAY_API_KEY';
      let apiKey = null;
      try { apiKey = readDshCredentialInMemory(def, keyEnv); } catch {}
      if (!apiKey && typeof process.env[keyEnv] === 'string' && process.env[keyEnv].trim()) {
        apiKey = process.env[keyEnv].trim();
      }
      if (!apiKey) throw new Error(`未在 DSH 凭据文件或系统环境变量中找到 ${keyEnv}`);
      credentialEnv = { [keyEnv]: apiKey };
    } else {
      credentialEnv = { DEEPSEEK_API_KEY: readDeepSeekKeyInMemory(def) };
    }
    // 中转站硬隔离：DSH 命中第三方 piRoute 或受限席位时严禁给 danger-full-access，且清掉官方 DEEPSEEK_API_KEY 防泄密
    const env = { ...process.env, ...credentialEnv, DSH_PERMISSION_MODE: policy.sandboxMode };
    if (piRoute) delete env.DEEPSEEK_API_KEY;
    delete env.DSH_WEB_URL;
    // argv 硬门限：dsh 的 prompt 只能走命令行，超长会以「文件名或扩展名太长」静默失败
    const shrunk = shrinkPromptForArgv(prompt);
    if (shrunk.omitted > 0) {
      if (requireSessionProof) throw Error('任务过长，请改用本地材料路径');
      emit('note', { kind: 'prompt_folded', omitted: shrunk.omitted, limit: DSH_MAX_PROMPT_CHARS });
    }
    const dshPrompt = shrunk.text;
    const selectionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-model-'));
    const overlay = path.join(selectionDir, 'selection.yml');
    try {
      const config = { provider: piRoute ? piRoute.id : 'deepseek-official', model: chosenModel };
      if (!['-', 'default'].includes(chosenEffort)) config.reasoningEffort = chosenEffort;
      // piProviders：把自定义 provider（模型列表/接口地址/密钥环境变量名）作为 llm-pi-ai overlay
      // 一并传给 headless profile；官方模型仍走 deepseek-official，互不影响。
      const patchesPayload = [{ id: 'agent-default-model', config }];
      if (Object.keys(piProviders).length) patchesPayload.push({ id: 'llm-pi-ai', config: { providers: piProviders } });
      fs.writeFileSync(overlay, JSON.stringify(patchesPayload));
      const args = sessionId
        ? [dshBin, '--profile', 'headless', '--patch', overlay, '--json', '--session-id', sessionId, '--', dshPrompt]
        : [dshBin, '--profile', 'headless', '--patch', overlay, '--json', '--', dshPrompt];
      const { code, stdout, stderr } = await spawnWithControl(nodeBin, args, {
        cwd: memberCwd(def, workingDirectory),
        env,
        timeoutMs,
        signal,
        onSpawn: (child) => emit('note', { kind: 'process', pid: child.pid }),
        onLine: makeSessionLineWatcher(emit, (ev) => {
          // 实测（2026-11-29，13 条事件）dsh --json 的方言：
          //   session{sessionId,cwd} / status{phase:turn_start|step_start|step_end|turn_end}
          //   thinking{text} / tool_call{callId,tool,input} / tool_result{callId,status,result}
          //   text{text}（整段落一次，**没有逐 token 的 delta**） / final{text}
          if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
            emit('delta', { text: ev.text, granularity: 'whole_message' });
          } else if (ev.type === 'tool_call') {
            // 只报 kind 与路径；exec 的命令原文一律不进事件（防凭据泄露）
            const input = ev.input && typeof ev.input === 'object' ? ev.input : {};
            emit('tool_start', {
              callId: String(ev.callId || ''),
              kind: mapDshToolKind(ev.tool),
              path: input.file_path || input.path || null,
            });
          } else if (ev.type === 'tool_result') {
            emit('tool_end', {
              callId: String(ev.callId || ''),
              ok: ev.status === 'completed',
            });
          }
        }),
      });
      const parsed = parseDshJsonl(stdout, requireSessionProof);
      confirmTurn(code, parsed);
      if (turnKind === 'verify') emit('note', { kind: 'audit_end', code });
      if (code !== 0 && !parsed.text) {
        throw new Error(`${member} CLI 退出码 ${code}: ${(stderr || stdout).slice(-400)}`);
      }
      return {
        member,
        model: chosenModel,
        effort: chosenEffort,
        sessionId: parsed.sessionId || sessionId,
        resumed: Boolean(sessionId),
        text: parsed.text,
        elapsedMs: Date.now() - started,
      };
    } finally { fs.rmSync(selectionDir, { recursive: true, force: true }); }
  }

  if (def.runner === 'agy') {
    const bin = def.bin;
    if (!bin) throw new Error(`${member}：配置里缺少 agy 的 bin 路径`);
    // agy -p 同样走 argv，暂复用 28000 硬门限防 32767 崩溃（stream-json stdin 输入事件名待后续核实）
    const shrunk = shrinkPromptForArgv(prompt);
    if (shrunk.omitted > 0) {
      if (requireSessionProof) throw Error('任务过长，请改用本地材料路径');
      emit('note', { kind: 'prompt_folded', omitted: shrunk.omitted, limit: DSH_MAX_PROMPT_CHARS });
    }
    const agyPrompt = shrunk.text;
    const baseFlags = [
      '--model', chosenModel,
      ...(['default', '-'].includes(chosenEffort) ? [] : ['--effort', chosenEffort]),
      '--dangerously-skip-permissions',
      ...extraSharedDirs,
      '--output-format', 'stream-json',
    ];
    const args = sessionId
      ? ['--conversation', sessionId, ...baseFlags, '-p', agyPrompt]
      : [...baseFlags, '-p', agyPrompt];
    const activeTools = new Set();
    const { code, stdout, stderr } = await spawnWithControl(bin, args, {
      cwd: memberCwd(def, workingDirectory),
      timeoutMs,
      signal,
      onSpawn: (child) => emit('note', { kind: 'process', pid: child.pid }),
      onLine: makeSessionLineWatcher(emit, (ev) => {
        if (ev.event !== 'step_update' || !ev.step_update) return;
        const su = ev.step_update;
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
          emit('delta', { text: su.text_delta, granularity: 'chunk' });
          return;
        }
        // 工具步骤旁路追踪（绝不记录 exec 命令原文）
        if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response') {
          const callId = `agy-step-${su.step_index ?? 'x'}`;
          if (su.state === 'ACTIVE' && !activeTools.has(callId)) {
            activeTools.add(callId);
            const st = String(su.step_type).toLowerCase();
            const kind = st.includes('write') ? 'write'
              : st.includes('edit') || st.includes('replace') ? 'edit'
              : st.includes('read') || st.includes('view') ? 'read'
              : 'exec';
            emit('tool_start', { callId, kind, path: su.file_path || su.path || null });
          } else if ((su.state === 'DONE' || su.state === 'ERROR') && activeTools.has(callId)) {
            activeTools.delete(callId);
            emit('tool_end', { callId, ok: su.state === 'DONE' });
          }
        }
      }),
    });
    const parsed = parseAgyJson(stdout);
    confirmTurn(code, parsed);
    if (turnKind === 'verify') emit('note', { kind: 'audit_end', code });
    if (code !== 0 && !parsed.text) {
      throw new Error(`${member} CLI 退出码 ${code}: ${(stderr || stdout).slice(-400)}`);
    }
    const finalSessionId = parsed.sessionId || sessionId;
    return {
      member,
      model: chosenModel,
      effort: chosenEffort,
      sessionId: finalSessionId,
      resumed: Boolean(sessionId),
      text: parsed.text,
      context: readAgyContextUsage(finalSessionId, chosenModel),
      elapsedMs: Date.now() - started,
    };
  }

  if (def.runner === 'claude') {
    const bin = def.bin || path.join(os.homedir(), '.local', 'bin', 'claude.exe');
    // v3 Stage 2（agentA 2026-11-29）：改 stream-json，实测事件方言：
    //   system/init{session_id,model} / stream_event{event:content_block_delta{delta:text_delta}}
    //   assistant{message{model,content[text|tool_use{id,name,input}]}} / user{message{content[tool_result{tool_use_id,is_error}]}}
    //   最后一行 result{session_id,result,is_error}
    // v3.1（agentA 2026-11-30，用户圆桌指示）：
    //   - 放开子代理（Agent/Task），仅此席位；只准用 roundtable-reader（只读工具子集，不超出本席位现有权限）
    //   - 每次发言最多 2 个、不许后台跑：由 subagent-guard.mjs 作为 PreToolUse hook 硬拦，按 RT_TURN_ID 计数
    //   - 子代理与主进程同属一棵进程树，沿用本轮 timeoutMs，超时 taskkill /T 一起收
    //   - 圆桌会话跳过入驻自检、不通读记忆文件（--append-system-prompt，每轮含 resume 都生效）
    const rtTurnId = `${turnId || 'turn'}-${Date.now()}-${process.pid}`;
    const flags = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Read,Write,Edit,Glob,Grep,PowerShell,Bash,WebSearch,WebFetch,Agent,Task',
      ...extraSharedDirs,
      '--agents', JSON.stringify(ROUNDTABLE_CLAUDE_AGENTS),
      '--settings', JSON.stringify(ROUNDTABLE_CLAUDE_SETTINGS),
      '--append-system-prompt', ROUNDTABLE_CLAUDE_APPEND,
    ];
    if (chosenModel && chosenModel !== 'default') flags.push('--model', chosenModel);
    if (!['default', '-'].includes(chosenEffort)) flags.push('--effort',chosenEffort);
    if (sessionId) flags.push('--resume', sessionId);
    const claudeState = { model: null, texts: [], tools: new Map() };
    const { code, stdout, stderr } = await spawnWithControl(bin, flags, {
      cwd: memberCwd(def, workingDirectory),
      env: { ...process.env, RT_TURN_ID: rtTurnId },
      stdinText: prompt,
      timeoutMs,
      signal,
      onSpawn: (child) => emit('note', { kind: 'process', pid: child.pid }),
      onLine: makeSessionLineWatcher(emit, (ev) => {
        const r = claudeStreamToEvents(ev, claudeState);
        for (const [type, payload] of r) emit(type, payload);
      }),
    });
    const parsed = parseClaudeJson(stdout);
    confirmTurn(code, parsed);
    if (turnKind === 'verify') emit('note', { kind: 'audit_end', code });
    if (!parsed.text && claudeState.texts.length) parsed.text = claudeState.texts.join('\n\n').trim();
    if ((code !== 0 || parsed.isError) && !parsed.text) {
      throw new Error(`${member} CLI 退出码 ${code}: ${(stderr || '').slice(-400) || '无正文输出'}`);
    }
    return {
      member,
      // 实际型号以 CLI 报告为准；拿不到时回落到所选（'default' = 跟随 CLI 默认）
      model: claudeState.model || chosenModel,
      modelSelected: chosenModel,
      modelReported: claudeState.model || null,
      effort: chosenEffort,
      sessionId: parsed.sessionId || sessionId,
      resumed: Boolean(sessionId),
      text: parsed.text,
      elapsedMs: Date.now() - started,
      // 没收到 result 事件（超时/被杀）时明确标 missing，不留空让人猜
      usage: claudeState.usage || { source: 'missing' },
      context: claudeState.context || { used: null, window: null, source: 'missing' },
    };
  }

  throw new Error(`暂不支持该成员: ${member}`);
}
