import { runClaudeChannel } from './claude-channel.mjs';

try {
  let entry;
  if (!process.env.CLOISTER_AGENT_INBOX_MODULE) {
    const {loadActiveReceiverEntry} = await import('../agent-inbox/inbox.mjs');
    entry = await loadActiveReceiverEntry('agent-channels/claude-channel.mjs', module => {
      if (typeof module.runClaudeChannel !== 'function') throw Error('Incompatible Claude entry');
      return module.runClaudeChannel;
    });
  }
  await (entry ?? runClaudeChannel)();
} catch {
  process.stderr.write('Could not start the isolated Cloister channel.\n');
  process.exitCode = 1;
}
