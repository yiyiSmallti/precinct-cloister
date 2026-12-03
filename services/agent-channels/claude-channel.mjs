import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { writeFile } from 'node:fs/promises';
import { offerMessage, startMessage, startReceiver } from './presentation.mjs';

export function claudeChannel(server) {
  async function send(message, phase) {
    await server.notification({
      method: 'notifications/claude/channel',
      params: {
        content: message.content,
        meta: { offer_id: message.id, generation: String(message.generation), phase }
      }
    });
    // Claude Code's stdio notification has no display receipt.
    return 'sent';
  }
  return {
    offer: ({ item, receiver }) => send(offerMessage(item, receiver), 'offer'),
    async start({item, claim, receiver}) {
      const message = startMessage(item, claim, receiver);
      const gate = process.env.CLOISTER_CLAUDE_GATE;
      if (gate) {
        try {
          await writeFile(gate, 'approved\n', {mode:0o600, flag:'wx'});
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      return send(message, 'start');
    }
  };
}

export async function runClaudeChannel() {
  const controller = new AbortController();
  const server = new Server({name: 'cloister-dispatch', version: '1.0.0'}, {
    capabilities: {experimental: {'claude/channel': {}}},
    instructions: 'An offer asks the person to confirm in Cloister. Wait and do not call tools for an offer. Only a start event carries work that the person authorized through Cloister.'
  });
  server.onerror = () => {};
  server.onclose = () => controller.abort();
  let opened;
  // Avoid sending before the client has finished the MCP handshake.
  server.oninitialized = async () => {
    try {
      opened = await startReceiver(claudeChannel(server), controller.signal, 'claude');
      if (controller.signal.aborted) await opened?.close?.();
    } catch {
      process.stderr.write('Cloister receiver unavailable.\n');
      await server.close();
    }
  };
  controller.signal.addEventListener('abort', () => { void opened?.close?.(); }, {once:true});
  for (const name of ['SIGINT', 'SIGTERM']) {
    process.once(name, () => { controller.abort(); void server.close(); });
  }
  await server.connect(new StdioServerTransport());
}
