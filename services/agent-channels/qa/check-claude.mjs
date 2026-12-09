import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { offerMessage, startMessage } from '../presentation.mjs';
import { id, receiver, privateBody, privateTitle } from './resource.mjs';
import { decisionURL, loadInstance } from '../../agent-inbox/instance.mjs';
const legacyOrigin = 'https://xjrckj.com:18081';

const client = new Client({name: 'qa-mcp-wire-client', version: '1.0.0'});
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../claude.mjs', import.meta.url))],
  env: {CLOISTER_AGENT_INBOX_MODULE: fileURLToPath(new URL('./receiver.mjs', import.meta.url)),
    ...(process.env.CLOISTER_INSTANCE_FILE && {CLOISTER_INSTANCE_FILE: process.env.CLOISTER_INSTANCE_FILE})},
  stderr: 'ignore'
});
const deadline = AbortSignal.timeout(7000);
const {publicOrigin} = loadInstance();
const offer = {id, generation: 7, phase: 'offer', decision_url: decisionURL(publicOrigin, id, receiver)};
const foreignOrigin = publicOrigin === legacyOrigin ? 'https://other.invalid' : legacyOrigin;
const received = new Promise((resolve, reject) => {
  deadline.addEventListener('abort', () => reject(Error('No native channel notification')), {once:true});
  client.setNotificationHandler(z.object({
    method: z.literal('notifications/claude/channel'),
    params: z.object({content: z.string(), meta: z.object({offer_id: z.string(), phase: z.string()})})
  }), resolve);
});
try {
  await client.connect(transport);
  const capability = client.getServerCapabilities();
  assert.deepEqual(capability.experimental, {'claude/channel':{}});
  assert.equal(capability.tools, undefined);
  const note = (await received).params;
  assert.equal(note.content, offerMessage(offer, receiver).content);
  assert.equal(note.meta.phase, 'offer');
  assert(!note.content.includes(privateTitle) && !note.content.includes(privateBody));
  assert.throws(() => offerMessage({...offer, decision_url: decisionURL(foreignOrigin, id, receiver)}, receiver));
  assert.throws(() => offerMessage(offer, id));
  assert.throws(() => startMessage(offer, {...offer, body: privateBody}, receiver));
  assert.throws(() => startMessage({...offer, phase: 'start'}, {...offer, generation: 6, body: privateBody}, receiver));
  process.stdout.write('PASS Claude Channel MCP handshake and notice, no exposed tools, foreign receiver and stale claims rejected.\n');
} finally {
  await client.close();
}
