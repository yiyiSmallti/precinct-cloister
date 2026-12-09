// Receiver state lives in a user-private directory (POSIX owner-only, Windows %LOCALAPPDATA%).
// No token or proof in argv or the environment.
import fs from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve,parse,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';

const isWin=process.platform==='win32';
const noFollow=isWin?0:(fs.constants.O_NOFOLLOW??0);
const nonBlock=isWin?0:(fs.constants.O_NONBLOCK??0);

export function defaultStateDir(profile) {
  if(!/^[A-Za-z0-9_-]{1,50}$/.test(profile))throw Error('Invalid profile');
  const root=process.platform==='darwin'?join(homedir(),'Library','Application Support','Cloister Agent Inbox'):
    isWin?join(process.env.LOCALAPPDATA || join(homedir(),'AppData','Local'),'Cloister Agent Inbox'):
    join(process.env.XDG_STATE_HOME || join(homedir(),'.local','state'),'cloister-agent-inbox');
  if(!isAbsolute(root))throw Error('Expected an absolute state root');
  return join(root,profile);
}
export function privateDirectory(path) {
  path=resolve(path);
  const chain=[];
  for(let p=path;p!==parse(p).root;p=dirname(p))chain.unshift(p);
  for(const p of chain) {
    let st;
    try{st=fs.lstatSync(p);}catch(e){
      if(e.code!=='ENOENT')throw e;
      fs.mkdirSync(p,{mode:0o700});st=fs.lstatSync(p);
    }
    if(isWin) {
      if(st.isSymbolicLink() || !st.isDirectory())throw Error('Unsafe state directory ancestry');
      continue;
    }
    // macOS /tmp and /var are OS-owned aliases; only their known system targets are allowed.
    if(process.platform==='darwin' && ['/tmp','/var'].includes(p) && st.isSymbolicLink() &&
       st.uid===0 && fs.realpathSync(p)==='/private'+p)st=fs.statSync(p);
    if(!st.isDirectory() || (st.mode&0o022 && !(st.uid===0 && st.mode&0o1000)))
      throw Error('Unsafe state directory ancestry');
    if(p===path && (st.uid!==process.getuid() || st.mode&0o077))throw Error('State directory must be owner-only');
  }
}
function fileStat(st) {
  if(isWin) {
    if(!st.isFile() || st.isSymbolicLink())throw Error('Unsafe receiver file');
    return;
  }
  if(!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || st.mode&0o077)throw Error('Unsafe receiver file');
}
export function verifyFile(path) {
  try{fileStat(fs.lstatSync(path));return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}
}
export function readPrivate(path) {
  if(isWin) fileStat(fs.lstatSync(path));
  const fd=fs.openSync(path,fs.constants.O_RDONLY|noFollow);
  try{if(!isWin)fileStat(fs.fstatSync(fd));return fs.readFileSync(fd,'utf8');}finally{fs.closeSync(fd);}
}
export function readTrustedFile(path, optional = false) {
  let fd;
  try {
    if(isWin && fs.lstatSync(path).isSymbolicLink()) throw Error('Untrusted receiver instance settings');
    fd = fs.openSync(path, fs.constants.O_RDONLY | noFollow | nonBlock);
  }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw Error('Cannot open receiver instance settings');
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024 || (!isWin && (![0, process.getuid()].includes(st.uid) || st.mode & 0o022)))
      throw Error('Untrusted receiver instance settings');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
export function atomicPrivate(path,value) {
  verifyFile(path);
  const tmp=path+'.'+randomUUID();
  const fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|noFollow,0o600);
  try {
    try{fs.writeFileSync(fd,value);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(tmp,path);
    if(!isWin) {
      const folder=fs.openSync(dirname(path),'r');
      try{fs.fsyncSync(folder);}finally{fs.closeSync(folder);}
    }
  } finally{try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
