// 2026-12-06 agentA：前端作用域守卫（零依赖静态检查）。
// 起因：discussionSettings() 嵌在 bindUI() 里，顶层的拍板卡调用它时报
// 「discussionSettings is not defined」，所有拍板按钮失效；后端 15 套用例都拦不住。
// 规则：顶层函数体内部声明的嵌套函数（function / const 箭头 / const function 表达式），
// 名字不得在该函数体之外被调用。
// v2（同日，按agentD复核）：函数范围改为按括号层级计算（跳过字符串、模板、注释、正则），
// 不再依赖「下一个列首 }」；两种算法结果不一致时直接 FAIL，防止静默放过。
// 已知盲区（agentD对抗样例实测）：只认 `name(` 形式的调用。嵌套函数被当回调传出去
// （`setTimeout(inner, 10)`、`arr.map(inner)`）或动态调用 `obj[name]()` 会静默 PASS。
// PASS 只代表「没有直接调用越界」，不代表前端没有未定义标识符；要全面查请上 ESLint no-undef。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] || path.join(root, 'public', 'app.js');
const src = fs.readFileSync(target, 'utf8');
const lines = src.split(/\r?\n/);
const lineStarts = [0];
for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
const lineOf = (pos) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };

// 简易词法：返回每个代码位置（非字符串/注释）的花括号深度，-1 表示不在代码里
function codeDepths(text) {
  const depth = new Int32Array(text.length).fill(-1);
  let d = 0, i = 0, lastSig = '';
  const tmplStack = []; // 模板 ${ 时记录进入时的深度
  const regexOk = () => lastSig === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(lastSig) || /\b(return|typeof|case|do|else|in|of|void|throw)$/.test(lastSig);
  const readTemplate = () => { // i 指向 ` 之后
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '`') { i++; return; }
      if (text[i] === '$' && text[i + 1] === '{') { i += 2; tmplStack.push(d); d++; return 'expr'; }
      i++;
    }
  };
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i = text.indexOf('*/', i + 2); i = i < 0 ? text.length : i + 2; continue; }
    if (c === '"' || c === "'") { i++; while (i < text.length && text[i] !== c) { if (text[i] === '\\') i++; i++; } i++; lastSig = 'x'; continue; }
    if (c === '`') { i++; readTemplate(); lastSig = 'x'; continue; }
    if (c === '/' && regexOk()) {
      i++; let cls = false;
      while (i < text.length && (text[i] !== '/' || cls)) { if (text[i] === '\\') i++; else if (text[i] === '[') cls = true; else if (text[i] === ']') cls = false; i++; }
      i++; while (/[a-z]/i.test(text[i] || '')) i++; lastSig = 'x'; continue;
    }
    if (c === '{') { depth[i] = d; d++; lastSig = '{'; i++; continue; }
    if (c === '}') {
      if (tmplStack.length && tmplStack[tmplStack.length - 1] === d - 1) { d--; tmplStack.pop(); i++; readTemplate(); lastSig = 'x'; continue; }
      d--; depth[i] = d; lastSig = '}'; i++; continue;
    }
    depth[i] = d;
    if (!/\s/.test(c)) { lastSig = /\w/.test(c) ? (lastSig.match(/\w*$/)[0] + c).slice(-10) : c; if (!/\w/.test(c)) lastSig = c; }
    i++;
  }
  return { depth, final: d };
}

const { depth, final } = codeDepths(src);
const failures = [];
if (final !== 0) failures.push(`括号不平衡（结束深度 ${final}），词法器可能误判，请人工检查`);

// 顶层函数：行首声明，且声明位置深度为 0；范围到与其左括号配对的右括号
const ranges = [];
const declRe = /^(?:async )?function (\w+)\s*\(/;
for (let li = 0; li < lines.length; li++) {
  const m = lines[li].match(declRe);
  if (!m || depth[lineStarts[li]] !== 0) continue;
  // 先跳过参数表（可能含解构默认值 `{ a = 1 } = {}`），再找函数体左括号
  let p = src.indexOf('(', lineStarts[li]);
  for (let paren = 0; p < src.length; p++) {
    if (depth[p] < 0) continue;
    if (src[p] === '(') paren++;
    else if (src[p] === ')' && --paren === 0) break;
  }
  while (p < src.length && !(src[p] === '{' && depth[p] === 0)) p++;
  let q = p + 1;
  while (q < src.length && !(src[q] === '}' && depth[q] === 0)) q++;
  const endLine = lineOf(q);
  // 交叉校验旧算法：下一个列首 }
  let legacy = li; while (legacy + 1 < lines.length && !/^\}/.test(lines[legacy])) legacy++;
  if (legacy !== endLine) failures.push(`${m[1]}() 范围判定不一致：括号法到 L${endLine + 1}，列首法到 L${legacy + 1}`);
  ranges.push({ name: m[1], start: li, end: endLine });
}

const nestedRe = [
  /^\s+(?:async\s+)?function\s+(\w+)\s*\(/,
  /^\s+(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/,
];
let nestedCount = 0;
for (const r of ranges) {
  for (let i = r.start + 1; i < r.end; i++) {
    const m = nestedRe.map(re => lines[i].match(re)).find(Boolean);
    if (!m) continue;
    nestedCount++;
    const nested = m[1];
    const call = new RegExp('(?<![\\w.$])' + nested + '\\s*\\(');
    lines.forEach((text, j) => {
      if (j >= r.start && j <= r.end) return;
      if (/^\s*\/\//.test(text)) return;
      if (call.test(text)) failures.push(`${nested}() 声明在 ${r.name}()（L${i + 1}）内，却在外部 L${j + 1} 被调用`);
    });
  }
}

if (failures.length) {
  for (const f of failures) console.log('FAIL ' + f);
  process.exit(1);
}
console.log(`PASS frontend-scope：${ranges.length} 个顶层函数、${nestedCount} 个嵌套函数，未发现嵌套函数被外部调用`);
