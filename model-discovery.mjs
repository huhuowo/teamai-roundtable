/**
 * 动态模型发现：每次刷新状态都按本机实际来源重算可选模型与思考档。
 * 来源只读，不联网、不读凭据；失败就退回静态默认，不让侧栏空掉。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

const FALLBACK = {
  codex: {
    models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
    effortsByModel: {
      'gpt-6.3-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6.1-terra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  },
  agy: {
    models: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon'],
    effortsByModel: {
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
      'gemini-4-carbon': ['low', 'medium', 'high'],
    },
  },
  claude: {
    models: ['default', 'opus', 'sonnet'],
    effortsByModel: {
      default: ['default', 'low', 'medium', 'high', 'max'],
      opus: ['default', 'low', 'medium', 'high', 'max'],
      sonnet: ['default', 'low', 'medium', 'high', 'max'],
    },
  },
  dsh: { models: ['deepseek-flash'], effortsByModel: {} },
};

function codexCatalog() {
  const file = path.join(os.homedir(), '.codex', 'models_cache.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw.models) ? raw.models : [];
  const models = [];
  const effortsByModel = {};
  for (const m of list) {
    const slug = m.slug || m.id;
    if (!slug || (m.visibility && m.visibility !== 'list')) continue;
    models.push(slug);
    const levels = (m.supported_reasoning_levels || []).map((x) => x.effort).filter(Boolean);
    if (levels.length) effortsByModel[slug] = levels;
  }
  // 2026-12-11 agentC实测：codex-cli 0.177.1 已正式可用 gpt-6.3-astra + persistent，但本机 models_cache.json
  // 偶发被后台刷新回退至旧列表；这里保底并入已实测的 6.3-astra 条目，防侧栏下拉项闪烁消失。
  if (models.length && !models.includes('gpt-6.3-astra')) {
    models.unshift('gpt-6.3-astra');
    effortsByModel['gpt-6.3-astra'] = [...FALLBACK.codex.effortsByModel['gpt-6.3-astra']];
  }
  return models.length ? { models, effortsByModel } : null;
}

// agy models 每行形如 `gemini-4-carbon-high\tGemini 4 Carbon (High)`，模型名与档位拼在一起
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function agyCatalog(binPath) {
  if (!binPath || !fs.existsSync(binPath)) return null;
  const out = execFileSync(binPath, ['models'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  return parseAgyCatalog(out);
}

export function refreshAgyCatalog(bin) {
  return new Promise(resolve => execFile(bin, ['models'], { timeout: 20000, windowsHide: true },
    (error, stdout) => resolve(error ? null : parseAgyCatalog(stdout))));
}

function parseAgyCatalog(out) {
  const models = [];
  const effortsByModel = {};
  for (const line of String(out).split(/\r?\n/)) {
    const name = line.split('\t')[0].trim();
    if (!name || /\s/.test(name)) continue;
    const suffix = AGY_EFFORTS.find((e) => name === e || name.endsWith(`-${e}`));
    if (suffix) {
      const base = name.slice(0, -(suffix.length + 1));
      (effortsByModel[base] = effortsByModel[base] || []).push(suffix);
      if (!models.includes(base)) models.push(base);
    } else if (!models.includes(name)) {
      effortsByModel[name] = ['default'];
      models.push(name);
    }
  }
  return models.length ? { models, effortsByModel } : null;
}

function claudeCatalog() {
  const dir=path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude'),'cache','model-catalog');
  const files=fs.readdirSync(dir).filter(n=>n.endsWith('-cc.json')).map(n=>path.join(dir,n));
  files.sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);
  for (const file of files) {
    const config=JSON.parse(fs.readFileSync(file,'utf8')).catalog?.config;
    const rows=config?.models;
    if (!Array.isArray(rows) || !rows.length) continue;
    const effortsByModel={default:['default']};
    for(const row of rows) if(typeof row.id==='string') effortsByModel[row.id]=['default',...(row.thinking?.effort_options || []).map(e=>e.id).filter(Boolean)];
    const aliases = [];
    for (const [alias, target] of Object.entries(config.provider_alias_targets || {})) {
      if (!['fable','haiku','opus','sonnet'].includes(alias) || !effortsByModel[target.default]) continue;
      const targets = [target.default,...Object.values(target.per_provider || {})];
      effortsByModel[alias] = effortsByModel[target.default].filter(level =>
        level === 'default' || targets.every(id => effortsByModel[id]?.includes(level)));
      aliases.push(alias);
    }
    const defaultEfforts = effortsByModel.sonnet || effortsByModel.opus || ['default', 'low', 'medium', 'high', 'max'];
    effortsByModel.default = defaultEfforts.length > 1 ? defaultEfforts : ['default', 'low', 'medium', 'high', 'max'];
    return {models:['default',...aliases,...rows.map(row=>row.id).filter(id=>typeof id==='string')],effortsByModel};
  }
}

function dshCatalog(bin) {
  if(!bin) return;
  const file=path.resolve(path.dirname(bin),'../node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js');
  const src=fs.readFileSync(file,'utf8');
  const list=src.match(/const DEFAULT_MODELS = (\[[\s\S]*?\]);/);
  if(!list) return;
  const models=[...list[1].matchAll(/\bid:\s*"([^"]+)"/g)].map(m=>m[1]);
  const efforts=['default',...new Set([...src.matchAll(/const [A-Z_]+_REASONING_EFFORT = ReasoningEffortId\("([^"]+)"\)/g)].map(m=>m[1]))];
  return models.length ? {models,effortsByModel:Object.fromEntries(models.map(id=>[id,efforts]))} : null;
}

export function discoverCatalogs(bins = {}, extraModels = []) {
  const out = { ...FALLBACK };
  try { out.claude = claudeCatalog() || out.claude; } catch {}
  try { out.dsh = dshCatalog(bins.dsh) || out.dsh; } catch {}
  // v3.2：把 roundtable.config.json piProviders 的自定义模型并入 dsh 可选列表
  if (Array.isArray(extraModels) && extraModels.length && out.dsh?.models) {
    const models = [...out.dsh.models];
    for (const id of extraModels) if (id && !models.includes(id)) models.push(id);
    out.dsh = { models, effortsByModel: { ...out.dsh.effortsByModel } };
  }
  try { const c = codexCatalog(); if (c) out.codex = c; } catch { /* 保持默认 */ }
  try { const a = agyCatalog(bins.agy); if (a) out.agy = a; } catch { /* 保持默认 */ }
  return out;
}

export function effortsOf(catalog, model) {
  const perModel = catalog?.effortsByModel?.[model];
  if (perModel && perModel.length) return perModel;
  const union = new Set();
  for (const list of Object.values(catalog?.effortsByModel || {})) for (const e of list) union.add(e);
  return union.size ? [...union] : [];
}
