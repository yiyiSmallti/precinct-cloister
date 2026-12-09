import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ReadResourceRequestSchema, SubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { decisionURL, loadInstance } from '../../agent-inbox/instance.mjs';

export const uri = 'cloister://qa/dispatch/current';
export const id = '178b32d8-1cee-4dae-9e44-2116ee6ff121';
export const receiver = '178b32d8-1cee-4dae-9e44-2116ee6ff122';
export const privateTitle = 'PRIVATE_QA_TITLE_DO_NOT_RENDER';
export const privateBody = 'PRIVATE_QA_BODY_DO_NOT_RENDER';

export async function runResource() {
  const server = new Server({name: 'local-qa-resource', version: '1.0.0'}, {
    capabilities: {resources: {subscribe: true}}
  });
  let available = false, timer;
  server.setRequestHandler(SubscribeRequestSchema, ({params}) => {
    if (params.uri !== uri) throw Error('Unknown resource');
    timer ||= setTimeout(() => {
      available = true;
      void server.notification({method: 'notifications/resources/updated', params: {uri}}).catch(() => {});
    }, 700);
    return {};
  });
  server.setRequestHandler(ReadResourceRequestSchema, ({params}) => {
    if (params.uri !== uri || !available) throw Error('Unknown resource');
    const offer = {
      id, generation: 7, phase: 'offer', title: privateTitle, body: privateBody,
      decision_url: decisionURL(loadInstance().publicOrigin, id, receiver)
    };
    return {contents: [{uri, mimeType: 'application/json', text: JSON.stringify(offer)}]};
  });
  server.onclose = () => clearTimeout(timer);
  await server.connect(new StdioServerTransport());
}
