import fs from 'node:fs';
import path from 'node:path';
import { normalizeWritablePaths } from './meeting-tasks.mjs';

function fileKeys(root, relativePath) {
  let target = root;
  const segments = relativePath.split('/');
  for (let index = 0; index < segments.length; index++) {
    target = path.join(target, segments[index]);
    try {
      target = fs.realpathSync.native(target);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) || fs.lstatSync(target, { throwIfNoEntry: false })) throw error;
      target = path.join(target, ...segments.slice(index + 1));
      break;
    }
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('声明的可写文件指向工作区外');
    }
    if (index < segments.length - 1 && !fs.statSync(target).isDirectory()) {
      throw new Error('可写路径的父级必须是目录');
    }
  }
  const stats = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  if (stats && !stats.isFile()) throw new Error('可写路径必须指向文件');
  const keys = ['path:' + target.toLowerCase()];
  if (stats?.ino) keys.push('file:' + stats.dev + ':' + stats.ino);
  return keys;
}

export class TaskReservations {
  #members = new Set();
  #cards = new Set();
  #files = new Set();

  reserve({ recipient, taskId, role, workspaceRoot, writablePaths }) {
    if (this.#members.has(recipient)) return { conflict: 'member' };
    if (this.#cards.has(taskId)) return { conflict: 'card' };

    const paths = role === 'executor' ? normalizeWritablePaths(writablePaths) : [];
    const root = paths.length ? fs.realpathSync.native(workspaceRoot) : null;
    const keys = new Set(paths.flatMap(relativePath => fileKeys(root, relativePath)));
    if ([...keys].some(key => this.#files.has(key))) return { conflict: 'file' };

    this.#members.add(recipient);
    this.#cards.add(taskId);
    for (const key of keys) this.#files.add(key);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.#members.delete(recipient);
        this.#cards.delete(taskId);
        for (const key of keys) this.#files.delete(key);
      },
    };
  }
}
