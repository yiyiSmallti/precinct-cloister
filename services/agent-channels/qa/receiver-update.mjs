// Run with Node 24. Uses installed SDK/ws dependencies and disposable fixtures.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {WebSocketServer} from 'ws';

const services = resolve(import.meta.dirname, '../..');
const isMac = process.platform==='darwin';
const tmp = fs.mkdtempSync(join(isMac?'/private/tmp':fs.realpathSync(tmpdir()), 'cloister-qa-'));
const stable = join(tmp, 'installation');
const store = join(stable, '.cloister-updates');
const member = 'isolated-member';
const profile = 'existing-profile';
const origin = 'https://receiver.fixture.invalid:8443';
const fakeCredentials = {publicOrigin:origin, tokens:{access_token:'isolated-access', refresh_token:'isolated-refresh'}};
const repo = 'fixture/cloister';
const endpoint = origin+'/cloister-mcp';
const url = path => pathToFileURL(path).href;
const load = (root, entry) => import(url(join(root, entry)));
const mkdir = path => fs.mkdirSync(path, {recursive:true, mode:0o700});
const write = (path, data, mode=0o600) => fs.writeFileSync(path, data, {mode});
const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const bootstrap = 'export default ' + JSON.stringify({version:1, publicOrigin:origin,
  receiver:{repo, publicKey:publicKey.export({type:'spki',format:'pem'})}}) + ';\n';
const deps = ['agent-inbox/npm', 'agent-channels/npm', 'cloister-mcp/npm']
  .map(path => join(services,path,'node_modules','@modelcontextprotocol','sdk'))
  .find(path => fs.existsSync(path));
const originalFetch = globalThis.fetch;
const versions = [1,2,3].map(number => {
  const sha256 = String(number).repeat(64);
  const tag = 'v0.1.'+(number+1);
  const root = join(store,'versions',sha256);
  const payload = Buffer.from(JSON.stringify({schema:1, repo,
    tag, commit:'a'.repeat(40), release_id:number+1, sha256, size:1}));
  return {root, number, tag, sha256, envelope:{payload:payload.toString('base64'),
    signature:sign(null,payload,privateKey).toString('base64')}};
});
const [first, rejected, next] = versions;
const pointer = join(store,'pointer.sqlite');

function point(version, trusted=true) {
  const db = new DatabaseSync(pointer);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS installed (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS active (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, signature TEXT NOT NULL)');
    for (const {sha256} of versions) db.prepare('INSERT OR IGNORE INTO installed VALUES (?,1)').run(sha256);
    const {payload,signature} = version.envelope;
    db.prepare('INSERT OR REPLACE INTO active VALUES (1, ?, ?)').run(payload, trusted ? signature : Buffer.alloc(64).toString('base64'));
  } finally { db.close(); }
}

function copyRelease(root, number) {
  for (const component of ['agent-inbox','agent-channels']) {
    const dir = join(root,component);
    mkdir(dir);
    const files = fs.readFileSync(join(services,component,'RELEASE_FILES'),'utf8').trim().split('\n');
    for (const file of files) {
      if (file === 'receiver-instance.mjs') continue;
      mkdir(dirname(join(dir,file)));
      fs.copyFileSync(join(services,component,file),join(dir,file));
    }
  }
  const inbox = join(root,'agent-inbox');
  const stateModule = join(inbox,'state.mjs');
  fs.writeFileSync(stateModule, fs.readFileSync(stateModule,'utf8')
    .replace('export async function cycle(', 'async function localCycle(') + `
export async function cycle(state,call,adapter,onlyOffer) {
  const done = globalThis.receiverQA?.cycle(${number},state,adapter,onlyOffer);
  try { await localCycle(state,call,adapter,onlyOffer); } finally { done?.(); }
}
`);
  const cli = join(inbox,'inbox.mjs');
  fs.writeFileSync(cli, fs.readFileSync(cli,'utf8').replace('  const [command,...args]=argv;',
    `  if(process.env.RECEIVER_QA_ENTRY)qaEntry(process.env.RECEIVER_QA_ENTRY,String(${number}));
  const [command,...args]=argv;`) + '\nimport {appendFileSync as qaEntry} from "node:fs";\n');
  for(const [file,entry] of [['claude-channel.mjs','export async function runClaudeChannel() {'],
    ['pi-extension.mjs','export function activatePi(pi) {']]){
    const path=join(root,'agent-channels',file);
    fs.writeFileSync(path,fs.readFileSync(path,'utf8').replace(entry,
      entry+`\n  if(process.env.RECEIVER_QA_ENTRY)qaEntry(process.env.RECEIVER_QA_ENTRY,String(${number}));`) +
      '\nimport {appendFileSync as qaEntry} from "node:fs";\n');
  }
  write(join(inbox,'receiver-instance.mjs'), bootstrap);
}

