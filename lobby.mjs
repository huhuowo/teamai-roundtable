import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

import { focusTab } from './focus-worker.mjs';
import { historyRecord, historyMarkdown, forkHistory } from './meeting-history.mjs';
const base = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.ROUNDTABLE_LOBBY_ROOT || base;
const rooms = path.join(root, '.rooms');
const port = Number(process.env.ROUNDTABLE_LOBBY_PORT || 3846);
const mainPort = Number(process.env.ROUNDTABLE_MAIN_PORT || 3847);
const origin = 'http://127.0.0.1:' + port;
const launching = new Map();
await fs.mkdir(rooms, { recursive: true });

function dataRoot(id) {
  if (id === 'main') return root;
  if (!/^(?:room-[a-z0-9_.-]+|[1-9][0-9]{0,4})$/i.test(id)) throw new Error('圆桌编号无效');
  return path.join(rooms, id);
}
async function live(id) {
  let candidate = mainPort;
  const root = dataRoot(id);
  if (id !== 'main') {
    try { candidate = JSON.parse(await fs.readFile(path.join(root, '.room-port.json'), 'utf8')).port; }
    catch { if (/^[0-9]+$/.test(id)) candidate = Number(id); else return null; }
  }
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65535) return null;
  const url = 'http://127.0.0.1:' + candidate;
  try {
    const read = route => fetch(url + route, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    let res = await read('/api/room-info');
    let info;
    if (res.ok) info = await res.json();
    else {
      res = await read('/api/state');
      if (!res.ok) return null;
      const state = await res.json();
      info = { topic: state.meeting.topic, minutesDir: state.paths.minutesDir, busy: state.busy };
    }
    if (!info.minutesDir || (id !== 'main' && path.resolve(info.minutesDir) !== path.join(root, 'minutes'))) return null;
    return { url, topic: info.topic, busy: Boolean(info.busy) };
  } catch { return null; }
}
async function openRoom(id) {
  const root = dataRoot(id);
  if (!(await fs.stat(root)).isDirectory()) throw new Error('找不到这张桌');
  const current = await live(id);
  if (current) return current.url;
  if (launching.has(id)) return launching.get(id);
  const job = (async () => {
    const args = [path.join(base, 'server.mjs'), '--no-open', '--port', id === 'main' ? String(mainPort) : '0'];
    if (id !== 'main' || root !== base) args.push('--data', root);
    const child = spawn(process.execPath, args, { cwd: base, detached: true, windowsHide: true, stdio: 'ignore' });
    let failure;
    child.on('error', error => { failure = error; });
    child.unref();
    for (let i = 0; i < 110; i++) {
      if (failure) throw failure;
      const ready = await live(id);
      if (ready) return ready.url;
      if (child.exitCode !== null) break;
      await wait(300);
    }
    throw new Error('圆桌启动未完成，请回厅堂重新进入');
  })();
  launching.set(id, job);
  try { return await job; } finally { launching.delete(id); }
}
async function listRooms() {
  const dirs = await fs.readdir(rooms, { withFileTypes: true });
  const entries = await Promise.all(dirs.filter(d => d.isDirectory() && /^(?:room-[a-z0-9_.-]+|[1-9][0-9]{0,4})$/i.test(d.name))
    .map(async d => ({ id: d.name, time: (await fs.stat(dataRoot(d.name))).birthtimeMs })));
  entries.sort((a,b) => a.time - b.time || a.id.localeCompare(b.id));
  return Promise.all(['main', ...entries.map(e => e.id)].map(async (id,i) => {
    const state = await live(id);
    const archived = id !== 'main' && await fs.stat(path.join(dataRoot(id),'.archived')).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    return { id, archived, label: i ? '圆桌 ' + (i+1) : '主桌', topic: state?.topic || '',
      status: state ? (state.busy ? '讨论中' : '已打开') : '可进入' };
  }));
}
async function openLobbyWindow() {
  if (await focusTab(port) !== 'missing') return;
  const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', origin], { detached: true, windowsHide: true, stdio: 'ignore' });
  child.on('error', () => {}); child.unref();
}
const server = http.createServer(async (req,res) => {
  const reply = (status, type, body) => { res.writeHead(status, { 'Content-Type':type, 'Cache-Control':'no-store' }); res.end(body); };
  try {
    if (req.headers.host !== '127.0.0.1:' + port) return reply(403,'text/plain','Forbidden');
    const url = new URL(req.url, origin);
    if (req.method === 'POST' && url.pathname === '/return') {
      const sender = req.headers.origin || '';
      const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)$/.exec(sender);
      if (!match) return reply(403,'text/plain','Forbidden');
      const senderPort = Number(match[1]);
      const roomDirs = await fs.readdir(rooms,{withFileTypes:true});
      let known = senderPort === mainPort;
      for (const dir of roomDirs) {
        if (known) break;
        if (!dir.isDirectory() || !/^(?:room-[a-z0-9_.-]+|[1-9][0-9]{0,4})$/i.test(dir.name)) continue;
        try {
          const meta = JSON.parse(await fs.readFile(path.join(rooms,dir.name,'.room-port.json'),'utf8'));
          known = meta.port === senderPort;
        } catch(error) { if (error.code !== 'ENOENT') throw error; known = Number(dir.name) === senderPort; }
      }
      if (!known) return reply(403,'text/plain','Forbidden');
      res.setHeader('Access-Control-Allow-Origin',sender);
      await openLobbyWindow();
      return reply(200,'application/json','{}');
    }
    if (req.method === 'GET' && url.pathname === '/') return reply(200,'text/html; charset=utf-8',await fs.readFile(path.join(base,'public','lobby.html')));
    if (req.method === 'GET' && url.pathname === '/rooms') return reply(200,'application/json',JSON.stringify(await listRooms()));
    if (req.method === 'GET' && url.pathname === '/history') {
      const folder = path.join(dataRoot(url.searchParams.get('room')), '.meetings');
      const entries = await fs.readdir(folder,{withFileTypes:true}).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const rows = entries.filter(e => e.isDirectory()).map(e => {
        try {
          const record = historyRecord(path.dirname(folder),e.name);
          const last = record.messages.findLast(m => m.speaker !== '系统' && m.text?.trim());
          return { id:e.name, topic:record.topic, metrics:record.metrics, createdAt:record.createdAt, last:last?.text.slice(0,100) || '' };
        } catch(error) { return {id:e.name,topic:'记录无法读取',error:error.message}; }
      });
      rows.sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return reply(200,'application/json',JSON.stringify(rows));
    }
    if (req.method === 'GET' && url.pathname === '/transcript') {
      const record = historyRecord(dataRoot(url.searchParams.get('room')),url.searchParams.get('id'));
      if (url.searchParams.has('download')) res.setHeader('Content-Disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(record.topic + '-' + record.id.slice(0,8) + '.md'));
      return reply(200,'text/plain; charset=utf-8',historyMarkdown(record));
    }
    if (req.method === 'POST' && req.headers.origin === origin) {
      if (url.pathname === '/focus') {
        await openLobbyWindow();
        return reply(200,'application/json','{}');
      }
      if (url.pathname.startsWith('/archive/') || url.pathname.startsWith('/unarchive/')) {
        const [,action,id] = url.pathname.split('/');
        if (!id || id === 'main') return reply(400,'text/plain; charset=utf-8','主桌始终保留在列表');
        const marker = path.join(dataRoot(id),'.archived');
        if (action === 'archive') {
          if (launching.has(id) || await live(id)) return reply(409,'text/plain; charset=utf-8','请先关闭房间');
          await fs.writeFile(marker,'');
        } else await fs.rm(marker,{force:true});
        return reply(200,'application/json','{}');
      }
      if (url.pathname.startsWith('/close/')) {
        const current = await live(url.pathname.slice(7));
        if (current) {
          const response = await fetch(current.url + '/api/shutdown?keepRecoverable=1', { method:'POST' });
          if (!response.ok) return reply(response.status,'text/plain; charset=utf-8','房间有进行中的工作，请稍后关闭');
        }
        return reply(200,'application/json','{}');
      }
      if (url.pathname === '/continue') {
        const root = dataRoot(url.searchParams.get('room'));
        const fork = forkHistory(rooms, historyRecord(root, url.searchParams.get('id')), root);
        const target = await openRoom(fork.room);
        const result = await fetch(target + '/api/meeting/recover', {method:'POST',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({meetingId:fork.id})});
        if (!result.ok) throw new Error('续聊房间已保留，请进入新桌恢复');
        return reply(201,'application/json',JSON.stringify({url:target}));
      }
      if (url.pathname.startsWith('/activate/')) {
        const roomUrl = await openRoom(url.pathname.slice(10));
        const status = await focusTab(new URL(roomUrl).port);
        return reply(200,'application/json',JSON.stringify({status, url:roomUrl}));
      }
      if (url.pathname === '/create') {
        const count = Number(url.searchParams.get('count'));
        if (!Number.isInteger(count) || count < 1 || count > 50) return reply(400,'text/plain; charset=utf-8','每次可建 1 到 50 张桌');
        for (let i = 0; i < count; i++) await fs.mkdtemp(path.join(rooms, 'room-'));
        return reply(201,'application/json',JSON.stringify({ count }));
      }
      if (url.pathname.startsWith('/enter/')) {
        const location = await openRoom(url.pathname.slice(7));
        res.writeHead(303,{ Location:location }); return res.end();
      }
    }
    reply(404,'text/plain','Not found');
  } catch { reply(503,'text/plain; charset=utf-8','圆桌暂未就绪，请回到厅堂再进入一次。'); }
});
server.on('error', async error => {
  if (error.code !== 'EADDRINUSE') throw error;
  const existing = await fetch(origin + '/rooms').catch(() => null);
  if (existing?.ok && Array.isArray(await existing.json().catch(() => null))) {
    const result = await fetch(origin + '/focus', { method:'POST', headers:{origin} });
    if (!result.ok && !process.argv.includes('--no-open')) { await openLobbyWindow(); process.exit(0); }
  }
  else process.exitCode = 1;
});
server.listen(port,'127.0.0.1',() => { if (!process.argv.includes('--no-open')) openLobbyWindow(); });
