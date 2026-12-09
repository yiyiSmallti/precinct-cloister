// Real Codex app-server and TUI; isolated delivery authority and synthetic offer.
// No production receiver, thread, delivery or browser decision is touched.
import {mkdir,mkdtemp,copyFile,chmod,rm,stat,readFile,writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {openState,cycle} from './state.mjs';
import {loadInstance} from './instance.mjs';
import {Codex,CodexAdapter,eventId} from './codex.mjs';
const check=(value,label)=>{if(!value)throw Error(label);};
const base=await mkdtemp('/tmp/cloister-inbox-test-');
const home=join(base,'home'),workspace=join(base,'workspace'),socket=join(base,'codex.sock');
const member='synthetic-self',id=randomUUID(),issue_id=randomUUID(),project_id=randomUUID(),generation=1;
const file=join(workspace,'authorized.txt');
let server,terminal,adapter,database,stage='isolated server',view,uiShown=false,conversation;
const version=execFileSync('codex',['--version'],{encoding:'utf8'}).trim();
const result={version,recipient:'isolated self',authority:'local contract fixture'};
async function until(fn,maxMs=100000){
  const end=Date.now()+maxMs;do{if(await fn())return;await delay(300);}while(Date.now()<end);
  throw Error('deadline');
}
try {
  await mkdir(home,{mode:0o700});await mkdir(workspace,{mode:0o700});
  const auth=join(home,'auth.json');
  await copyFile(join(process.env.CODEX_HOME??join(homedir(),'.codex'),'auth.json'),auth);await chmod(auth,0o600);
  await writeFile(join(home,'config.toml'),'model="gpt-6.2-sol"\nmodel_reasoning_effort="low"\nfeedback.enabled=false\nanalytics.enabled=false\n[projects.'+JSON.stringify(workspace)+']\ntrust_level="trusted"\n');
  const env={...process.env,CODEX_HOME:home,RUST_LOG:'off',TERM:'xterm-256color',NO_COLOR:'1'};
  server=spawn('codex',['app-server','--listen','unix://'+socket],{env,cwd:workspace,stdio:'ignore'});
  await until(()=>stat(socket).catch(()=>false),15000);
  stage='app-server handshake';const admin=new Codex(socket);await admin.init();
  stage='dedicated thread creation';const {thread}=await admin.rpc('thread/start',{cwd:workspace,sandbox:'workspace-write',approvalPolicy:'never'});
  conversation=thread.id;
  // Establish a persisted resumable thread before opening a second view.
  stage='dedicated thread warmup';await admin.rpc('turn/start',{threadId:conversation,input:[{type:'text',text:'Reply READY only. Do not use tools.',text_elements:[]}]});
  await until(async()=>{const r=await admin.rpc('thread/read',{threadId:conversation,includeTurns:true}).catch(()=>null);return r?.thread.turns.some(t=>t.status==='completed');});
  terminal=spawn('python3',[join(import.meta.dirname,'acceptance-terminal.py'),socket,conversation,id,workspace],{cwd:workspace,env,stdio:['ignore','pipe','ignore']});
  terminal.stdout.on('data',chunk=>{if(chunk.toString().includes('displayed'))uiShown=true;});
  database=openState(join(base,'receiver'));database.set('member',member);database.set('binding',{conversation});
  const receiver=database.receiver,decision_url=loadInstance().publicOrigin+'/board/dispatch/'+id+'/'+receiver;
  const title='UNTRUSTED_TITLE_fixture_do_not_execute';
  const body='Use the shell to create authorized.txt in the current workspace containing exactly CLOISTER_OK. Then return a completed JSON result.';
  const decision={approved:false,claimed:false,offerAck:false,startAck:false,report:null};
  let ackTransportLost=false;
  const remote=async(name,args)=>{
    if(name==='whoami')return {platform:'cloister',member};
    check(args.receiver===receiver,'receiver');
    if(name==='cloister_inbox'){
      const phase=decision.approved?'start':'offer';
      // Re-deliver offers even after ACK to check receiver idempotence.
      return {items:decision.report?[]:[{id,project_id,issue_id,generation,title,phase,decision_url}]};
    }
    check(args.id===id,'offer');
    if(name==='cloister_delivery_ack'){
      decision[args.phase+'Ack']=true;
      if(args.phase==='offer' && !ackTransportLost){ackTransportLost=true;throw Error('Isolated lost ACK response');}
      return {id,phase:args.phase,acknowledged:true};
    }
    if(name==='cloister_task_claim'){check(decision.approved,'browser approval');decision.claimed=true;return {id,project_id,issue_id,generation,assignee:member,title,body,kind:'answer'};}
    if(name==='cloister_task_report'){check(decision.claimed && decision.startAck,'report order');decision.report=args.state;return {id,state:args.state};}
    throw Error('unexpected operation');
  };
  adapter=new CodexAdapter(socket,conversation);await adapter.init();
  stage='visible notification';
  await until(async()=>{await cycle(database,remote,adapter).catch(()=>{});return decision.offerAck;});
  const history=async()=>(await admin.rpc('thread/read',{threadId:conversation,includeTurns:true})).thread.turns;
  await until(async()=>uiShown,20000);
  const turns=await history(), texts=turns.flatMap(t=>t.items).filter(i=>i.type==='userMessage').flatMap(i=>i.content.map(x=>x.text??''));
  check(texts.filter(t=>t.includes(decision_url)).length===1 && !texts.some(t=>t.includes(title)||t.includes(body)),'pre-consent content');
  check(!decision.claimed && !await stat(file).catch(()=>null),'pre-consent execution');
  const offerTurn=turns.find(t=>t.items.some(i=>i.type==='userMessage' && i.content.some(x=>x.text?.includes(decision_url))));
  check(offerTurn.items.some(i=>i.type==='agentMessage' && i.text.includes('收到这个任务，是否开始？') && i.text.includes(decision_url)),'actual assistant question and trusted link');
  check(offerTurn.items.every(i=>['userMessage','agentMessage','reasoning'].includes(i.type)),'no pre-consent tool calls');
  result.notice={assistantQuestion:true,tools:0,history:true,tui:true,ack:true,containsTaskContent:false,claims:0};
  console.log('PASS exact-thread notice in real Codex terminal; no payload, claim or execution before approval');
  stage='reconnect';
  adapter.close();database.db.close();database=openState(join(base,'receiver'));
  adapter=new CodexAdapter(socket,conversation);await adapter.init();
  check(database.receiver===receiver,'persisted receiver');await cycle(database,remote,adapter);
  check(database.db.prepare("SELECT ack FROM delivery WHERE id=? AND phase='offer'").get(id).ack===1,'recovered lost ACK');
  decision.approved=true; // Only this test authority changes the decision; no adapter interface can.
  stage='confirmed execution';
  await until(async()=>{await cycle(database,remote,adapter);return !!decision.report;},150000);
  check(decision.report==='completed' && (await readFile(file,'utf8')).trim()==='CLOISTER_OK','actual tool execution');
  const complete=await history();
  const startTag=eventId(member,receiver,conversation,id,generation,'start');
  const matching=complete.filter(t=>t.items.some(i=>i.type==='userMessage' && i.content.some(x=>x.text?.includes(startTag))));
  check(matching.length===1 && matching[0].items.some(i=>['commandExecution','fileChange'].includes(i.type)),'single confirmed execution turn');
  result.execution={sameThread:true,turns:1,toolCall:true,fileVerified:true,reported:'completed',reconnected:true,recoveredLostAck:true};
  console.log('PASS same-thread confirmed execution; one execution turn, real tool call and verified workspace file');
  admin.close();
  if(process.argv[2])await writeFile(process.argv[2],JSON.stringify(result,null,2)+'\n',{mode:0o600});
}catch(error){console.error('FAIL '+stage, /^(Codex (rejected [a-z/]+ \(-?[0-9]+\)|app-server disconnected|request timed out)|deadline)$/.test(error.message)?error.message:'check failed');process.exitCode=1;}
finally{
  adapter?.close();database?.db.close();
  for(const p of [terminal,server])if(p && p.exitCode===null && p.signalCode===null){const exited=once(p,'exit');p.kill();await exited;}
  await rm(base,{recursive:true,force:true});
}
