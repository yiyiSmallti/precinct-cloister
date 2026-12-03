// Operator-only, one foreground QA session. Excluded from the downloadable client.
// Control directory is provided by the tester and may only contain their one authorized offer.
import {mkdir,mkdtemp,copyFile,chmod,stat,lstat,readFile,writeFile,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openState,exclusive,cycle} from './state.mjs';
import {connectRemote,forget,safeFailure} from './oauth.mjs';
import {Codex,CodexAdapter,uuid,eventId} from './codex.mjs';
const [control,helper,expectedMember]=process.argv.slice(2);
if(!control || !helper || !expectedMember || !isAbsolute(control) || !isAbsolute(helper))throw Error('Supply private control directory, local browser helper, and exact member');
const st=await lstat(control);
if(!st.isDirectory() || st.uid!==process.getuid() || st.mode&0o077)throw Error('Control directory must be private and owned by you');
const base=await mkdtemp('/tmp/cloister-public-receiver-');
const home=join(base,'codex'),workspace=join(base,'work'),socket=join(base,'socket');
let server,view,admin,adapter,remote,state,unlock;
const stopped=new AbortController();
for(const s of ['SIGINT','SIGTERM'])process.once(s,()=>stopped.abort());
const timeLimit=Date.now()+30*60_000;
async function until(fn){while(!stopped.signal.aborted && Date.now()<timeLimit){const r=await fn();if(r)return r;await delay(500);}throw Error('QA window closed');}
async function receipt(name,body){await writeFile(join(control,name+'.json'),JSON.stringify(body)+'\n',{flag:'wx',mode:0o600});}
let stage='qa_setup';
function enter(name){stage=name;console.log('QA stage='+name);}

try{
  await mkdir(home,{mode:0o700});await mkdir(workspace,{mode:0o700});
  // Private copy for the synthetic Codex task only; the receiver's OAuth never enters Codex.
  await copyFile(join(process.env.CODEX_HOME??join(homedir(),'.codex'),'auth.json'),join(home,'auth.json'));
  await chmod(join(home,'auth.json'),0o600);
  await writeFile(join(home,'config.toml'),'model="gpt-6.2-sol"\nmodel_reasoning_effort="low"\nfeedback.enabled=false\nanalytics.enabled=false\n[projects.'+JSON.stringify(workspace)+']\ntrust_level="trusted"\n');
  const env={...process.env,CODEX_HOME:home,TERM:'xterm-256color',RUST_LOG:'off'};
  server=spawn('codex',['app-server','--listen','unix://'+socket],{cwd:workspace,env,stdio:'ignore'});
  await until(()=>stat(socket).catch(()=>false));
  admin=new Codex(socket);await admin.init();
  const {thread}=await admin.rpc('thread/start',{cwd:workspace,sandbox:'workspace-write',approvalPolicy:'never'});
  enter('qa_setup');
  await admin.rpc('turn/start',{threadId:thread.id,input:[{type:'text',text:'Reply READY only. Do not use tools.',text_elements:[]}]});
  const history=async()=>(await admin.rpc('thread/read',{threadId:thread.id,includeTurns:true})).thread.turns;
  await until(async()=> (await history().catch(()=>[])).some(t=>t.status==='completed'));
  state=openState(join(base,'receiver'));unlock=await exclusive(state);
  state.set('member',expectedMember);state.set('binding',{type:'codex',conversation:thread.id,socket});
  remote=await connectRemote(state,true,helper,enter);
  // Register session + proof. No item is delivered until the control file selects exactly one.
  enter('cloister_inbox');
  const initial=await remote.call('cloister_inbox',{receiver:state.receiver});
  if(!Array.isArray(initial?.items))throw Error('Invalid inbox');
  enter('codex_adapter_init');
  adapter=new CodexAdapter(socket,thread.id);await adapter.init();
  enter('ready_receipt');
  await receipt('ready',{receiver:state.receiver,conversation:thread.id,member:expectedMember,version:execFileSync('codex',['--version'],{encoding:'utf8'}).trim()});
  enter('offer_selection');
  const item=await until(async()=>{try{return JSON.parse(await readFile(join(control,'offer.json'),'utf8'));}catch{return null;}});
  if(!uuid.test(item.id) || typeof item.offer_only!=='boolean' || !Number.isSafeInteger(item.generation) || item.generation<0)throw Error('Invalid offer selection');
  let shown=false,notified=false,done=false;
  view=spawn('python3',[join(import.meta.dirname,'acceptance-terminal.py'),socket,thread.id,item.id,workspace],{env,cwd:workspace,stdio:['ignore','pipe','ignore']});
  view.stdout.on('data',b=>{if(b.toString().includes('displayed'))shown=true;});
  enter('delivery');
  const call=async(name,args)=>{
    if(name==='cloister_task_claim' && (!notified || item.offer_only===true))throw Error('Outside QA authorization');
    const reply=await remote.call(name,args);
    if(name==='cloister_inbox'){
      reply.items=reply.items.filter(r=>r.id===item.id && r.generation===item.generation);
      if(item.offer_only===true)reply.items=reply.items.filter(r=>r.phase==='offer');
    }
    if(name==='cloister_task_report')done=true;
    return reply;
  };
  await until(async()=>{
    await cycle(state,call,adapter,item.id);
    const row=state.db.prepare("SELECT ack FROM delivery WHERE id=? AND generation=? AND phase='offer'").get(item.id,item.generation);
    if(shown && row?.ack && !notified){
      await receipt('displayed',{id:item.id,generation:item.generation,receiver:state.receiver,conversation:thread.id,
        assistantQuestion:true,terminalRendered:true,offerAck:true});notified=true;
    }
    return done || (notified && item.offer_only===true);
  });
  if(done){
    const key=eventId(expectedMember,state.receiver,thread.id,item.id,item.generation,'start');
    const turns=(await history()).filter(t=>t.items.some(i=>i.type==='userMessage' && i.content.some(x=>x.text?.startsWith('[Cloister '+key+']'))));
    const proof=await readFile(join(workspace,'qa-proof.txt'),'utf8').catch(()=>null);
    await receipt('executed',{id:item.id,generation:item.generation,receiver:state.receiver,conversation:thread.id,
      singleTurn:turns.length===1,toolObserved:turns.some(t=>t.items.some(i=>['fileChange','commandExecution'].includes(i.type))),
      expectedFile:typeof item.expected_text==='string' && proof?.trim()===item.expected_text,reportAcknowledged:true});
  }
  console.log('QA completed; private receipt files available.');
}catch(e){
  const failure=safeFailure(stage,e);
  console.error('QA incomplete stage='+failure.inboxStage+' reason='+failure.inboxReason);
  await receipt('failure',{stage:failure.inboxStage,reason:failure.inboxReason}).catch(()=>{});
  process.exitCode=1;
}
finally{
  await remote?.close().catch(()=>{});adapter?.close();admin?.close();
  if(state){try{forget(state);}catch{console.error('QA keychain cleanup requires attention');}unlock?.();state.db.close();}
  for(const p of [view,server])if(p && p.exitCode===null && p.signalCode===null){const exit=once(p,'exit');p.kill();await exit;}
  await rm(base,{recursive:true,force:true});
}
