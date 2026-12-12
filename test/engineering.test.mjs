import {strict as a} from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {dispatch,optionsFor} from '../engineering.mjs';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'engineering-test-'));
const home=path.join(base,'meta');
const project=fs.mkdirSync(path.join(base,'a'),{recursive:true});
const project2=fs.mkdirSync(path.join(base,'b'),{recursive:true});
const def={runner:'codex',available:true};
const members={one:def,two:def};
const opts={project,member:'one',profile:'dev',model:'test',effort:'high'};
const run=async q=>{
  a.ok(q.requireSessionProof);
  a.equal(q.turnKind,'engineering');
  return {sessionId:q.sessionId??('fixture-'+q.member),resumed:!!q.sessionId,text:'answer-private'};
};
const call=(action,extra={},worker=run)=>dispatch({...opts,action,...extra},'prompt-private',{home,members,run:worker});
try {
  a.throws(()=>optionsFor(['resume','--last']));
  a.throws(()=>optionsFor(['resume','--sessionId','other']));
  await a.rejects(call('resume'),/没有匹配/);
  await a.rejects(call('start',{timeout:-1}));
  await a.rejects(call('start',{effort:'persistent'}));
  await a.rejects(call('start',{member:'constructor'}));
  a.equal((await call('status')).phase,'empty');
  const first=await call('start');
  a.equal(first.turn,1);
  a.equal(first.resumed,false);
  await a.rejects(call('start'),/已有记录/);
  for (const extra of [{project:project2},{member:'two'},{profile:'other'},{model:'b'},{effort:'low'},{fast:true}])
    await a.rejects(call('resume',extra));
  const next=await call('resume',{project:path.join(project,'.')},async q=>{
    a.equal(q.sessionId,'fixture-one');
    a.equal(q.prompt,'prompt-private');
    a.equal((await call('status')).locked,true);
    await a.rejects(call('resume'),/执行锁/);
    await a.rejects(call('close'),/执行锁/);
    return run(q);
  });
  a.equal(first.trace,next.trace);
  a.equal(next.turn,2);
  const slot=(await call('status')).slot;
  const file=path.join(home,slot+'.json');
  a.doesNotMatch(fs.readFileSync(file,'utf8'),/prompt-private|answer-private/);
  a.doesNotMatch(JSON.stringify(await call('status')),/fixture-one/);
  await call('start',{member:'two'});
  await call('close');
  a.equal((await call('status',{member:'two'})).turn,1);
  for(const fail of [async()=>{throw Error('timeout');},async()=>({sessionId:'other',resumed:true,text:'done'}),
      async()=>({resumed:true,text:'done'}),async()=>({sessionId:'fixture-one',resumed:true,text:''})]){
    await call('start');
    await a.rejects(call('resume',{},fail),/冻结/);
    a.equal((await call('status')).phase,'blocked');
    await a.rejects(call('resume'));
    await a.rejects(call('start'));
    await call('close');
  }
  fs.writeFileSync(file,'broken');
  await a.rejects(call('start'),/损坏/);
  console.log('PASS project / seat / profile isolation, explicit resume, lock, privacy, blocked and close');
} finally {fs.rmSync(base,{recursive:true,force:true});}
