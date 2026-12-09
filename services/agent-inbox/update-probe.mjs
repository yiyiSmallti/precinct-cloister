// Executed by the trusted updater in a separate read-only Node process. The
// candidate is the working directory. Do not call runInbox or startReceiver.
import {createPublicKey} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = name => import(pathToFileURL(join(process.cwd(), name)).href);
function methods(object, names) {
  if (!names.every(name => typeof object?.[name] === 'function')) throw Error('Incompatible candidate interface');
}

const inbox = await load('agent-inbox/inbox.mjs');
methods(inbox, ['runInbox', 'receiverUpdates', 'loadActiveReceiverEntry']);
methods(inbox.pollingCore, ['cycle', 'connectRemote', 'createAdapter']);
const updates = inbox.receiverUpdates();
methods(updates, ['atBoundary', 'check', 'disconnect', 'close']);
methods(updates.core, ['cycle', 'connectRemote', 'createAdapter']);
methods(await load('agent-inbox/update.mjs'), ['activeInstall', 'checkForUpdate']);
methods(await load('agent-inbox/service.mjs'), ['describeServicePlan', 'installService', 'uninstallService', 'serviceStatus']);
if (process.argv[2]) {
  const {releasePublicKey} = await load('agent-inbox/release-key.mjs');
  const key = createPublicKey(releasePublicKey).export({type: 'spki', format: 'der'});
  if (key.toString('base64') !== process.argv[2]) throw Error('Incompatible release key');
}

methods(await load('agent-channels/inbox-bridge.mjs'), ['startReceiver']);
methods(await load('agent-channels/claude-channel.mjs'), ['runClaudeChannel']);
methods(await load('agent-channels/agy.mjs'), ['runAgyChannel', 'handleAgyRequest']);
const pi = await load('agent-channels/pi-extension.mjs');
methods(pi, ['default', 'activatePi']);
const hooks = new Map();
await pi.activatePi({on(name, handler) { hooks.set(name, handler); }});
for (const name of ['tool_call', 'session_start', 'session_shutdown']) {
  if (typeof hooks.get(name) !== 'function') throw Error('Incompatible Pi activation');
}
process.stdout.write('receiver-probe-ok\n');
