#!/usr/bin/env node
import {defaultStateDir} from './storage.mjs';
import {dirname,join,resolve,isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openState,exclusive,cycle} from './state.mjs';
import {Codex,CodexAdapter,uuid} from './codex.mjs';
import {StdioAdapter} from './stdio.mjs';
import {pathToFileURL} from 'node:url';
import {checkForUpdate,activeInstall} from './update.mjs';
import {connectRemote,forget,stableInstallRoot} from './oauth.mjs';

const installedRoot=dirname(import.meta.dirname);
const installRoot=stableInstallRoot();
const load=(root,entry)=>import(pathToFileURL(join(root,entry)).href);

export async function loadActiveReceiverEntry(entry,select){
  try{
    const active=activeInstall(installRoot);
    if(active && active.root!==installedRoot)return await select(await load(active.root,entry),active.root);
  }catch{
    console.error('收件更新暂不可用，继续使用当前版本。');
  }
}

export const pollingCore={cycle,connectRemote(state,options){
  return connectRemote(state,false,null,undefined,options);
},createAdapter(binding){
  return binding.type==='codex'?new CodexAdapter(binding.socket,binding.conversation):new StdioAdapter(binding.executable);
}};

async function closeRemote(remote){
  try{await remote?.close();}catch{}
}

export function receiverUpdates() {
  let currentRoot=installedRoot, core=pollingCore, remote;
  let pending, nextCheck=0, failedRoot, retryAt=0;
  async function switchCore(state){
    let root, next;
    try{
      root=activeInstall(installRoot)?.root;
      if(!root || root===currentRoot || (root===failedRoot && performance.now()<retryAt))return;
      const {pollingCore:candidate}=await load(root,'agent-inbox/inbox.mjs');
      if(!candidate || !['cycle','connectRemote','createAdapter'].every(key=>typeof candidate[key]==='function'))
        throw Error('Incompatible receiver core');
      next=await candidate.connectRemote(state,{preparing:true});
      if(typeof next?.call!=='function' || typeof next.close!=='function' || typeof next.activate!=='function')
        throw Error('Incompatible receiver connection');
      next.activate();
      const previous=remote;
      remote=next;
      core=candidate;
      currentRoot=root;
      failedRoot=undefined;
      retryAt=0;
      await closeRemote(previous);
    }catch{
      await closeRemote(next);
      if(root!==failedRoot || performance.now()>=retryAt){
        failedRoot=root;
        retryAt=performance.now()+30000;
        console.error('收件更新暂不可用，继续使用当前版本。');
      }
    }
  }
  async function disconnect(){
    const previous=remote;
    remote=undefined;
    await closeRemote(previous);
  }
  return {
    get core(){return core;},
    // Let a release check finish using this connection before exchanging it.
    // The caller keeps the same state lock and host adapter across the exchange.
    async atBoundary(state){
      if(!pending)await switchCore(state);
      remote??=await core.connectRemote(state);
      return remote.call;
    },
    check(){
      if(!remote || pending || performance.now()<nextCheck)return;
      const {call}=remote;
      pending=(async()=>{
        try{
          await checkForUpdate({installRoot,call});
          nextCheck=performance.now()+300000;
        }catch{
          console.error('收件更新检查暂缓，将自动重试。');
          nextCheck=performance.now()+30000;
        }
      })().finally(()=>{pending=undefined;});
    },
    disconnect,
    async close(){await disconnect();await pending;}
  };
}

