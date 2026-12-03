#!/usr/bin/env node
import {defaultStateDir} from './storage.mjs';
import {join,resolve,isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openState,exclusive,cycle} from './state.mjs';
import {Codex,CodexAdapter,uuid} from './codex.mjs';
import {StdioAdapter} from './stdio.mjs';
import {connectRemote,forget} from './oauth.mjs';

const [command,...args]=process.argv.slice(2);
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
let release,remote,adapter;
const stop=new AbortController();
process.once('SIGINT',()=>stop.abort());process.once('SIGTERM',()=>stop.abort());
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
    console.log(JSON.stringify({receiver:state.receiver,member:state.get('member'),binding:state.get('binding'),
      pending:state.db.prepare('SELECT count(*) n FROM delivery WHERE done=0').get().n}));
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
    let wait=1000,wasOffline=false;
    while(!stop.signal.aborted){
      try{
        progress='OAuth or receiver reconnect';
        remote??=await connectRemote(state);
        if(!adapter) {
          adapter=binding.type==='codex'?new CodexAdapter(binding.socket,binding.conversation):new StdioAdapter(binding.executable);
          await adapter.init?.();
        }
        progress='inbox delivery or execution receipt';
        await cycle(state,remote.call,adapter,opts['only-offer']);
        if(wasOffline)console.log('收件连接已恢复。');
        wait=2000;wasOffline=false;
      }catch{
        if(!wasOffline)console.error('收件暂缓（'+progress+'）。将重连；登录过期时请停止并重新运行 login。');
        wasOffline=true;await remote?.close().catch(()=>{});remote=null;adapter?.close();adapter=null;
        wait=Math.min(30000,wait*2);
      }
      await delay(wait,undefined,{signal:stop.signal}).catch(()=>{});
    }
  }else throw Error('Use login, bind-codex, bind-stdio, run, status or logout');
}catch(e){console.error('操作未完成（'+progress+(e?.inboxStage?' / '+e.inboxStage:'')+'）。请检查登录、专用会话、socket、配置及接收器是否已运行。');process.exitCode=1;}
finally{await remote?.close().catch(()=>{});adapter?.close();release?.();state.db.close();}
