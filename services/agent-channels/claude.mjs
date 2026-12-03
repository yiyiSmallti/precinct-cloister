import { runClaudeChannel } from './claude-channel.mjs';

try {
  await runClaudeChannel();
} catch {
  process.stderr.write('Could not start the isolated Cloister channel.\n');
  process.exitCode = 1;
}
