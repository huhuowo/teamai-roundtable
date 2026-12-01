// 圆桌 v3 本地零外链安全 Markdown 渲染器（ES Module，浏览器与 Node 通用）
// 特性：标题/列表/代码块/行内代码/表格/引用/粗斜体/安全链接 + 原始 HTML 彻底转义防 XSS
//       + 安全白名单本地图片映射（仅放行共用表情包目录与本场材料包）

// v3.1 配置外置（agentA 2026-12-01）：本机目录不再写死，由服务端 /api/state 的 paths 下发，
// 前端调用 configureRendererPaths 后才放行对应的本地路径；未配置时只认 /stickers/ 与 /api/sticker。
const BASE_STICKER_PREFIXES = ['/stickers/', '/api/sticker?name='];
let STICKER_PREFIXES = [...BASE_STICKER_PREFIXES];
let MINUTES_PREFIX = null;
let CODE_PREFIX = null;

function toPrefix(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const p = dir.trim().replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  return p.toLowerCase();
}

export function configureRendererPaths({ stickerDir, minutesDir, codeDir } = {}) {
  const sticker = toPrefix(stickerDir);
  STICKER_PREFIXES = [...BASE_STICKER_PREFIXES];
  if (sticker) STICKER_PREFIXES.unshift(`file:///${sticker}`, `file:///${encodeURI(sticker).toLowerCase()}`, sticker);
  MINUTES_PREFIX = toPrefix(minutesDir);
  CODE_PREFIX = toPrefix(codeDir);
}

const ALLOWED_IMG_EXT = /\.(png|jpe?g|webp|gif)$/i;

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * 校验并映射白名单图片路径；非白名单或含路径穿越返回 null
 * @param {string} rawUrl
 * @param {{ meetingId?: string }} [opts]
 * @returns {{ src: string, kind: 'sticker'|'material' } | null}
 */
