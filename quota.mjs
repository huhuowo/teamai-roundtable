import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DSH_USAGE_FILE = path.join(os.homedir(), '.dsh', '.dshw-usage.json');

/**
 * 汇总本场已记录用量（严格区分已记录回合与缺数据回合，不静默填 0）。
 * @param {Array<{ speaker: string, usage?: object|null }>} messages
 * @param {Array<{ name: string }>} members
 */
export function summarizeMeetingUsage(messages = [], members = []) {
  const byMember = new Map();
  for (const m of members) {
    byMember.set(m.name, {
      member: m.name,
      turns: 0,
      recordedTurns: 0,
      missingTurns: 0,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
      estimated: false,
      source: 'missing',
    });
  }

  for (const msg of messages) {
    if (!msg || !msg.speaker || msg.speaker === '用户' || msg.speaker === '系统') continue;
    if (!byMember.has(msg.speaker)) {
      byMember.set(msg.speaker, {
        member: msg.speaker,
        turns: 0,
        recordedTurns: 0,
        missingTurns: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
        estimated: false,
        source: 'missing',
      });
    }
    const row = byMember.get(msg.speaker);
    row.turns += 1;
    const u = msg.usage;
    const hasNumeric = u && u.source !== 'missing' && (
      typeof u.inputTokens === 'number' ||
      typeof u.outputTokens === 'number' ||
      typeof u.costUsd === 'number'
    );
    if (!hasNumeric) {
      row.missingTurns += 1;
      continue;
    }

    row.recordedTurns += 1;
    row.source = u.source || 'cli';
    if (typeof u.inputTokens === 'number') row.inputTokens = (row.inputTokens ?? 0) + u.inputTokens;
    if (typeof u.outputTokens === 'number') row.outputTokens = (row.outputTokens ?? 0) + u.outputTokens;
    if (typeof u.cacheReadTokens === 'number') row.cacheReadTokens = (row.cacheReadTokens ?? 0) + u.cacheReadTokens;
    if (typeof u.cacheWriteTokens === 'number') row.cacheWriteTokens = (row.cacheWriteTokens ?? 0) + u.cacheWriteTokens;
    if (typeof u.costUsd === 'number') {
      row.costUsd = Number(((row.costUsd ?? 0) + u.costUsd).toFixed(6));
      row.estimated = true;
    }
  }

  return Array.from(byMember.values());
}

/**
 * 纯本地只读读取agentD（dsh）账户余额账本，不接触凭据、不联网。
 */
export async function readDshAccountQuota(filePath = DSH_USAGE_FILE, member = 'dsh') {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    const balance = data?.lastBalance ?? null;
    const todayUsage = data?.todayUsage ?? null;
    const date = data?.date ?? null;
    if (balance === null && todayUsage === null) {
      return { member, available: false, source: 'dsh-local', estimated: false, summary: '未提供', updatedAt: date };
    }
    const unit = data.accounting?.books?.[data.accounting?.active]?.currency || '';
    const parts = [];
    if (balance !== null) parts.push(`余额 ${balance} ${unit}`);
    if (todayUsage !== null) parts.push(`今日全通道已用 ${todayUsage} ${unit}`);
    return {
      member,
      available: true,
      source: 'dsh-local',
      estimated: false,
      summary: parts.join(' · '),
      updatedAt: date,
    };
  } catch {
    return { member, available: false, source: 'dsh-local', estimated: false, summary: '未提供', updatedAt: null };
  }
}

// v3.1：按成员的运行器类型给额度来源，不再按成员名写死
async function readJson(file) {
  return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

function windowsSummary(windows) {
  return windows.filter(([, used]) => Number.isFinite(used) && used >= 0 && used <= 100)
    .map(([name, used]) => name + ' 剩余 ' + Math.round(100 - used) + '%').join(' · ');
}

async function claudeQuota() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const files = await Promise.all(['QuotaBubble','ClaudeQuotaBubble'].map(dir =>
    readJson(path.join(base, dir, 'state.json')).catch(() => null)));
  for (const snapshot of files.filter(x => x?.rate_limits && /^claude/.test(x.source || '')).sort((a,b) => b.captured_at - a.captured_at)) {
    const summary = windowsSummary([['5小时',snapshot.rate_limits.five_hour?.used_percentage],
      ['7天',snapshot.rate_limits.seven_day?.used_percentage]]);
    if (summary) return { summary, updatedAt: new Date(snapshot.captured_at * 1000).toISOString() };
  }
}

