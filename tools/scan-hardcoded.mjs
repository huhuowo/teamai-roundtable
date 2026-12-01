#!/usr/bin/env node
// 扫描源码里写死的本机绝对路径。发布闸门与重启验收第 7 项共用这一个口径。
// 用法：node scan-hardcoded.mjs <目录> [--json]
// 口径：只算代码里的路径字符串；整行注释（// 或 * 开头）与 http(s):// URL 排除。
// 输出：lines（含命中的行数）、hits（命中次数）、unique（去重后的路径串数）。
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
const asJson = process.argv.includes('--json');
if (!root) { console.error('用法: node scan-hardcoded.mjs <目录> [--json]'); process.exit(2); }

const EXT = new Set(['.mjs', '.js', '.cjs', '.json', '.html', '.css', '.ps1', '.cmd']);
const SKIP_DIRS = new Set(['node_modules', '.meetings', '.git', '_archive']);
// 本机配置按设计就装本机路径，且已 .gitignore，不进发布包，故不计入
const SKIP_FILES = new Set(['roundtable.config.json']);
// 盘符路径：X:\\ 或 X:/ ，前面不能是字母（排除 http:// 的 p:/）
const DRIVE = /(?<![A-Za-z])[A-Za-z]:(?:\\\\|\\|\/)[^'"`\r\n,)\]]*/g; // 允许路径里有空格（如 Program Files），止于引号
const URL_RE = /\bhttps?:\/\/\S*/g;

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (EXT.has(path.extname(e.name).toLowerCase()) && !SKIP_FILES.has(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

const findings = [];
for (const file of walk(root, [])) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    const code = raw.replace(URL_RE, '');
    const m = code.match(DRIVE);
    if (m) findings.push({ file: path.relative(root, file), line: i + 1, hits: m.map(s => s.replace(/\\\\/g, '\\')) });
  });
}

const hits = findings.reduce((n, f) => n + f.hits.length, 0);
// unique 口径：全目录范围、大小写不敏感、/ 与 \ 视为同一分隔符后的不同路径串数
const unique = new Set(findings.flatMap(f => f.hits.map(s => s.toLowerCase().replace(/\//g, '\\')))).size;
const summary = { root, lines: findings.length, hits, unique };

if (asJson) console.log(JSON.stringify({ ...summary, findings }, null, 2));
else {
  for (const f of findings) console.log(`${f.file}:${f.line}  ${f.hits.join('  |  ')}`);
  console.log(`\nlines=${summary.lines} hits=${summary.hits} unique=${summary.unique}`);
}
process.exit(findings.length ? 1 : 0);
