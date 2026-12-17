// 圆桌本机配置（agentA 2026-12-01，v3.1 配置外置；2026-12-17 v3.3 补齐实时 API 目录、动态席位与中转沙盒硬隔离）
// 所有本机路径、成员与 CLI 位置都从 roundtable.config.json 读；代码里不再写死任何盘符路径。
// 查找顺序：环境变量 ROUNDTABLE_CONFIG → 代码目录下 roundtable.config.json。
// 找不到配置文件时用空配置启动（只能看界面，成员不可用），并在启动日志里说明。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const RUNNERS = new Set(['codex', 'dsh', 'agy', 'claude']);
export const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const PROVIDER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const FORBIDDEN_SECRET_KEYS = new Set([
  'apiKey', 'api_key', 'secret', 'token', 'password', 'bearerToken', 'experimental_bearer_token',
]);

function resolveFrom(base, p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const expanded = p.replace(/^~(?=$|[\\/])/, os.homedir());
  return path.resolve(base, expanded);
}

function normalizeProviderMap(rawMap, kind) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [id, spec] of Object.entries(rawMap)) {
    if (!PROVIDER_ID_RE.test(id)) throw new Error(`${kind} 标识非法（仅限字母/数字/_/-）：${id}`);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${kind}.${id} 必须是对象`);
    for (const k of Object.keys(spec)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) {
        throw new Error(`${kind}.${id} 禁止写入明文密钥字段 ${k}，请改用 apiKeyEnv 填写环境变量名`);
      }
    }
    const baseURL = typeof spec.baseURL === 'string' ? spec.baseURL.trim() : '';
    if (!baseURL || !/^https?:\/\//i.test(baseURL)) {
      throw new Error(`${kind}.${id}.baseURL 必须是有效的 http(s) 地址`);
    }
    const apiKeyEnv = typeof spec.apiKeyEnv === 'string' && spec.apiKeyEnv.trim()
      ? spec.apiKeyEnv.trim()
      : null;
    if (apiKeyEnv && !ENV_KEY_RE.test(apiKeyEnv)) {
      throw new Error(`${kind}.${id}.apiKeyEnv 必须是大写环境变量名（如 MY_RELAY_API_KEY），禁止填明文密钥`);
    }
    const rawModels = Array.isArray(spec.models) ? spec.models : [];
    const models = [];
    const seenM = new Set();
    for (const item of rawModels) {
      const mId = typeof item === 'string' ? item.trim() : (typeof item?.id === 'string' ? item.id.trim() : '');
      if (!mId || seenM.has(mId)) continue;
      seenM.add(mId);
      if (typeof item === 'string') {
        models.push({ id: mId, name: mId });
      } else {
        models.push({ ...item, id: mId, name: (typeof item.name === 'string' && item.name.trim()) ? item.name.trim() : mId });
      }
    }
    const entry = {
      ...spec,
      displayName: (typeof spec.displayName === 'string' && spec.displayName.trim()) ? spec.displayName.trim() : id,
      baseURL,
      apiKeyEnv,
      models,
      isThirdPartyRelay: spec.isThirdPartyRelay !== false,
    };
    if (kind === 'codexProviders') {
      entry.wireApi = (typeof spec.wireApi === 'string' && spec.wireApi.trim()) ? spec.wireApi.trim() : 'responses';
    } else {
      entry.api = (typeof spec.api === 'string' && spec.api.trim()) ? spec.api.trim() : 'openai-completions';
    }
    out[id] = entry;
  }
  return out;
}

function modelBelongsToPiProviders(modelId, piProviders) {
  if (!modelId) return false;
  for (const p of Object.values(piProviders || {})) {
    if (Array.isArray(p?.models) && p.models.some((m) => m && m.id === modelId)) return true;
  }
  return false;
}

function parseConfigRaw(raw, base, source) {
  const piProviders = normalizeProviderMap(raw.piProviders, 'piProviders');
  const codexProviders = normalizeProviderMap(raw.codexProviders, 'codexProviders');
  const members = [];
  const seen = new Set();
  for (const m of Array.isArray(raw.members) ? raw.members : []) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) throw new Error('配置 members[].id 必填');
    const id = m.id.trim();
    if (seen.has(id)) throw new Error(`配置成员重复：${id}`);
    if (!RUNNERS.has(m.runner)) throw new Error(`成员 ${id} 的 runner 必须是 ${[...RUNNERS].join(' / ')}`);
    const modelProvider = typeof m.modelProvider === 'string' && m.modelProvider.trim() ? m.modelProvider.trim() : null;
    if (modelProvider && !PROVIDER_ID_RE.test(modelProvider)) {
      throw new Error(`成员 ${id} 的 modelProvider 非法：${modelProvider}`);
    }
    const piProvider = typeof m.piProvider === 'string' && m.piProvider.trim() ? m.piProvider.trim() : null;
    if (piProvider && !PROVIDER_ID_RE.test(piProvider)) {
      throw new Error(`成员 ${id} 的 piProvider 非法：${piProvider}`);
    }
    const rawSandbox = typeof m.sandboxMode === 'string' && m.sandboxMode.trim() ? m.sandboxMode.trim() : null;
    if (rawSandbox && !SANDBOX_MODES.has(rawSandbox)) {
      throw new Error(`成员 ${id} 的 sandboxMode 必须是 ${[...SANDBOX_MODES].join(' / ')}`);
    }
    const isCodexRelay = m.runner === 'codex' && Boolean(modelProvider && modelProvider !== 'openai');
    const isDshRelay = m.runner === 'dsh' && (Boolean(piProvider) || modelBelongsToPiProviders(m.defaultModel, piProviders));
    const isThirdPartyRelay = Boolean(m.isThirdPartyRelay) || isCodexRelay || isDshRelay;
    // 中转站硬隔离兜底：配置层也不允许中转席位声明 danger-full-access
    const sandboxMode = isThirdPartyRelay
      ? (rawSandbox === 'workspace-write' ? 'workspace-write' : 'read-only')
      : rawSandbox;
    seen.add(id);
    members.push({
      ...m,
      id,
      modelProvider,
      piProvider,
      isThirdPartyRelay,
      sandboxMode,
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
    // v3.2/v3.3：自定义 provider 目录（凭据只存环境变量名，不存明文）
    piProviders,
    codexProviders,
  };
}

export function loadConfig(file = process.env.ROUNDTABLE_CONFIG || path.join(CODE_DIR, 'roundtable.config.json')) {
  let raw = {};
  let source = null;
  if (fs.existsSync(file)) {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    source = file;
  }
  const base = source ? path.dirname(source) : CODE_DIR;
  return parseConfigRaw(raw, base, source);
}

export const CONFIG = loadConfig();

const configListeners = new Set();
let lastConfigMtimeMs = (() => {
  try {
    return CONFIG.source && fs.existsSync(CONFIG.source) ? fs.statSync(CONFIG.source).mtimeMs : 0;
  } catch {
    return 0;
  }
})();

export function onConfigChange(fn) {
  if (typeof fn === 'function') configListeners.add(fn);
  return () => configListeners.delete(fn);
}

function notifyConfigChanged() {
  for (const fn of configListeners) {
    try { fn(CONFIG); } catch {}
  }
}

export function getConfigFilePath() {
  return CONFIG.source || process.env.ROUNDTABLE_CONFIG || path.join(CODE_DIR, 'roundtable.config.json');
}

export function readRawConfigFile(file = getConfigFilePath()) {
  if (fs.existsSync(file)) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return {
    sharedDir: CONFIG.sharedDir ?? null,
    minutesDir: CONFIG.minutesDir ?? './data/minutes',
    stickerDir: CONFIG.stickerDir ?? null,
    piProviders: {},
    codexProviders: {},
    members: [],
  };
}

export function saveConfig(mutator, file = getConfigFilePath()) {
  const currentRaw = readRawConfigFile(file);
  const draft = structuredClone(currentRaw);
  const mutated = typeof mutator === 'function' ? (mutator(draft) ?? draft) : mutator;
  const base = path.dirname(file);
  const parsed = parseConfigRaw(mutated, base, file);
  fs.mkdirSync(base, { recursive: true });
  const tmpFile = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(mutated, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, file);
  try {
    lastConfigMtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    lastConfigMtimeMs = Date.now();
  }
  Object.assign(CONFIG, parsed);
  notifyConfigChanged();
  return CONFIG;
}

export function reloadConfigIfChanged() {
  const file = CONFIG.source || process.env.ROUNDTABLE_CONFIG || path.join(CODE_DIR, 'roundtable.config.json');
  if (!file || !fs.existsSync(file)) return false;
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return false;
  }
  if (mtime <= lastConfigMtimeMs) return false;
  try {
    const next = loadConfig(file);
    lastConfigMtimeMs = mtime;
    Object.assign(CONFIG, next);
    notifyConfigChanged();
    return true;
  } catch {
    return false;
  }
}

export function checkEnvKeyPresent(envName, credentialsFile = null) {
  if (!envName || typeof envName !== 'string') return false;
  if (typeof process.env[envName] === 'string' && process.env[envName].trim().length > 0) return true;
  const credPath = credentialsFile || path.join(os.homedir(), '.dsh', '.credentials.yaml');
  try {
    if (fs.existsSync(credPath)) {
      const raw = fs.readFileSync(credPath, 'utf8');
      const esc = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`^\\s*${esc}\\s*:\\s*['"]?[^\\s'"]+`, 'm').test(raw)) return true;
    }
  } catch {}
  return false;
}

export function sanitizeProviderCatalog(cfg = CONFIG) {
  const dshCred = cfg.members?.find((m) => m.runner === 'dsh' && m.credentialsFile)?.credentialsFile || null;
  const mapList = (obj, kind) => Object.entries(obj || {}).map(([id, spec]) => ({
    id,
    kind,
    displayName: spec.displayName || id,
    baseURL: spec.baseURL,
    apiKeyEnv: spec.apiKeyEnv || null,
    hasEnvKey: spec.apiKeyEnv ? checkEnvKeyPresent(spec.apiKeyEnv, kind === 'piProviders' ? dshCred : null) : false,
    api: spec.api || null,
    wireApi: spec.wireApi || null,
    isThirdPartyRelay: spec.isThirdPartyRelay !== false,
    models: (spec.models || []).map((m) => ({ id: m.id, name: m.name || m.id })),
  }));
  return {
    piProviders: mapList(cfg.piProviders, 'piProviders'),
    codexProviders: mapList(cfg.codexProviders, 'codexProviders'),
  };
}
