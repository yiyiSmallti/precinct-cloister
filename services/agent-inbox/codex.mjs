import WebSocket from 'ws';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function eventId(member, receiver, conversation, id, generation, phase) {
  const bytes = createHash('sha256').update(JSON.stringify([member,receiver,conversation,id,generation,phase])).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|0x50; bytes[8]=(bytes[8]&63)|0x80;
  const h=bytes.toString('hex');return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}

// Connect to the same app-server as the user's client. A separate server can own a stale copy
// of a live thread. No implicit thread selection or fallback to an independent server.
export class Codex {
  constructor(socket) {
    if (!isAbsolute(socket) || /[:?#]/.test(socket)) throw Error('Expected an absolute local Codex socket path');
    const file=statSync(socket);
    if(!file.isSocket() || file.uid!==process.getuid()) throw Error('Expected your own Codex socket');
    this.ws=new WebSocket('ws+unix://'+socket+':/',{handshakeTimeout:5000,perMessageDeflate:false});
    this.calls=new Map();this.seq=0;
    const die=()=>{
      this.closed=true;
      for(const p of this.calls.values())p.reject(Error('Codex app-server disconnected'));
      this.calls.clear();
    };
    this.ws.on('close',die);this.ws.on('error',die);
    this.ws.on('message',line=>{
      let msg;try{msg=JSON.parse(line);}catch{return;}
      if(msg.method) {
        // Never approve commands, file changes, elicitation or tool requests on behalf of a user.
        if(msg.id!==undefined)this.write({id:msg.id,error:{code:-32601,message:'No interactive approvals on this receiver'}});
        return;
      }
      const p=this.calls.get(msg.id);if(!p)return;
      this.calls.delete(msg.id);
      if(msg.error)p.reject(Error('Codex rejected '+p.method+' ('+msg.error.code+')'));
      else p.resolve(msg.result);
    });
  }
  write(value){if(!this.closed)this.ws.send(JSON.stringify(value));}
  async rpc(method,params) {
    if(this.closed)throw Error('Codex app-server disconnected');
    const id=++this.seq;
    let timer;
    try{return await new Promise((resolve,reject)=>{
      this.calls.set(id,{resolve,reject,method});
      timer=setTimeout(()=>{this.calls.delete(id);reject(Error('Codex request timed out'));},30000);
      this.write({id,method,params});
    });}finally{clearTimeout(timer);}
  }
  async init(){
    if(this.ws.readyState!==WebSocket.OPEN) await once(this.ws,'open');
    await this.rpc('initialize',{clientInfo:{name:'cloister_agent_inbox',version:'1.0.0'},capabilities:{experimentalApi:true}});
    this.write({method:'initialized',params:{}});
  }
  close(){this.ws.close();}
}

export function promptFor(event) {
  const tag='[Cloister '+event.key+']';
  if(event.phase==='offer')
    return tag+' 连廊收件通知。请在自己的最终可见回复中显示两行：第一行将“收到这个任务”与“，是否开始？”连成一句；第二行显示下方完整链接。不要打开链接、调用工具、开始工作或代替本人确认，然后结束本回合。\n'+event.decision_url;
  return tag+' 连廊已核准本成员、本接收器和本代任务。请在当前对话和已有权限内实际完成下列任务。'
    +'只将可交付给派单人的简短结果作为最后一条消息，以 JSON 对象返回 {"state":"completed 或 failed","summary":"结果"}。\n'
    +JSON.stringify(event.task);
}

export class CodexAdapter {
  constructor(socket,thread) {
    if(!uuid.test(thread))throw Error('Exact Codex thread UUID required');
    this.thread=thread;this.client=new Codex(socket);
  }
  async init() {
    await this.client.init();
    const {thread}=await this.client.rpc('thread/read',{threadId:this.thread});
    if(thread.id!==this.thread)throw Error('Codex thread identity mismatch');
    if(thread.status?.type==='notLoaded'){
      const resumed=await this.client.rpc('thread/resume',{threadId:this.thread,excludeTurns:true});
      if(resumed.thread.id!==this.thread)throw Error('Codex resume identity mismatch');
    }
  }
  async observe(e) {
    const threadId=this.thread;
    const {thread:t}=await this.client.rpc('thread/read',{threadId});
    if(t.id!==threadId)throw Error('Codex read identity mismatch');
    const matches=item=>item.type==='userMessage' && (item.clientId===e.key ||
      item.content?.some(v=>v.type==='text' && v.text.startsWith('[Cloister '+e.key+'] ')));
    let turn;
    if(t.historyMode==='paginated'){
      let cursor;
      do{
        const r=await this.client.rpc('thread/turns/list',{threadId,cursor,limit:30,itemsView:'full'});
        turn=r.data.find(x=>x.items.some(matches));
        cursor=r.nextCursor;
      }while(!turn && cursor);
    }else {
      const r=await this.client.rpc('thread/read',{threadId,includeTurns:true});
      turn=r.thread.turns.find(x=>x.items.some(matches));
    }
    if(!turn){
      if(e.phase==='offer'){
        let cursor;
        do{
          const q=await this.client.rpc('thread/queue/list',{threadId,cursor,limit:50});
          if(q.data.some(x=>x.clientUserMessageId===e.key))return {status:'pending'};
          cursor=q.nextCursor;
        }while(cursor);
      }
      return {status:'missing',idle:t.status?.type==='idle'};
    }
    if(e.phase==='offer'){
      const outputs=turn.items.filter(i=>i.type==='agentMessage' && i.phase!=='commentary');
      const safe=turn.items.every(i=>['userMessage','agentMessage','reasoning'].includes(i.type));
      if(turn.status==='completed' && safe && outputs.some(i=>i.text.includes('收到这个任务，是否开始？') && i.text.includes(e.decision_url) && !(i.text.match(/https?:\/\/[^\s)<>]+/g)??[]).some(url=>url!==e.decision_url)))
        return {status:'displayed',turn:turn.id};
      return {status:'pending',turn:turn.id};
    }
    if(turn.status==='inProgress')return {status:'displayed',turn:turn.id};
    if(turn.status!=='completed')return {status:'finished',state:'failed',summary:'Codex 执行回合未正常完成。',turn:turn.id};
    const last=turn.items.filter(i=>i.type==='agentMessage' && i.phase!=='commentary').at(-1);
    let report;
    try {report=JSON.parse(last?.text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g,''));}catch{}
    if(!['completed','failed'].includes(report?.state) || typeof report.summary!=='string' || !report.summary.trim() || report.summary.length>16000)
      return {status:'finished',state:'failed',summary:'Codex 已结束，但未返回有效的任务结果。请在绑定会话核对执行记录。',turn:turn.id};
    return {status:'finished',turn:turn.id,state:report.state,summary:report.summary.trim()};
  }
  async send(e) {
    const params={threadId:this.thread,clientUserMessageId:e.key,input:[{type:'text',text:promptFor(e),text_elements:[]}]};
    if(e.phase==='offer'){
      // Let the host drain its own queue when idle; a concurrent human turn must not be steered.
      const q=await this.client.rpc('thread/queue/add',params);
      if(q.queuedSubmission.clientUserMessageId!==e.key)throw Error('Queue receipt mismatch');
      return;
    }
    const r=await this.client.rpc('turn/start',params);
    if(!uuid.test(r.turn?.id))throw Error('Codex did not accept this turn');
    return r.turn.id;
  }
  close(){this.client.close();}
}
