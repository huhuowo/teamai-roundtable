import fs from 'node:fs/promises';
import path from 'node:path';

const imageTypes = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

const textTypes = new Map([
  ['.md', 'text/plain; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.json', 'text/plain; charset=utf-8'],
  ['.mjs', 'text/plain; charset=utf-8'],
  ['.js', 'text/plain; charset=utf-8'],
  ['.ts', 'text/plain; charset=utf-8'],
  ['.css', 'text/plain; charset=utf-8'],
  ['.csv', 'text/plain; charset=utf-8'],
  ['.log', 'text/plain; charset=utf-8'],
  ['.yaml', 'text/plain; charset=utf-8'],
  ['.yml', 'text/plain; charset=utf-8'],
]);

function safeSegment(segment) {
  return Boolean(segment) && segment === segment.trim() &&
    !segment.includes('..') && !/[\\:<>|"*?%\u0000-\u001f]/u.test(segment) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(segment);
}

function isHiddenOrBackup(segment) {
  return segment.startsWith('.') || /\.bak(?:$|-)/iu.test(segment);
}

function isBelow(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function readWhitelistedFile(rootDir, segments, allowedTypes) {
  if (!rootDir || !segments.length) return null;
  if (segments.some(segment => !safeSegment(segment) || isHiddenOrBackup(segment))) return null;
  const ext = path.extname(segments[segments.length - 1]).toLowerCase();
  const mime = allowedTypes.get(ext);
  if (!mime) return null;

  try {
    const root = await fs.realpath(rootDir);
    const target = await fs.realpath(path.join(root, ...segments));
    if (!isBelow(root, target) || !(await fs.stat(target)).isFile()) return null;
    return { mime, bytes: await fs.readFile(target) };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

export async function getRoundtableImage(url, { stickerRoot, meetingsRoot, activeMeetingId }) {
  const sticker = url.pathname === '/api/sticker';
  const requestedId = url.searchParams.get('meetingId') ?? activeMeetingId;
  if (!sticker && (!activeMeetingId || requestedId !== activeMeetingId || !safeSegment(requestedId))) return null;

  const file = url.searchParams.get(sticker ? 'name' : 'file') ?? '';
  const segments = file.split('/');
  if (sticker && segments.length !== 1) return null;
  if (!sticker) {
    try {
      const base = await fs.realpath(meetingsRoot);
      const expectedRoot = path.join(base, requestedId, 'materials');
      const realRoot = await fs.realpath(expectedRoot);
      if (path.relative(expectedRoot, realRoot) !== '') return null;
      return await readWhitelistedFile(realRoot, segments, imageTypes);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
      throw error;
    }
  }
  return await readWhitelistedFile(stickerRoot, segments, imageTypes);
}

export async function getRoundtableAsset(url, { stickerRoot, meetingsRoot, minutesRoot, codeRoot, activeMeetingId }) {
  if (url.pathname === '/api/sticker' || url.pathname === '/api/material') {
    return await getRoundtableImage(url, { stickerRoot, meetingsRoot, activeMeetingId });
  }
  if (url.pathname !== '/api/file') return null;

  const scope = url.searchParams.get('scope') ?? '';
  const rawPath = (url.searchParams.get('path') ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = rawPath.split('/').filter(Boolean);
  if (!segments.length) return null;

  if (scope === 'minutes') {
    const allowed = new Map([
      ['.md', textTypes.get('.md')],
      ['.txt', textTypes.get('.txt')],
      ['.json', textTypes.get('.json')],
    ]);
    return await readWhitelistedFile(minutesRoot, segments, allowed);
  }

  if (scope === 'material') {
    const requestedId = url.searchParams.get('meetingId') ?? activeMeetingId;
    if (!activeMeetingId || requestedId !== activeMeetingId || !safeSegment(requestedId)) return null;
    try {
      const base = await fs.realpath(meetingsRoot);
      const expectedRoot = path.join(base, requestedId, 'materials');
      const realRoot = await fs.realpath(expectedRoot);
      if (path.relative(expectedRoot, realRoot) !== '') return null;
      const allowed = new Map([...imageTypes, ...textTypes]);
      return await readWhitelistedFile(realRoot, segments, allowed);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null;
      throw error;
    }
  }

  if (scope === 'code') {
    // 严格限制只读代码范围：仅允许根目录单层文件或 public/ 下单层文件，禁止 .meetings/.env/.bak 及 html
    const inRoot = segments.length === 1;
    const inPublic = segments.length === 2 && segments[0].toLowerCase() === 'public';
    if (!inRoot && !inPublic) return null;
    return await readWhitelistedFile(codeRoot, segments, textTypes);
  }

  return null;
}
