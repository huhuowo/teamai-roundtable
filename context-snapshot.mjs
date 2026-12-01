import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function buildBundle(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 20) {
    throw new Error('快照须包含 1 至 20 份文件');
  }
  let total = 0;
  const seen = new Set();
  const entries = files.map(({ relativePath, bytes }) => {
    if (typeof relativePath !== 'string' || relativePath.length > 1024 ||
        relativePath.split('/').some(segment => !segment || segment === '.' || segment === '..' ||
          /[\\:<>\"|?*\u0000-\u001f]/.test(segment) || /[ .]$/.test(segment))) {
      throw new Error('快照路径须为项目内相对文件路径');
    }
    const key = relativePath.toLowerCase();
    if (seen.has(key)) throw new Error('快照含重复路径');
    seen.add(key);
    if (!Buffer.isBuffer(bytes)) throw new TypeError('快照须使用文件原始字节');
    total += bytes.length;
    if (total > 256 * 1024) throw new Error('快照总大小超过 256 KiB');
    if (bytes.includes(0)) throw new Error('快照仅支持 UTF-8 文本');
    utf8.decode(bytes);
    return { relativePath, size: bytes.length, sha256: sha256(bytes), contentBase64: bytes.toString('base64') };
  }).sort((a, b) => a.relativePath < b.relativePath ? -1 : Number(a.relativePath > b.relativePath));
  const manifest = entries.map(({ relativePath, size, sha256: hash }) => ({ relativePath, size, sha256: hash }));
  const bundleHash = sha256(JSON.stringify(manifest));
  return { snapshotId: bundleHash, bundleHash, manifest, entries };
}

// files 已由调用方按配置校验来源。这里负责保存内容与验证完整性。
export async function saveContextSnapshot(directory, files) {
  const { snapshotId, bundleHash, manifest, entries } = buildBundle(files);
  const destination = path.join(directory, snapshotId + '.json');
  const temporary = path.join(directory, '.snapshot-' + randomUUID() + '.tmp');
  await fs.mkdir(directory, { recursive: true });
  try {
    const handle = await fs.open(temporary, 'wx');
    try {
      await handle.writeFile(JSON.stringify({ entries }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      // Create the final entry atomically without replacing an existing snapshot.
      await fs.link(temporary, destination);
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      try {
        await loadContextSnapshot(directory, { snapshotId, bundleHash, manifest });
      } catch (verificationError) {
        if (verificationError.code === 'ENOENT') throw error;
        throw verificationError;
      }
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return { snapshotId, bundleHash, manifest };
}

export async function loadContextSnapshot(directory, reference) {
  const { snapshotId, bundleHash, manifest } = reference;
  if (typeof snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(snapshotId) || snapshotId !== bundleHash) {
    throw new Error('无效的上下文快照引用');
  }
  const file = path.join(directory, snapshotId + '.json');
  const { entries } = JSON.parse(await fs.readFile(file, 'utf8'));
  const files = entries.map(({ relativePath, contentBase64 }) => ({
    relativePath, bytes: Buffer.from(contentBase64, 'base64'),
  }));
  const actual = buildBundle(files);
  if (actual.bundleHash !== bundleHash || JSON.stringify(actual.manifest) !== JSON.stringify(manifest)) {
    throw new Error('上下文快照完整性校验失败');
  }
  return files;
}