export async function runInbox(argv=process.argv.slice(2),{routed=false}={}){
  if(!routed){
    const entry=await loadActiveReceiverEntry('agent-inbox/inbox.mjs',module=>{
      if(typeof module.runInbox!=='function')throw Error('Incompatible receiver entry');
      return module.runInbox;
    });
    // Once a command starts, running it again could repeat a login or binding.
    if(entry)return entry(argv,{routed:true});
  }
  const [command,...args]=argv;
  const opts={};
  for(let i=0;i<args.length;i+=2){
    if(!/^--(profile|socket|thread|workspace|executable|conversation|login-helper|only-offer|state-dir|credential-store)$/.test(args[i]) || !args[i+1])throw Error('Invalid argument');
    opts[args[i].slice(2)]=args[i+1];
  }
  const profile=opts.profile??'default';
  if(!/^[A-Za-z0-9_-]{1,50}$/.test(profile))throw Error('Invalid profile name');
  const dir=opts['state-dir']??defaultStateDir(profile);
  if(!isAbsolute(dir) || (opts['only-offer'] && !uuid.test(opts['only-offer'])))throw Error('Invalid private directory or QA offer');
  const state=openState(dir);
  let release,remote,adapter,updates;
  const stop=new AbortController();
  const abort=()=>stop.abort();
  process.once('SIGINT',abort);process.once('SIGTERM',abort);
  let progress='initialization';
  try {
    if(command!=='status')release=await exclusive(state);
    if(command==='login'){
      const selected=opts['credential-store']??state.get('credentialStore')??(process.platform==='darwin'?'keychain':null);
      if(!['file','keychain'].includes(selected) || (selected==='keychain' && process.platform!=='darwin') ||
          (state.get('credentialStore') && state.get('credentialStore')!==selected)){
        console.error('Linux 首次登录请指定 --credential-store file；已绑定 profile 的存储方式不可更改。');
        throw Error('Invalid credential store');
      }
      state.set('credentialStore',selected);
      progress='browser login';remote=await connectRemote(state,true,opts['login-helper']);
      console.log('已登录连廊，本 receiver 已绑定该成员。');
    }else if(command==='status'){
      let installedRelease=null;
      try{installedRelease=activeInstall(installRoot)?.tag??null;}catch{}
      console.log(JSON.stringify({receiver:state.receiver,member:state.get('member'),binding:state.get('binding'),
        pending:state.db.prepare('SELECT count(*) n FROM delivery WHERE done=0').get().n,installedRelease}));
    }else if(command==='logout'){
      forget(state);console.log('已删除本机 OAuth 凭据。');
    }else if(command==='bind-codex' || command==='bind-stdio'){
      progress='conversation binding';
      if(!state.get('member') || state.get('binding'))throw Error('Login first; use a separate profile for a different conversation');
      let binding;
      if(command==='bind-codex'){
        if(!opts.socket || !isAbsolute(opts.socket) || Boolean(opts.thread)===Boolean(opts.workspace))throw Error('Choose an exact UUID or a workspace for a new thread');
        const c=new Codex(opts.socket);
        try{
          await c.init();
          let thread;
          if(opts.thread){
            if(!uuid.test(opts.thread))throw Error('Exact thread UUID required');
            ({thread}=await c.rpc('thread/read',{threadId:opts.thread}));
            if(thread.id!==opts.thread)throw Error('Wrong thread');
          }else{
            if(!isAbsolute(opts.workspace))throw Error('Absolute workspace required');
            ({thread}=await c.rpc('thread/start',{cwd:resolve(opts.workspace)}));
            // A brand-new thread does not yet have durable history. Initialize this explicitly
            // requested inbox without any task data, and wait for resumable history before binding.
            const init=await c.rpc('turn/start',{threadId:thread.id,input:[{type:'text',text:'只回复“连廊收件箱已就绪”，不要使用工具。',text_elements:[]}]});
            let ready=false;
            for(let i=0;i<120;i++){
              const r=await c.rpc('thread/read',{threadId:thread.id,includeTurns:true}).catch(()=>null);
              if(r?.thread.turns.some(t=>t.id===init.turn.id && t.status==='completed')){ready=true;break;}
              await delay(500);
            }
            if(!ready)throw Error('Dedicated thread initialization did not complete');
            await c.rpc('thread/name/set',{threadId:thread.id,name:'连廊派单收件箱'});
          }
          binding={type:'codex',socket:opts.socket,conversation:thread.id};
        }finally{c.close();}
      }else{
        if(!opts.executable || !isAbsolute(opts.executable) || !/^[\w.@:-]{1,200}$/.test(opts.conversation??''))throw Error('Exact adapter path and conversation required');
        binding={type:'stdio',executable:opts.executable,conversation:opts.conversation};
      }
      state.set('binding',binding);
      console.log('已绑定专用对话 '+binding.conversation);
    }else if(command==='run'){
      const binding=state.get('binding');
      if(!binding || !state.get('member'))throw Error('Login and bind a conversation first');
      updates=receiverUpdates();
      async function openAdapter(){
        const next=updates.core.createAdapter(binding);
        try{await next.init?.();}catch(error){next.close();throw error;}
        adapter=next;
      }
      let wait=1000,lastNotice=null;
      while(!stop.signal.aborted){
        try{
          progress='OAuth or receiver reconnect';
          const call=await updates.atBoundary(state);
          if(stop.signal.aborted)break;
          updates.check();
          if(!adapter)await openAdapter();
          progress='inbox delivery or execution receipt';
          await updates.core.cycle(state,call,adapter,opts['only-offer']);
          if(lastNotice)console.log('收件连接已恢复。');
          wait=2000;lastNotice=null;
        }catch(error){
          const needsLogin=['login_required','invalid_grant'].includes(error?.inboxReason);
          const notice=needsLogin?'原成员授权需要重新登录。请停止收件后用原 profile 登录。':
            '收件暂缓（'+progress+'），将使用原账号和对话自动重连。';
          if(notice!==lastNotice)console.error(notice);
          lastNotice=notice;await updates.disconnect();adapter?.close();adapter=null;
          wait=Math.min(30000,wait*2);
        }
        await delay(wait,undefined,{signal:stop.signal}).catch(()=>{});
      }
    }else throw Error('Use login, bind-codex, bind-stdio, run, status or logout');
  }catch(e){console.error('操作未完成（'+progress+(e?.inboxStage?' / '+e.inboxStage:'')+'）。请检查登录、专用会话、socket、配置及接收器是否已运行。');process.exitCode=1;}
  finally{
    await remote?.close().catch(()=>{});
    adapter?.close();
    await updates?.close();
    release?.();state.db.close();
    process.off('SIGINT',abort);process.off('SIGTERM',abort);
  }
}

if(import.meta.main)await runInbox();