export function resolveWhitelistedImage(rawUrl, opts = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();

  // 1. 表情包白名单
  for (const prefix of STICKER_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const rest = safeDecode(normalized.slice(prefix.length)).trim();
      if (!rest || rest.includes('..') || rest.includes('/') || rest.includes('\\')) return null;
      if (!ALLOWED_IMG_EXT.test(rest)) return null;
      return { src: `/api/sticker?name=${encodeURIComponent(rest)}`, kind: 'sticker' };
    }
  }

  // 2. 本场材料包白名单（仅允许 materials/<basename> 或 /api/material?...）
  if (lower.startsWith('materials/') || lower.startsWith('./materials/')) {
    const rel = safeDecode(normalized.replace(/^\.\//, '').slice('materials/'.length)).trim();
    if (!rel || rel.includes('..') || rel.includes('\\') || rel.startsWith('/')) return null;
    if (!ALLOWED_IMG_EXT.test(rel)) return null;
    const qs = opts.meetingId
      ? `meetingId=${encodeURIComponent(opts.meetingId)}&file=${encodeURIComponent(rel)}`
      : `file=${encodeURIComponent(rel)}`;
    return { src: `/api/material?${qs}`, kind: 'material' };
  }

  return null;
}

const ALLOWED_CODE_EXT = /\.(mjs|js|css|md|json|txt)$/i;
const ALLOWED_MINUTES_EXT = /\.(md|txt|json)$/i;
const ALLOWED_MATERIAL_FILE_EXT = /\.(png|jpe?g|webp|gif|md|txt|json)$/i;

function isSafeRelSegments(rel) {
  if (!rel) return false;
  const parts = rel.split('/');
  return parts.length > 0 && parts.every((seg) => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.') && !/\.bak(?:$|-)/i.test(seg) && !/[\\:<>|"*?%]/u.test(seg));
}

export function resolveSafeHref(rawUrl, opts = {}) {
  const u = String(rawUrl || '').trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  if (/^\/api\/(?:sticker|material|file)\?/i.test(u)) return u;

  // 本地文件路径白名单映射到 /api/file 或 /api/sticker
  const normalized = safeDecode(u.replace(/\\/g, '/'));
  const stripped = normalized
    .replace(/^file:\/\/\//i, '')
    .replace(/^\/(?=[a-z]:\/)/i, '')
    .replace(/:(\d+)(?:-\d+)?$/, '');
  const lower = stripped.toLowerCase();

  // 1. 会议纪要白名单
  const minutesPrefix = MINUTES_PREFIX;
  if (minutesPrefix && lower.startsWith(minutesPrefix)) {
    const rel = stripped.slice(minutesPrefix.length);
    if (isSafeRelSegments(rel) && ALLOWED_MINUTES_EXT.test(rel)) {
      return `/api/file?scope=minutes&path=${encodeURIComponent(rel)}`;
    }
    return null;
  }

  // 2. 圆桌代码只读白名单（仅根目录单层文件或 public/ 单层文件，排除 .meetings/.env/.bak/.html）
  const codePrefix = CODE_PREFIX;
  if (codePrefix && lower.startsWith(codePrefix)) {
    const rel = stripped.slice(codePrefix.length);
    const parts = rel.split('/');
    const scopeOk = parts.length === 1 || (parts.length === 2 && parts[0].toLowerCase() === 'public');
    if (scopeOk && isSafeRelSegments(rel) && ALLOWED_CODE_EXT.test(rel)) {
      return `/api/file?scope=code&path=${encodeURIComponent(rel)}`;
    }
    return null;
  }

  // 3. 本场材料包白名单
  if (lower.startsWith('materials/') || lower.startsWith('./materials/')) {
    const rel = stripped.replace(/^\.\//, '').slice('materials/'.length);
    if (isSafeRelSegments(rel) && ALLOWED_MATERIAL_FILE_EXT.test(rel)) {
      const qs = opts.meetingId
        ? `scope=material&meetingId=${encodeURIComponent(opts.meetingId)}&path=${encodeURIComponent(rel)}`
        : `scope=material&path=${encodeURIComponent(rel)}`;
      return `/api/file?${qs}`;
    }
    return null;
  }

  // 4. 表情包白名单
  const img = resolveWhitelistedImage(u, opts);
  if (img) return img.src;

  return null;
}

function renderInline(rawLine, opts = {}) {
  // 先抽出行内代码，避免内部被误解析
  const codeTokens = [];
  let text = String(rawLine || '').replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 抽出图片 ![alt](url)
  const mediaTokens = [];
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
    const idx = mediaTokens.length;
    const resolved = resolveWhitelistedImage(url, opts);
    if (resolved) {
      const cls = resolved.kind === 'sticker' ? 'md-sticker' : 'md-material-img';
      mediaTokens.push(
        `<img class="${cls}" src="${escapeHtml(resolved.src)}" alt="${escapeHtml(alt)}" loading="lazy" />`
      );
    } else {
      mediaTokens.push(`<span class="md-blocked-img">[图片未在白名单: ${escapeHtml(alt || url)}]</span>`);
    }
    return `\u0000MEDIA${idx}\u0000`;
  });

  // 抽出链接 [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const idx = mediaTokens.length;
    const safeHref = resolveSafeHref(url, opts);
    if (safeHref) {
      mediaTokens.push(
        `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
      );
    } else {
      mediaTokens.push(`<span class="md-blocked-link" title="路径不在共享白名单">${escapeHtml(label)}（非共享路径）</span>`);
    }
    return `\u0000MEDIA${idx}\u0000`;
  });

  // 剩余文本做 HTML 转义（防 XSS）
  text = escapeHtml(text);

  // 粗体 / 斜体 / 删除线
  text = text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');

  // 还原 token
  text = text.replace(/\u0000MEDIA(\d+)\u0000/g, (_, i) => mediaTokens[Number(i)] || '');
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeTokens[Number(i)] || '');
  return text;
}

function isTableSeparator(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * 将 Markdown 文本渲染为安全 HTML 字符串
 * @param {string} markdown
 * @param {{ meetingId?: string }} [opts]
 * @returns {string}
 */
export function renderMarkdown(markdown, opts = {}) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fence = line.match(/^\s*```([\w-]*)\s*$/);
    if (fence) {
      const lang = fence[1] ? ` class="lang-${escapeHtml(fence[1])}"` : '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // 跳过闭合 ```
      out.push(`<pre><code${lang}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // 分隔线
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // 标题
    const heading = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (heading) {
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${renderInline(heading[2], opts)}</h${lvl}>`);
      i += 1;
      continue;
    }

    // 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h, opts)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows
            .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '', opts)}</td>`).join('')}</tr>`)
            .join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // 引用块
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${quoteLines.map((q) => renderInline(q, opts)).join('<br />')}</blockquote>`);
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''), opts)}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''), opts)}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 普通段落（合并连续普通行）
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,4}\s|>\s?|[-*+]\s+|\d+\.\s+|(?:---|\*\*\*|___)\s*$)/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(renderInline(lines[i], opts));
      i += 1;
    }
    out.push(`<p>${para.join('<br />')}</p>`);
  }

  return out.join('\n');
}
