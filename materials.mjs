import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const DOC_EXTS = new Set(['.md', '.txt', '.json', '.js', '.mjs', '.ts', '.css', '.csv', '.log', '.yaml', '.yml']);
export const ALLOWED_EXTS = new Set([...IMAGE_EXTS, ...DOC_EXTS]);
export const MAX_MATERIAL_BYTES = 10 * 1024 * 1024; // 10MB

function safeMeetingId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{4,80}$/.test(id);
}

function sanitizeBaseName(rawName) {
  const base = path.basename(String(rawName || '').trim());
  const ext = path.extname(base).toLowerCase();
  const stemRaw = ext ? base.slice(0, -ext.length) : base;
  let stem = stemRaw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, '_')
    .replace(/\.+/g, '_')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .slice(0, 80);
  if (!stem || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(stem)) {
    stem = 'material';
  }
  return { stem, ext };
}

async function atomicWrite(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, filePath);
}

async function ensureMaterialsDir(meetingsRoot, meetingId) {
  if (!safeMeetingId(meetingId)) throw new Error('无效的会议 ID');
  const dir = path.join(meetingsRoot, meetingId, 'materials');
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function readIndexFile(materialsDir) {
  const indexPath = path.join(materialsDir, 'index.json');
  try {
    const raw = await fs.readFile(indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    return [];
  }
}

function buildEntryUrls(storedName, isImage) {
  const encoded = encodeURIComponent(storedName);
  const previewUrl = isImage
    ? `/api/material?file=${encoded}`
    : `/api/file?scope=material&path=${encoded}`;
  const markdownSnippet = isImage
    ? `![${storedName}](materials/${storedName})`
    : `[${storedName}](/api/file?scope=material&path=${encoded})`;
  return { previewUrl, markdownSnippet };
}

// 同一场会议的保存串行执行（agentA 2026-11-30 补锁）：并发时「判重名→写文件」「读→写 index.json」会互相覆盖。
// 实测未加锁：12 路同名并发 5 轮，60 份内容被覆盖 37 份、29 次 EPERM，index.json 只剩 1 条。
const saveChains = new Map();
export function saveMaterial(args) {
  const key = String(args?.meetingsRoot) + '\u0000' + String(args?.meetingId);
  const run = (saveChains.get(key) || Promise.resolve()).then(() => saveMaterialUnlocked(args));
  const tail = run.catch(() => {});
  saveChains.set(key, tail);
  tail.then(() => { if (saveChains.get(key) === tail) saveChains.delete(key); });
  return run;
}

async function saveMaterialUnlocked({
  meetingsRoot,
  meetingId,
  filename,
  contentBase64,
  uploader = '用户',
  taskId = null,
}) {
  const { stem, ext } = sanitizeBaseName(filename);
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error(`不支持的文件类型：${ext || '(无后缀)'}（允许图片或文本/文档）`);
  }

  const rawB64 = String(contentBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!rawB64) throw new Error('文件内容为空');
  const buf = Buffer.from(rawB64, 'base64');
  if (!buf.length) throw new Error('文件内容解码失败');
  if (buf.length > MAX_MATERIAL_BYTES) {
    throw new Error(`文件过大（最大 ${Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)}MB）`);
  }

  const materialsDir = await ensureMaterialsDir(meetingsRoot, meetingId);
  let storedName = `${stem}${ext}`;
  let candidatePath = path.join(materialsDir, storedName);
  let seq = 2;
  while (true) {
    try {
      await fs.access(candidatePath);
      storedName = `${stem}-${seq}${ext}`;
      candidatePath = path.join(materialsDir, storedName);
      seq += 1;
    } catch {
      break;
    }
  }

  await atomicWrite(candidatePath, buf);

  const isImage = IMAGE_EXTS.has(ext);
  const { previewUrl, markdownSnippet } = buildEntryUrls(storedName, isImage);
  const entry = {
    id: crypto.randomUUID(),
    filename: path.basename(String(filename || storedName)),
    storedName,
    ext,
    isImage,
    size: buf.length,
    uploader: String(uploader || '用户'),
    taskId: taskId ? String(taskId) : null,
    uploadedAt: new Date().toISOString(),
    localPath: candidatePath,
    previewUrl,
    markdownSnippet,
  };

  const list = await readIndexFile(materialsDir);
  list.push(entry);
  await atomicWrite(path.join(materialsDir, 'index.json'), JSON.stringify(list, null, 2));
  return entry;
}

export async function listMaterials({ meetingsRoot, meetingId, taskId = null }) {
  if (!safeMeetingId(meetingId)) return [];
  const materialsDir = path.join(meetingsRoot, meetingId, 'materials');
  let diskFiles = [];
  try {
    diskFiles = await fs.readdir(materialsDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const existingSet = new Set(
    diskFiles.filter((name) => name !== 'index.json' && !name.startsWith('.') && !name.includes('.tmp-')),
  );

  const indexed = await readIndexFile(materialsDir);
  const byStored = new Map();
  const result = [];

  for (const item of indexed) {
    if (!item || !item.storedName || !existingSet.has(item.storedName)) continue;
    byStored.set(item.storedName, true);
    const ext = path.extname(item.storedName).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const { previewUrl, markdownSnippet } = buildEntryUrls(item.storedName, isImage);
    result.push({
      ...item,
      ext,
      isImage,
      localPath: path.join(materialsDir, item.storedName),
      previewUrl,
      markdownSnippet,
    });
  }

  // 自动收录直接放入 materials/ 目录的合法白名单文件
  for (const name of existingSet) {
    if (byStored.has(name)) continue;
    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) continue;
    const fp = path.join(materialsDir, name);
    try {
      const st = await fs.stat(fp);
      if (!st.isFile()) continue;
      const isImage = IMAGE_EXTS.has(ext);
      const { previewUrl, markdownSnippet } = buildEntryUrls(name, isImage);
      result.push({
        id: `disk-${name}`,
        filename: name,
        storedName: name,
        ext,
        isImage,
        size: st.size,
        uploader: '磁盘收录',
        taskId: null,
        uploadedAt: st.mtime.toISOString(),
        localPath: fp,
        previewUrl,
        markdownSnippet,
      });
    } catch {
      // ignore
    }
  }

  if (taskId) {
    return result.filter((m) => m.taskId === String(taskId));
  }
  return result;
}