async function codexQuota() {
  const base = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  let dirs = [base];
  for (let level = 0; level < 3; level++) {
    const nested = await Promise.all(dirs.map(async dir => (await fs.readdir(dir,{withFileTypes:true}))
      .filter(e => e.isDirectory() && /^\d{2,4}$/.test(e.name)).map(e => path.join(dir,e.name))));
    dirs = nested.flat().sort().reverse().slice(0,3);
  }
  for (const dir of dirs) {
    const names = (await fs.readdir(dir)).filter(n => n.startsWith('rollout-') && n.endsWith('.jsonl'));
    const files = await Promise.all(names.map(async name => ({ name, mtime:(await fs.stat(path.join(dir,name))).mtimeMs })));
    for (const {name} of files.sort((a,b)=>b.mtime-a.mtime).slice(0,8)) {
      const file = await fs.open(path.join(dir,name),'r');
      try {
        const {size}=await file.stat();
        const buf=Buffer.alloc(Math.min(size, 1024*1024));
        await file.read(buf,0,buf.length,size-buf.length);
        for (const line of buf.toString('utf8').split('\n').reverse()) {
          if (!line.includes('"rate_limits":{') || !line.includes('"type":"token_count"')) continue;
          let ev; try { ev=JSON.parse(line); } catch {continue;}
          const lim=ev.payload?.rate_limits;
          if (ev.type !== 'event_msg' || ev.payload?.type !== 'token_count' || !lim || (lim.limit_id && lim.limit_id !== 'codex')) continue;
          const summary=windowsSummary([lim.primary,lim.secondary].filter(Boolean).map(w=>[
            w.window_minutes % 1440 === 0 ? w.window_minutes/1440+'天' : w.window_minutes/60+'小时',w.used_percent]));
          if (summary) return {summary,updatedAt:ev.timestamp};
        }
      } finally {await file.close();}
    }
  }
}

async function agyQuota() {
  const state=await readJson(path.join(os.homedir(),'.gemini','config','plugins','gemini-neko-cockpit','runtime_server.json'));
  if(!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) return;
  const res=await fetch('http://127.0.0.1:'+state.port+'/api/quota',{signal:AbortSignal.timeout(6500),redirect:'error'});
  if(!res.ok) return;
  const {quota}=await res.json();
  const summary=windowsSummary((quota?.groups || []).map(g=>[g.label || g.family,g.maxUsedPct]));
  if(summary) return {summary,updatedAt:quota.fetchedAtMs ? new Date(quota.fetchedAtMs).toISOString():null};
}

const readers={codex:codexQuota,claude:claudeQuota,agy:agyQuota};
const probeCache=new Map();
async function probe(runner) {
  const previous=probeCache.get(runner);
  if(previous && previous.until>Date.now()) return previous.value;
  const value=readers[runner]().catch(()=>null);
  probeCache.set(runner,{until:Date.now()+30000,value});
  return value;
}

export async function readAllAccountQuotas({ dshUsagePath = DSH_USAGE_FILE, memberDefs = [] } = {}) {
  return Promise.all(memberDefs.map(async ({id:member,runner}) => {
    if(runner==='dsh') return readDshAccountQuota(dshUsagePath,member);
    const data=readers[runner] && await probe(runner);
    return {member,source:runner+'-local',estimated:false,available:Boolean(data),
      summary:data?.summary || '暂未读到额度',updatedAt:data?.updatedAt || null};
  }));
}

export async function getQuotaSnapshot(meeting, members, options = {}) {
  const [accounts, meetingUsage] = await Promise.all([
    readAllAccountQuotas(options),
    Promise.resolve(summarizeMeetingUsage(meeting?.messages || [], members || [])),
  ]);
  return {
    meetingId: meeting?.id || null,
    capturedAt: new Date().toISOString(),
    accounts,
    meetingUsage,
  };
}
