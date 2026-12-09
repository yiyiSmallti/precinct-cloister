// Credential provider for the SDK HTTP client. Exchange the user's own PAT only at this pinned TLS origin.
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { instance } from './instance.mjs';
import { keychainService } from './keychain-profile.mjs';

export const endpoint = instance().publicOrigin + '/gitea-mcp';
export function keychainPat(login) {
  return execFileSync('/usr/bin/security',['find-generic-password','-a',login,'-s',keychainService('Precinct Gitea MCP PAT'),'-w'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
}
export async function exchange(getPat, expectedLogin) {
  const res = await fetch(endpoint+'/login',{method:'POST',headers:{Authorization:'token '+getPat()},redirect:'error'});
  if (!res.ok) throw Error('Gitea credential exchange failed ('+res.status+')');
  const session = await res.json();
  if (expectedLogin !== undefined && session.login !== expectedLogin) throw Error('PAT belongs to a different Gitea login');
  return session;
}
export async function connect(getPat, expectedLogin) {
  let bearer, expires = 0;
  async function login() {
    const auth = await exchange(getPat, expectedLogin);
    bearer = auth.access_token;
    expires = Date.now() + (auth.expires_in-60)*1000;
  }
  const http = async (url,init) => {
    if (String(url) !== endpoint) throw Error('Unexpected MCP destination');
    if (Date.now() >= expires) await login();
    const send = () => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization','Bearer '+bearer);
      return fetch(url,{...init,headers,redirect:'error'});
    };
    const res = await send();
    if (res.status !== 401) return res;
    await res.body?.cancel();
    await login();
    return send();
  };
  const client = new Client({name:'precinct-gitea-client',version:'1.0.0'});
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint),{fetch:http}));
  return client;
}
