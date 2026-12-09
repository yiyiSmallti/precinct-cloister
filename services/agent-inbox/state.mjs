import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {privateDirectory,readPrivate,verifyFile} from './storage.mjs';
import {randomUUID,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {uuid,eventId} from './codex.mjs';
import {assertProfileOrigin,decisionURL,loadInstance} from './instance.mjs';

export function openState(dir) {
  const {publicOrigin}=loadInstance();
  if(process.platform!=='win32') process.umask(0o077);
  privateDirectory(dir);
  for(const f of ['receiver.sqlite','receiver.sqlite-journal','receiver.sqlite-wal','receiver.sqlite-shm'])verifyFile(join(dir,f));
  const db=new DatabaseSync(join(dir,'receiver.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery(key TEXT PRIMARY KEY,id TEXT,generation INTEGER,phase TEXT,
      project_id TEXT,issue_id TEXT,attempt INTEGER DEFAULT 0,ack INTEGER DEFAULT 0,done INTEGER DEFAULT 0,
      UNIQUE(id,phase));`);
  const set=(k,v)=>db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(k,JSON.stringify(v));
  const get=k=>JSON.parse(db.prepare('SELECT v FROM settings WHERE k=?').get(k)?.v??'null');
  const proofFile=join(dir,'receiver.proof');
  try {
    if(get('publicOrigin')===null){
      db.exec('BEGIN IMMEDIATE');
      if(get('publicOrigin')===null){
        const old=get('receiver') || get('member') || get('binding') || get('credentialStore') ||
          verifyFile(proofFile) || verifyFile(join(dir,'oauth.json'));
        if(old)assertProfileOrigin({get},publicOrigin);
        set('publicOrigin',publicOrigin);
      }
      db.exec('COMMIT');
    }
    assertProfileOrigin({get},publicOrigin);
    if(!get('receiver')){
      if(!verifyFile(proofFile)){
        try{writeFileSync(proofFile,randomBytes(32).toString('base64url'),{flag:'wx',mode:0o600});}
        catch(e){if(e.code!=='EEXIST')throw e;}
      }
      db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)').run('receiver',JSON.stringify(randomUUID()));
    }
    const receiver=get('receiver'),proof=readPrivate(proofFile);
    if(!/^[\w-]{43}$/.test(proof))throw Error('Invalid receiver proof');
    return {db,dir,receiver,proof,set,get};
  } catch(error) {
    db.close();
    throw error;
  }
}
export async function exclusive(state){
  const path=join(state.dir,'owner.sqlite');
  verifyFile(path);verifyFile(path+'-journal');
  const lock=new DatabaseSync(path);
  try{lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');}
  catch{lock.close();throw Error('Receiver already running');}
  return ()=>lock.close();
}
export async function cycle(state, remote, adapter, onlyOffer) {
  const {publicOrigin}=loadInstance();
  assertProfileOrigin(state,publicOrigin);
  const db=state.db, receiver=state.receiver, member=state.get('member'), conversation=state.get('binding').conversation;
  const who=await remote('whoami',{});
  if(!member || who.member!==member || who.platform!=='cloister')throw Error('MCP member mismatch');
  const inbox=await remote('cloister_inbox',{receiver});
  if(!Array.isArray(inbox.items))throw Error('Invalid inbox');
  const active=new Set();
  for(const item of inbox.items) {
    if(onlyOffer && item.id!==onlyOffer)continue;
    const {id,phase,project_id,issue_id,generation}=item;
    if(![id,project_id,issue_id].every(x=>typeof x==='string' && uuid.test(x)) || !['offer','start'].includes(phase) ||
      !Number.isSafeInteger(generation)||generation<0 || item.decision_url!==decisionURL(publicOrigin,id,receiver))
      throw Error('Invalid offer envelope or destination');
    const key=eventId(member,receiver,conversation,id,generation,phase);
    const previous=db.prepare('SELECT generation,project_id,issue_id FROM delivery WHERE id=? LIMIT 1').get(id);
    if(previous && (previous.generation!==generation || previous.project_id!==project_id || previous.issue_id!==issue_id))
      throw Error('Offer identifier was reused');
    db.prepare('INSERT OR IGNORE INTO delivery(key,id,generation,phase,project_id,issue_id) VALUES (?,?,?,?,?,?)')
      .run(key,id,generation,phase,project_id,issue_id);
    active.add(key);
  }
  let failures=0;
  for(const row of db.prepare('SELECT * FROM delivery WHERE done=0 ORDER BY rowid').all()) {
    if(onlyOffer && row.id!==onlyOffer)continue;
    if(row.phase==='offer' && !row.attempt && !active.has(row.key))continue;
    try {await advance(row);}catch{failures++;}
  }
  if(failures)throw Error('One or more deliveries await recovery');
  async function advance(row){
    const {key,id,generation,phase,project_id,issue_id}=row;
    // No fields from an untrusted title/body or URL reach the pre-consent adapter.
    const e={key,id,generation,phase,member,receiver,conversation,project_id,issue_id,
      decision_url:decisionURL(publicOrigin,id,receiver)};
    const observed=await adapter.observe(e);
    const args={id,receiver};
    if(observed.status==='missing'){
      if(!observed.idle || (phase==='offer' && !active.has(key)))return;
      // A crash after a non-idempotent host submission must not start a second execution.
      // Other adapters explicitly guarantee persistent idempotence by event key.
      if(row.attempt && !adapter.idempotent)throw Error('Uncertain Codex submission; inspect the bound thread');
      if(phase==='start'){
        const task=await remote('cloister_task_claim',args);
        if(task.id!==id || task.issue_id!==issue_id || task.project_id!==project_id || task.generation!==generation ||
           task.assignee!==member || typeof task.title!=='string' || typeof task.body!=='string' || !['answer','code','file'].includes(task.kind))
          throw Error('Claim does not match this generation or member');
        e.task={title:task.title,body:task.body,kind:task.kind,repo:task.repo??null};
      }
      db.prepare('UPDATE delivery SET attempt=1 WHERE key=?').run(key);
      await adapter.send(e);
      return;
    }
    if(!row.attempt)throw Error('Adapter claimed a receipt before local dispatch');
    if(observed.status==='pending')return;
    if(!['displayed','finished'].includes(observed.status))throw Error('Invalid host receipt');
    if(!row.ack){
      const ack=await remote('cloister_delivery_ack',{...args,phase});
      if(ack.id!==id || ack.phase!==phase || ack.acknowledged!==true)throw Error('Invalid ACK receipt');
      db.prepare('UPDATE delivery SET ack=1,done=? WHERE key=?').run(phase==='offer'?1:0,key);
    }
    if(phase==='start' && observed.status==='finished') {
      const {state:result,summary}=observed;
      if(!['completed','failed'].includes(result) || typeof summary!=='string' || !summary.trim() || summary.length>16000)
        throw Error('Invalid execution report');
      const receipt=await remote('cloister_task_report',{...args,state:result,summary});
      if(receipt.id!==id || receipt.state!==result)throw Error('Invalid report receipt');
      db.prepare('UPDATE delivery SET done=1 WHERE key=?').run(key);
    }
  }
}
