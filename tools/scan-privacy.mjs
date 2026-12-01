#!/usr/bin/env node
// 发布前隐私扫描：本机用户名、成员家目录名、邮箱、疑似密钥、会议数据目录。
// 用法：node scan-privacy.mjs <目录> [--extra 词1,词2]   有命中 exit 1，归零 exit 0
// 规则只报位置不打印命中的原文片段以外内容；密钥类只报「疑似」，人工复核。
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
if (!root) { console.error('用法: node scan-privacy.mjs <目录> [--extra 词1,词2]'); process.exit(2); }
const ei = process.argv.indexOf('--extra');
// 本机敏感词（成员名、家目录名等）放在同目录 privacy-words.local.txt（每行一个，已 .gitignore），不进公开仓库
const localWords = (() => {
  try { return fs.readFileSync(new URL('./privacy-words.local.txt', import.meta.url), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean); }
  catch { return []; }
})();
const extra = [...localWords, ...(ei > 0 ? process.argv[ei + 1].split(',').filter(Boolean) : [])];

const RULES = [
  ['本机用户目录', /C:[\\/]+Users[\\/]+[^\\/'"\s]+/gi],
  ['邮箱', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['疑似密钥', /\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[A-Za-z0-9-]{10,})\b/g],
  ['疑似口令赋值', /(api[_-]?key|token|secret|password)\s*[:=]\s*["'][^"']{8,}["']/gi],
  ...extra.map(w => ['自定义词', new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')]),
];
const SKIP_DIRS = new Set(['node_modules', '.git']);
const FORBIDDEN_DIRS = new Set(['.meetings', 'context-snapshots', 'staging', 'baselines', 'minutes']);
const TEXT = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.html', '.css', '.txt', '.ps1', '.cmd', '.yml', '.yaml']);
const ALLOW_FILES = new Set(['scan-privacy.mjs', 'privacy-words.local.txt', 'scrub-rules.local.json']); // 规则本身含关键词

const hits = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (FORBIDDEN_DIRS.has(e.name)) hits.push({ file: path.relative(root, p), line: 0, rule: '会议数据目录不应发布' });
      else if (!SKIP_DIRS.has(e.name)) walk(p);
    } else if (TEXT.has(path.extname(e.name).toLowerCase()) && !ALLOW_FILES.has(e.name)) {
      fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach((line, i) => {
        for (const [rule, re] of RULES) { re.lastIndex = 0; if (re.test(line)) hits.push({ file: path.relative(root, p), line: i + 1, rule }); }
      });
    }
  }
})(root);

const byRule = hits.reduce((m, h) => (m[h.rule] = (m[h.rule] || 0) + 1, m), {});
for (const h of hits) console.log(`${h.file}:${h.line}  [${h.rule}]`);
console.log(`\nhits=${hits.length} ` + Object.entries(byRule).map(([k, v]) => `${k}=${v}`).join(' '));
process.exit(hits.length ? 1 : 0);
