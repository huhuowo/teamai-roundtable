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
    const parts = [];
    if (balance !== null) parts.push(`余额 ${balance}`);
    if (todayUsage !== null) parts.push(`今日全通道已用 ${todayUsage}`);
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
const UNPROBED = {
  codex: { source: 'codex-readonly', summary: '未提供（待接只读探针）' },
  agy: { source: 'antigravity-readonly', summary: '未提供（待接只读探针）' },
  claude: { source: 'claude-subscription', summary: '未提供' },
};

/**
 * 采集各成员账户剩余额度（只读，未接通渠道明确标「未提供」）。
 * @param {{ dshUsagePath?: string, memberDefs?: Array<{ id: string, runner: string }> }} options
 */
export async function readAllAccountQuotas({ dshUsagePath = DSH_USAGE_FILE, memberDefs = [] } = {}) {
  return Promise.all(memberDefs.map(async ({ id, runner }) => {
    if (runner === 'dsh') return readDshAccountQuota(dshUsagePath, id);
    const u = UNPROBED[runner] || { source: 'unknown', summary: '未提供' };
    return { member: id, available: false, source: u.source, estimated: false, summary: u.summary, updatedAt: null };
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