function cli(entry, args) {
  return JSON.parse(execFileSync(process.execPath,[entry,...args],{
    env:{...process.env, RECEIVER_QA_ENTRY:join(tmp,'entry')}, encoding:'utf8', timeout:5000,
    stdio:['ignore','pipe','pipe']
  }));
}

function verifyStatus(entry, dir, value, revision) {
  const trace = join(tmp,'entry');
  write(trace,'');
  const status = cli(entry,['status','--profile',profile,'--state-dir',dir]);
  assert.deepEqual(status,value);
  assert.equal(fs.readFileSync(trace,'utf8'),String(revision));
}

function verifyLaunchers() {
  const pty = `import errno, os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
while True:
    try:
        output = os.read(fd, 4096)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not output:
        break
    sys.stdout.buffer.write(output)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const binary=join(tmp,'fake-channel');
  write(binary,`#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const config=args.indexOf('--mcp-config');
const entry=config<0 ? args[args.indexOf('-e')+1] :
  JSON.parse(fs.readFileSync(args[config+1])).mcpServers['cloister-dispatch'].args[0];
const {CLOISTER_INBOX_PROFILE, CLOISTER_INBOX_CONVERSATION}=process.env;
console.log('QA '+JSON.stringify({entry,profile:CLOISTER_INBOX_PROFILE,conversation:CLOISTER_INBOX_CONVERSATION}));
`,0o700);
  for(const runtime of ['claude','pi']){
    const name='run-'+runtime+'.sh';
    const original=join(stable,'agent-channels',name);
    const old=join(stable,'agent-channels','legacy-'+name);
    write(old,`#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$dir/../.cloister-updates/bootstrap/agent-channels/${name}" "$@"
`,0o700);
    const conversation=runtime+'-launch';
    const extension=runtime==='claude'?'claude.mjs':'pi-extension.mjs';
    function verify(launcher, root) {
      const output=execFileSync('python3',['-c',pty,launcher,profile,conversation,binary,tmp],
        {encoding:'utf8',timeout:5000,env:{...process.env,TMPDIR:tmp}});
      const starts=output.split(/\r?\n/).filter(line=>line.startsWith('QA '));
      assert.deepEqual(starts.map(line=>JSON.parse(line.slice(3))),
        [{entry:join(root,'agent-channels',extension),profile,conversation}]);
    }
    point(next);
    verify(original,next.root);
    verify(old,next.root);
    const trace=join(tmp,'channel-entry');
    const legacyModule=join(stable,'agent-channels','legacy-'+extension);
    const target='../.cloister-updates/bootstrap/agent-channels/'+extension;
    write(legacyModule,runtime==='claude'?`import "${target}";`:`export {default} from "${target}";`);
    write(trace,'');
    const env={...process.env, RECEIVER_QA_ENTRY:trace};
    delete env.CLOISTER_AGENT_INBOX_MODULE;
    const args=runtime==='claude'?[legacyModule]:
      ['--input-type=module','-e',`const {default:activate}=await import(${JSON.stringify(url(legacyModule))});
await activate({on(){}});`];
    execFileSync(process.execPath,args,{timeout:5000,env,stdio:['ignore','pipe','pipe']});
    assert.equal(fs.readFileSync(trace,'utf8'),String(next.number));
    const bridge=join(next.root,'agent-channels/inbox-bridge.mjs');
    fs.renameSync(bridge,bridge+'.hold');
    try{verify(old,first.root);}finally{fs.renameSync(bridge+'.hold',bridge);}
  }
  console.log('PASS Claude and Pi direct legacy entries and PTY launchers select the active version once and keep the pinned host on load failure.');
}

function reply(message, result, connection) {
  return Response.json({jsonrpc:'2.0',id:message.id,result},
    {headers:connection ? {'mcp-session-id':connection} : {}});
}

async function codexFixture(conversation, completed) {
  const server = createServer();
  const socket = join(tmp,'codex.sock');
  server.listen(socket);
  await once(server,'listening');
  const ws = new WebSocketServer({server});
  const calls = [];
  let connections=0, disconnected=0, turn;
  ws.on('connection', client => {
    connections++;
    client.on('close',()=>disconnected++);
    client.on('message', message => {
      const {id,method,params} = JSON.parse(message);
      calls.push(method);
      if(id===undefined)return;
      if(method!=='initialize')assert.equal(params.threadId,conversation);
      let result;
      if(method==='initialize') result={};
      else if(method==='thread/read') {
        if(turn && completed()){
          turn.status='completed';
          turn.items[1]={type:'agentMessage',text:'{"state":"completed","summary":"isolated result"}'};
        }
        result={thread:{id:conversation,status:{type:turn&&!completed()?'active':'idle'},turns:turn?[turn]:[]}};
      } else if(method==='turn/start') {
        assert.equal(turn,undefined);
        turn={id:randomUUID(),status:'inProgress',items:[{type:'userMessage',clientId:params.clientUserMessageId}]};
        result={turn};
      } else assert.fail('Unexpected Codex method: '+method);
      client.send(JSON.stringify({id,result}));
    });
  });
  return {binding:{type:'codex', socket, conversation}, calls,
    assertLive(){assert.equal(connections,1);assert.equal(disconnected,0);},
    async close(){for (const client of ws.clients) client.terminate(); ws.close(); await new Promise(done=>server.close(done));}};
}

function stdioFixture(conversation) {
  const file=join(tmp,'test-stdio'), receipt=join(tmp,'stdio-receipt'), complete=join(tmp,'complete');
  write(file,`#!/usr/bin/env node
const fs=require('node:fs');
const seen=${JSON.stringify(receipt)}, complete=${JSON.stringify(complete)};
const event=JSON.parse(fs.readFileSync(0,'utf8'));
if(event.method==='deliver')fs.writeFileSync(seen,event.key,{flag:'wx'});
const found=fs.existsSync(seen) && fs.readFileSync(seen,'utf8')===event.key;
let status=found?'pending':'missing';
if(found && fs.existsSync(complete))status='finished';
process.stdout.write(JSON.stringify({...event,status,idle:true,state:'completed',summary:'isolated result'}));
`,0o700);
  return {binding:{type:'stdio',executable:file,conversation}, complete:()=>write(complete,''),
    assertDelivered:key=>assert.equal(fs.readFileSync(receipt,'utf8'),key)};
}

async function scenario(runtime, openState, defaultStateDir) {
  point(first);
  const dir=defaultStateDir(profile);
  const state=openState(dir);
  const receiver=state.receiver, proof=state.proof;
  const conversation=runtime==='codex'?randomUUID():runtime+'-existing-conversation';
  let finished=false;
  const codex=runtime==='codex'?await codexFixture(conversation,()=>finished):null;
  const stdio=runtime==='stdio'?stdioFixture(conversation):null;
  const host=runtime==='claude'||runtime==='pi';
  const binding=codex?.binding??stdio?.binding??{
    type:'stdio', executable:join(stable,'agent-channels',runtime==='claude'?'claude.mjs':'pi-extension.mjs'),conversation
  };
  state.set('member',member);
  state.set('binding',binding);
  state.set('credentialStore',isMac?'keychain':'file');
  if(!isMac)write(join(dir,'oauth.json'),JSON.stringify(fakeCredentials));
  state.db.close();
  process.env.CLOISTER_INBOX_PROFILE=profile;
  process.env.CLOISTER_INBOX_CONVERSATION=conversation;
  const id=randomUUID(), task={id,project_id:randomUUID(),issue_id:randomUUID(),generation:7,
    assignee:member,title:'isolated title',body:'isolated body',kind:'answer'};
  const item={id,project_id:task.project_id,issue_id:task.issue_id,generation:7,phase:'start',
    decision_url:origin+'/board/dispatch/'+id+'/'+receiver};
  const history=[], views=[], sdkCalls=[], cycles=[], destinations=new Set();
  let connections=0, claims=0, acks=0, reports=0, presented=0, publishing=false;
  let held=true, releaseCycle;
  const hold=new Promise(resolve=>{releaseCycle=resolve;});
  globalThis.fetch=async (input,init)=>{
    destinations.add(String(input));
    assert.equal(String(input),endpoint,'only the in-memory MCP endpoint is permitted');
    const headers=new Headers(init.headers);
    assert.equal(headers.get('Authorization'),'Bearer '+fakeCredentials.tokens.access_token);
    assert.equal(headers.get('X-Cloister-Receiver-Proof'),proof);
    if(init.method==='GET')return new Response(null,{status:405});
    const msg=JSON.parse(init.body);
    if(msg.method==='initialize'){
      connections++;
      history.push('connect:'+connections);
      if(connections===2)return new Response(null,{status:401});
      return reply(msg,{protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},
        serverInfo:{name:'isolated mock',version:'1'}},String(connections));
    }
    const connection=Number(headers.get('mcp-session-id'));
    if(msg.method==='notifications/initialized')return new Response(null,{status:202});
    assert.equal(msg.method,'tools/call');
    const {name,arguments:args}=msg.params;
    sdkCalls.push([connection,name]);
    let value;
    if(name==='cloister_receiver_release'){
      publishing=true;
      value=rejected.envelope;
    }else if(name==='whoami')value={member,platform:'cloister'};
    else if(name==='cloister_inbox'){
      assert.equal(args.receiver,receiver);
      if(held){held=false;await hold;}
      value={items:[item]};
    }else {
      assert.deepEqual({id:args.id,receiver:args.receiver},{id,receiver});
      if(name==='cloister_task_claim'){claims++;value=task;}
      else if(name==='cloister_delivery_ack'){acks++;value={id,phase:args.phase,acknowledged:true};}
      else if(name==='cloister_task_report'){reports++;value={id,state:args.state};}
      else assert.fail('Unexpected tool: '+name);
    }
    return reply(msg,{structuredContent:value,content:[]});
  };
  globalThis.receiverQA={cycle(number, currentState, adapter, onlyOffer){
    assert.equal(currentState.receiver,receiver);
    assert.deepEqual(currentState.get('binding'),binding);
    assert.equal(onlyOffer,host?undefined:id);
    assert.equal(views.length,cycles.length);
    cycles.push({number,adapter,state:currentState});
    history.push('begin:'+number);
    if(number===3&&!finished){finished=true;stdio?.complete();}
    return ()=>{views.push(number);history.push('end:'+number);};
  }};
  const stop=new AbortController();
  let running, close;
  async function waitFor(condition) {
    for(let i=0;i<250&&!condition();i++)await delay(40);
    assert.ok(condition(),JSON.stringify({runtime,history,views,sdkCalls,claims,acks,reports,presented}));
  }
  try{
    if(host){
      const {startReceiver}=await load(first.root,'agent-channels/inbox-bridge.mjs');
      ({close}=await startReceiver({signal:stop.signal,runtime,ready:()=>true,
        offer:()=>assert.fail('fixture is a confirmed task'),start:({item:received,claim,receiver:owner})=>{
          assert.equal(received.id,id);
          assert.equal(claim.body,task.body);
          assert.equal(owner,receiver);
          presented++;
          return runtime==='claude'?'sent':'displayed';
        }}));
    }else{
      const {runInbox}=await load(stable,'agent-inbox/inbox.mjs');
      running=runInbox(['run','--profile',profile,'--state-dir',dir,'--only-offer',id]);
    }
    const {activeInstall}=await load(first.root,'agent-inbox/update.mjs');
    await waitFor(()=>publishing&&!held&&activeInstall(stable).tag===rejected.tag);
    assert.deepEqual(history,['connect:1','begin:1']);
    releaseCycle();
    await waitFor(()=>connections===2&&views.length>=2);
    assert.deepEqual(views,[1,1]);
    assert.ok(history.indexOf('end:1')<history.indexOf('connect:2'));
    assert.equal(sdkCalls.filter(([connection,name])=>connection===1&&name==='cloister_inbox').length,2);
    assert.equal(claims,1);
    assert.equal(reports,0);
    point(next);
    await waitFor(()=>views.includes(3));
    assert.equal(connections,3);
    assert.ok(sdkCalls.some(([connection,name])=>connection===3&&name==='cloister_inbox'));
    assert.ok(sdkCalls.some(([connection,name])=>connection===1&&name==='cloister_receiver_release'));
    assert.equal(claims,1);
    assert.equal(presented,host?1:0);
    assert.deepEqual([...destinations],[endpoint]);
    if(!isMac)assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'oauth.json'),'utf8')),fakeCredentials);
    assert.equal(acks,runtime==='claude'?0:1);
    assert.equal(reports,host?0:1);
    assert.ok(cycles.every(cycle=>cycle.adapter===cycles[0].adapter && cycle.state===cycles[0].state));
    codex?.assertLive();
    if(codex)assert.equal(codex.calls.filter(name=>name==='turn/start').length,1);
    const reopened=openState(dir);
    try{
      assert.deepEqual(reopened.get('binding'),binding);
      assert.equal(reopened.receiver,receiver);
      assert.equal(reopened.proof,proof);
      const rows=reopened.db.prepare('SELECT key,attempt,ack,done FROM delivery').all();
      assert.equal(rows.length,1);
      assert.deepEqual({...rows[0]}, {key:rows[0].key,attempt:1,ack:acks,done:reports});
      stdio?.assertDelivered(rows[0].key);
    }finally{reopened.db.close();}
    console.log(JSON.stringify({runtime,pid:process.pid,profile,conversation,
      cycles:views,failedCandidateKeptConnection:1,activeConnection:3,claims,presented,acks,reports}));
  }finally{
    releaseCycle();
    stop.abort();
    if(running)process.emit('SIGINT');
    await close?.();
    await running;
    await codex?.close();
    fs.rmSync(dir,{recursive:true,force:true});
    delete globalThis.receiverQA;
  }
}

try{
  assert.ok(deps,'Install the receiver MCP SDK or the matching Cloister MCP dependencies first');
  process.umask(0o077);
  process.env.HOME=join(tmp,'home');
  process.env.XDG_STATE_HOME=join(tmp,'state');
  mkdir(process.env.HOME);
  mkdir(join(tmp,'node_modules','@modelcontextprotocol'));
  fs.symlinkSync(deps,join(tmp,'node_modules','@modelcontextprotocol','sdk'));
  fs.symlinkSync(join(services,'../node_modules/ws'),join(tmp,'node_modules','ws'));
  copyRelease(stable,0);
  for(const {root,number} of versions)copyRelease(root,number);
  const entry=join(stable,'agent-inbox/inbox.mjs');
  const old=join(stable,'agent-inbox/legacy-shim.mjs');
  fs.symlinkSync(join('versions',first.sha256),join(store,'bootstrap'));
  write(old,"import {runInbox} from '../.cloister-updates/bootstrap/agent-inbox/inbox.mjs';\nawait runInbox();\n");
  const helper=join(stable,'agent-inbox/bin/keychain');
  mkdir(dirname(helper));
  const helperTrace=join(tmp,'helper');
  write(helper,`#!/bin/sh
[ "$1" = get ] || exit 1
printf '%s\\n' "$0" >> "${helperTrace}"
printf '%s\\n' '${JSON.stringify(fakeCredentials)}'
`,0o700);
  const {openState}=await load(stable,'agent-inbox/state.mjs');
  const {defaultStateDir}=await load(stable,'agent-inbox/storage.mjs');
  const statusDir=join(tmp,'status');
  const s=openState(statusDir);
  const binding={type:'stdio',executable:'/isolated/existing',conversation:'status-existing'};
  s.set('binding',binding);
  s.set('member',member);
  const status={receiver:s.receiver,member,binding,pending:0,installedRelease:null};
  s.db.close();
  verifyStatus(entry,statusDir,status,0);
  point(next);
  const active={...status,installedRelease:next.tag};
  verifyStatus(entry,statusDir,active,3);
  verifyStatus(old,statusDir,active,3);
  verifyStatus(join(next.root,'agent-inbox/inbox.mjs'),statusDir,active,3);
  const broken=join(next.root,'agent-inbox/inbox.mjs');
  fs.renameSync(broken,broken+'.hold');
  try{verifyStatus(old,statusDir,active,1);}finally{fs.renameSync(broken+'.hold',broken);}
  point(next,false);
  verifyStatus(old,statusDir,status,1);
  console.log('PASS direct CLI, legacy shim, same active root, load failure and invalid signature; status preserved the original binding.');

  verifyLaunchers();
  for(const runtime of ['stdio','codex','claude','pi'])await scenario(runtime,openState,defaultStateDir);
  if(isMac){
    const invocations=fs.readFileSync(helperTrace,'utf8').trim().split('\n');
    assert.deepEqual(invocations,Array(12).fill(helper));
    console.log('PASS all 12 credential reads used the original macOS helper path.');
  }
}finally{
  globalThis.fetch=originalFetch;
  fs.rmSync(tmp,{recursive:true,force:true});
}
