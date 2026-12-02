import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { appendEvent, readEvents } from '../eventlog.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(),'roundtable-lobby-'));
const probe = net.createServer().listen(0,'127.0.0.1');
await once(probe,'listening');
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = 'http://127.0.0.1:' + port;
const room = 'room-fixture';
const data = path.join(root,'.rooms',room);
const meeting = 'previous';
const source = { id:meeting, topic:'同名会议', createdAt:'2026-01-01T10:00:00Z', week:'2026week1',
  activeMembers:[], memberOrder:[], memberSettings:{} };
appendEvent(meeting,{type:'meeting_start',payload:source},data);
appendEvent(meeting,{type:'user_message',payload:{message:{id:'one',speaker:'用户',text:'记住这句',ts:source.createdAt}}},data);
const snapshot = {id:'task',status:'returned',revision:3,dispatchId:3};
appendEvent(meeting,{type:'meeting_config',payload:{tasks:[snapshot]}},data);
appendEvent(meeting,{type:'meeting_config',payload:{tasks:[snapshot]}},data);
appendEvent(meeting,{type:'final',payload:{reviewDecision:{id:'task',action:'return',revision:4}}},data);
appendEvent(meeting,{type:'meeting_config',payload:{tasks:[{...snapshot,revision:5,dispatchId:5}]}},data);
appendEvent(meeting,{type:'meeting_end',payload:{reason:'new-meeting'}},data);
appendEvent('current',{type:'meeting_start',payload:{...source,id:'current',createdAt:'2026-01-02T10:00:00Z'}},data);
const before = readEvents(meeting,data);
const lobby = spawn(process.execPath,[fileURLToPath(new URL('../lobby.mjs',import.meta.url)),'--no-open'],{
  windowsHide:true,env:{...process.env,ROUNDTABLE_LOBBY_ROOT:root,ROUNDTABLE_LOBBY_PORT:String(port)},
});
let forkUrl;
try {
  let ready = false;
  for(let i=0;i<80;i++){try { if ((await fetch(origin)).ok) { ready=true; break; } } catch {} await wait(100); }
  assert.ok(ready);
  const q = '?room=' + room + '&id=' + meeting;
  const rows = await (await fetch(origin+'/history'+q)).json();
  assert.deepEqual(rows.map(row=>row.id),['current','previous']);
  assert.equal(rows[1].metrics.reworks,2);
  assert.equal(rows[1].last,'记住这句');
  const download = await fetch(origin+'/transcript'+q+'&download=1');
  assert.match(download.headers.get('content-disposition'),/attachment/);
  assert.match(await download.text(),/记住这句/);
  const post = url => fetch(origin+url,{method:'POST',headers:{origin}});
  const fork = await post('/continue'+q);
  assert.equal(fork.status,201,await fork.clone().text());
  forkUrl=(await fork.json()).url;
  const state=await (await fetch(forkUrl+'/api/state')).json();
  assert.notEqual(state.meeting.id,meeting);
  assert.equal(state.meeting.messages[0].text,'记住这句');
  const entries=await (await fetch(origin+'/rooms')).json();
  const newRoom=entries.find(entry=>entry.topic==='同名会议 · 续聊');
  assert.ok(newRoom);
  assert.equal((await post('/close/'+newRoom.id)).status,200);
  assert.equal((await post('/archive/'+room)).status,200);
  assert.ok((await (await fetch(origin+'/rooms')).json()).find(r=>r.id===room).archived);
  assert.equal((await (await fetch(origin+'/history'+q)).json()).length,2);
  assert.equal((await post('/unarchive/'+room)).status,200);
  assert.deepEqual(readEvents(meeting,data),before);
  assert.equal(readEvents('current',data).length,1);
  console.log('PASS 同名历史、原文导出、独立续聊、关闭房间保留记录');
} finally {
  if(forkUrl) await fetch(forkUrl+'/api/shutdown?keepRecoverable=1',{method:'POST'}).catch(()=>{});
  lobby.kill();
  await wait(600);
  if(path.dirname(root)===os.tmpdir() && path.basename(root).startsWith('roundtable-lobby-'))
    await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
