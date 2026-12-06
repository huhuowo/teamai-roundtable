#!/usr/bin/env node
// 从主线同步到发布包（2026-12-01）。只改发布副本，不碰主线，主线指纹不变。
// 用法：node tools/sync-release.mjs <主线目录>
// 1. 白名单复制：根目录 *.mjs（除本机配置）、public/（除头像与 *.v3.* 旧文件）、test/、示例配置
// 2. 发布副本里替换本机路径注释与成员称呼
// 3. 末尾提示跑两道扫描
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = process.argv[2];
if (!src) { console.error('用法: node tools/sync-release.mjs <主线目录>'); process.exit(2); }
const dst = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKIP_ROOT = new Set(['roundtable.config.json', 'heartbeat-smoke-fixture.txt', 'server.v3.mjs', 'smoke-avatar.mjs']);
const SKIP_PUBLIC = name => name === 'avatars' || /\.v3\./.test(name);
const copied = [];

function copyFile(rel) {
  const to = path.join(dst, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(src, rel), to);
  copied.push(rel);
}
function copyDir(rel, filter = () => true) {
  for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
    if (!filter(e.name)) continue;
    const r = path.join(rel, e.name);
    if (e.isDirectory()) copyDir(r, filter); else copyFile(r);
  }
}

for (const e of fs.readdirSync(src, { withFileTypes: true })) {
  if (e.isFile() && (e.name.endsWith('.mjs') || e.name === 'roundtable.config.example.json') && !SKIP_ROOT.has(e.name)) copyFile(e.name);
}
copyDir('public', name => !SKIP_PUBLIC(name));
copyDir('test');

// 发布副本专用替换：[文件匹配, 原文正则, 替换]
const REPLACE = [
  [/\.(mjs|js)$/, /^(\s*\*\s*)[A-Za-z]:\\[^\n]*?\\([\w.-]+\.mjs)\s*$/gm, '$1$2'],
  [/\.(mjs|js)$/, /root 默认 [A-Za-z]:\\[^）)]*/g, 'root 默认为代码所在目录'],
  [/\.(mjs|js)$/, /（契约见 [A-Za-z]:\\\\[^）]*）/g, ''],
  [/\.html$/, /<title>([^<·]*?)\s*·[^<]*<\/title>/g, '<title>$1</title>'],
];
// 成员称呼替换规则放在本机文件 scrub-rules.local.json（已 .gitignore），公开仓库里不出现真实名字
try {
  const local = JSON.parse(fs.readFileSync(new URL('./scrub-rules.local.json', import.meta.url), 'utf8'));
  for (const [from, to] of local.names || []) REPLACE.push([/\.(mjs|js|md|html|css)$/, new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), to]);
} catch { console.warn('未找到 tools/scrub-rules.local.json，只做通用替换'); }
let edits = 0;
for (const rel of copied) {
  const file = path.join(dst, rel);
  let text = fs.readFileSync(file, 'utf8');
  const before = text;
  for (const [fileRe, re, to] of REPLACE) if (fileRe.test(rel)) text = text.replace(re, to);
  if (text !== before) { fs.writeFileSync(file, text); edits++; }
}
console.log(`synced ${copied.length} files, scrubbed ${edits} files → ${dst}`);
console.log('下一步：node tools/scan-hardcoded.mjs . && node tools/scan-privacy.mjs . && node test/run-all.mjs');
