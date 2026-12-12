#!/usr/bin/env node
// One explicit project turn. No server, background queue, arbitrary session id or --last.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const digest = value => createHash('sha256').update(value).digest('hex');
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(s);
const usage = 'node engineering.mjs start|resume|status|close --project DIR --member ID --profile LABEL\n' +
  'start/resume: --model MODEL --effort LEVEL [--timeout SECONDS] [--fast] < task.txt\n' +
  '仅限可信项目。profile 是手动区分登录身份的非敏感代号，不能切换或验证登录。换号前 close。';
function save(file, record) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(record) + '\n', { flag:'wx', mode:0o600, flush:true });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, {force:true}); }
}
export function optionsFor(argv) {
  const {values, positionals} = parseArgs({args:argv, allowPositionals:true, options:{
    project:{type:'string'}, member:{type:'string'}, profile:{type:'string'},
    model:{type:'string'}, effort:{type:'string'}, fast:{type:'boolean'}, timeout:{type:'string'}
  }});
  if (positionals.length !== 1 || !['start','resume','status','close'].includes(positionals[0])) throw Error(usage);
  return {...values, action:positionals[0]};
}
export async function dispatch(o, prompt, {members, run, home = path.join(os.homedir(),'.teamai','engineering')}) {
  const {action,member,profile,model,effort,fast=false} = o;
  if (!['start','resume','status','close'].includes(action) || !o.project || !member ||
      !Object.hasOwn(members,member) || !validId(profile)) throw Error(usage);
  const def = members[member];
  const project = fs.realpathSync.native(o.project);
  if (!fs.statSync(project).isDirectory()) throw Error('项目应为目录');
  const canonical = process.platform === 'win32' ? project.toLowerCase() : project;
  const slot = digest(JSON.stringify([canonical,member]));
  const file = path.join(home,slot+'.json'), lock = file+'.lock';
  const binding = digest(JSON.stringify([slot,profile,def.runner,def.bin||'',def.workspace||'']));
  const takingTurn = action === 'start' || action === 'resume';
  const timeout = Number(o.timeout ?? (effort==='persistent' ? 3600 : 1800));
  if (takingTurn) {
    if (!def.available || !validId(model) || !validId(effort) || model==='default' ||
        (effort==='default' && def.runner!=='dsh') || (fast && def.runner!=='codex') ||
        (effort==='persistent' && (def.runner!=='codex' || model!=='gpt-6.3-astra')) ||
        !Number.isInteger(timeout) || timeout<1 || timeout>3600) throw Error('请检查成员、模型、思考档和超时 (1..3600s)');
    if (!prompt?.trim() || prompt.includes('\0')) throw Error('请从 stdin 传入非空任务');
  }
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const read = () => {
    let s;
    try { s=JSON.parse(fs.readFileSync(file,'utf8')); }
    catch(e){ if(e.code==='ENOENT')return null; throw Error('状态损坏，请人工检查'); }
    if (s?.version!==1 || s.binding!==binding || !Number.isSafeInteger(s.turn) || s.turn<0 ||
      !['running','ready','blocked'].includes(s.phase)) throw Error('身份、环境或状态不匹配，拒绝接续');
    return s;
  };
  const summary = s => ({member,phase:s?.phase??'empty',turn:s?.turn??0,updated:s?.updated,
    model:s?.model,effort:s?.effort,fast:s?.fast,trace:s?.sessionId?digest(s.sessionId).slice(0,12):undefined});
  if (action==='status') return {...summary(read()),locked:fs.existsSync(lock),slot};
  try { fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600}); }
  catch(e){ if(e.code==='EEXIST')throw Error('该项目成员仍有执行锁，请核查进程与断点'); throw e; }
  try {
    const old=read();
    if (action==='close') {
      if (!old) throw Error('没有可关闭的关联');
      fs.unlinkSync(file);
      return {member,phase:'closed',turn:old.turn};
    }
    if (action==='start' && old) throw Error('已有记录，请先 status，再 resume 或 close');
    if (action==='resume' && (!old || old.phase!=='ready' || !validId(old.sessionId) ||
        old.model!==model || old.effort!==effort || old.fast!==fast)) throw Error('没有匹配的可续会话，请核查状态与参数');
    const sessionId=old?.sessionId??null;
    const stamp = () => new Date().toISOString();
    const record={version:1,binding,model,effort,fast,turn:old?.turn??0,phase:'running',updated:stamp()};
    save(file,record);
    let pid;
    try {
      const result=await run({member,model,effort,fast,sessionId,workingDirectory:project,
        turnKind:'engineering',requireSessionProof:true,timeoutMs:timeout*1000,turnId:randomUUID(),prompt,
        onEvent(e){if(e.type==='note' && e.payload?.kind==='process')pid=e.payload.pid;}});
      if (!validId(result.sessionId) || !result.text?.trim() ||
          result.resumed!==Boolean(sessionId) || (sessionId && result.sessionId!==sessionId))
        throw Error('会话标识或结果不匹配');
      const ready={...record,phase:'ready',turn:record.turn+1,updated:stamp(),sessionId:result.sessionId};
      save(file,ready);
      return {...summary(ready),resumed:result.resumed,elapsedMs:result.elapsedMs,text:result.text};
    } catch(e) {
      save(file,{...record,phase:'blocked',updated:stamp(),pid});
      const reason = /timeout|超时/i.test(e.message)?'超时':/session|会话/.test(e.message)?'会话回执异常':'执行异常';
      throw Error(reason+'，已冻结。先核查进程'+(pid?' '+pid:'')+'与项目产物，确认停止后 close，再从断点 start。',{cause:e});
    }
  } finally { fs.unlinkSync(lock); }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {
    if (process.argv.includes('--help')) console.log(usage);
    else {
      const opt=optionsFor(process.argv.slice(2));
      const {MEMBERS,runMemberTurn}=await import('./runners.mjs');
      const work=['start','resume'].includes(opt.action);
      if (work && process.stdin.isTTY) throw Error(usage);
      const prompt=work?fs.readFileSync(0,'utf8').replace(/^\uFEFF/,''):'';
      console.log(JSON.stringify(await dispatch(opt,prompt,{members:MEMBERS,run:runMemberTurn})));
    }
  } catch(e) { console.error(JSON.stringify({error:e.message})); process.exitCode=1; }
}
