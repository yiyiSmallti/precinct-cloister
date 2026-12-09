import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { connect, exchange, keychainPat } from './client.mjs';
import { profileLogin } from './keychain-profile.mjs';

const login = profileLogin(process.argv[2]);
if (process.argv[3] === 'bearer') {
  if (process.stdout.isTTY) throw Error('Capture the session in a private environment variable.');
  const auth = await exchange(() => keychainPat(login), login);
  process.stdout.write(auth.access_token);
  process.exit(0);
}
const client = await connect(() => keychainPat(login), login);
if (process.argv[3] === 'whoami') {
  const r=await client.callTool({name:'whoami',arguments:{}});
  console.log(r.content[0].text);
  await client.close();
} else {
  const proxy = new Server({name:'xjr-gitea-keychain',version:'1.0.0'},{capabilities:{tools:{}}});
  proxy.setRequestHandler(ListToolsRequestSchema, r => client.listTools(r.params));
  proxy.setRequestHandler(CallToolRequestSchema, r => client.callTool(r.params));
  await proxy.connect(new StdioServerTransport());
}
