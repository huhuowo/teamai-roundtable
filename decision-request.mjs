// Only an explicit, unquoted footer of a completed discussion turn can request a decision.
export function decisionRequest(msg) {
  if (!['sequential', 'parallel'].includes(msg?.mode) || msg.isPass || msg.system || msg.speaker === '用户') return null;
  const lines = (msg.text || '').trimEnd().split(/\r?\n/);
  const start = lines.findLastIndex(line => /^请你拍板[：:]/u.test(line));
  if (start < 0 || ![3, 4].includes(lines.length - start)) return null;
  let fence = null;
  for (const line of lines.slice(0, start)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!marker) continue;
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
  }
  if (fence) return null;
  const question = lines[start].slice(5).trim();
  const options = lines.slice(start + 1).map((line, i) => {
    const match = /^([ABC])[.、．]\s*(\S.*)$/u.exec(line);
    return match?.[1] === 'ABC'[i] ? match[2].trim() : '';
  });
  if (!question || question.length > 180 || options.some(x => !x || x.length > 240) || new Set(options).size !== options.length) return null;
  return { question, options };
}
