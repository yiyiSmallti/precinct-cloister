import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {promptFor} from './codex.mjs';

// One bounded request/response per process. Host must implement durable event-key idempotence.
export class StdioAdapter {
  idempotent=true;
  constructor(executable){if(!isAbsolute(executable))throw Error('Adapter requires an absolute executable');this.executable=executable;}
  async request(method,e) {
    const {task,...identity}=e;
    const data={protocol:'cloister.inbox.v1',method,...identity};
    if(method==='deliver') {
      data.text=promptFor(e);
      if(e.phase==='start')data.task=task;
    }
    const isWin=process.platform==='win32';
    const cmd=isWin && /\.(?:mjs|cjs|js)$/i.test(this.executable)?process.execPath:this.executable;
    const args=cmd===process.execPath?[this.executable]:[];
    const p=spawn(cmd,args,{stdio:['pipe','pipe','ignore'],env:{
      HOME:process.env.HOME,PATH:process.env.PATH,LANG:process.env.LANG??'en_US.UTF-8',
      ...(isWin ? {USERPROFILE:process.env.USERPROFILE,LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA,SystemRoot:process.env.SystemRoot,COMSPEC:process.env.COMSPEC} : {})
    }});
    return new Promise((resolve,reject)=>{
      let text='',size=0;
      const limit=setTimeout(()=>p.kill('SIGKILL'),20000);
      p.once('error',()=>{clearTimeout(limit);reject(Error('Adapter unavailable'));});
      p.stdin.on('error',()=>{});
      p.stdout.on('data',b=>{size+=b.length;if(size>100000)p.kill('SIGKILL');else text+=b;});
      p.on('close',code=>{
        clearTimeout(limit);
        try{
          if(code!==0 || size>100000)throw Error();
          const r=JSON.parse(text);
          for(const k of ['protocol','key','member','receiver','conversation','id','generation','phase'])if(r[k]!==data[k])throw Error();
          resolve(r);
        }catch{reject(Error('Adapter receipt unavailable or misbound'));}
      });
      p.stdin.end(JSON.stringify(data)+'\n');
    });
  }
  observe(e){return this.request('inspect',e);}
  send(e){return this.request('deliver',e);}
  close(){}
}
