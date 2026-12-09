// Isolated example only. The fixture uses a standard MCP subscription over two real stdio transports.
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceUpdatedNotificationSchema, SubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { receiver, uri } from './resource.mjs';

export async function startReceiver({offer, ready, signal, runtime}) {
  const client = new Client({name: 'local-qa-receiver', version: '1.0.0'});
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./resource-server.mjs', import.meta.url))],
    env: process.env.CLOISTER_INSTANCE_FILE ? {CLOISTER_INSTANCE_FILE: process.env.CLOISTER_INSTANCE_FILE} : {},
    stderr: 'ignore'
  });
  let handled = false;
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, async ({params}) => {
    if (params.uri !== uri || handled || signal.aborted) return;
    handled = true;
    try {
      const result = await client.readResource({uri});
      for (let attempt = 0; attempt < 20 && !signal.aborted; attempt++) {
        if (!ready || ready()) {
          const delivery = await offer({item: JSON.parse(result.contents[0].text), receiver});
          if (delivery === (runtime === 'claude' ? 'sent' : 'displayed')) return;
        }
        await delay(250, undefined, {signal});
      }
      if (!signal.aborted) process.stderr.write('ISOLATED_QA_PRESENTER_NOT_READY\n');
    } catch {
      if (!signal.aborted) process.stderr.write('ISOLATED_QA_MCP_DELIVERY_FAILED\n');
    }
  });
  client.onerror = () => {};
  try {
    await client.connect(transport);
    await client.request(SubscribeRequestSchema.parse({method: 'resources/subscribe', params: {uri}}), z.object({}));
  } catch (error) {
    await client.close();
    throw error;
  }
  let closed;
  return {close: () => (closed ||= client.close())};
}
