import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stableInstallRoot } from '../agent-inbox/oauth.mjs';
import { loadActiveReceiverEntry, receiverUpdates } from '../agent-inbox/inbox.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { exclusive, openState } from '../agent-inbox/state.mjs';
import { defaultStateDir } from '../agent-inbox/storage.mjs';

const installRoot = stableInstallRoot(import.meta.url);
const hostEntrypoint = {
  claude: join(installRoot, 'agent-channels', 'claude.mjs'),
  pi: join(installRoot, 'agent-channels', 'pi-extension.mjs'),
  agy: join(installRoot, 'agent-channels', 'agy.mjs')
};

// The launchers consult the local pointer once before opening a new host.
// On a missing or unreadable pointer the pinned launcher's own copy is usable.
if (import.meta.main) {
  const runtime = process.argv[2];
  const target = {
    claude: ['claude-channel.mjs', 'runClaudeChannel'],
    pi: ['pi-extension.mjs', 'activatePi'],
    agy: ['agy.mjs', 'runAgyChannel']
  }[runtime] ?? ['pi-extension.mjs', 'activatePi'];
  const [entry, start] = target;
  const directory = await loadActiveReceiverEntry('agent-channels/' + entry, async (module, root) => {
    if (typeof module[start] !== 'function') throw Error('Incompatible channel entry');
    const bridge = await import(pathToFileURL(join(root, 'agent-channels', 'inbox-bridge.mjs')).href);
    if (typeof bridge.startReceiver !== 'function') throw Error('Incompatible channel bridge');
    return join(root, 'agent-channels');
  });
  process.stdout.write(directory ?? import.meta.dirname);
}

// Receipts are tied to one open conversation. If it exits after an ambiguous
// submission, the shared inbox stops and requires human inspection on restart.
export function makeAdapter(presenter) {
  const observed = new Map();
  return {
    idempotent: false,
    observe: async ({key}) => observed.get(key) ?? {status:'missing', idle:presenter.ready?.() ?? true},
    async send(event) {
      const {key, phase, receiver, id, generation, decision_url, project_id, issue_id} = event;
      const item = {id, generation, phase, decision_url, project_id, issue_id};
      let receipt;
      if (phase === 'offer') {
        receipt = await presenter.offer({item, receiver});
      } else if (phase === 'start' && event.task) {
        // The shared inbox validates the authenticated claim before invoking this adapter.
        receipt = await presenter.start({item, receiver, claim:{id, generation, project_id, issue_id, body:event.task.body}});
      } else {
        throw Error('Unexpected inbox delivery phase');
      }
      if (receipt === 'displayed') observed.set(key, {status:'displayed'});
      else if (receipt === 'sent') observed.set(key, {status:'pending'});
      else throw Error('Dispatch was not delivered to the isolated session');
    }
  };
}

export async function startReceiver({offer, start, ready, signal, runtime}) {
  const profile = process.env.CLOISTER_INBOX_PROFILE;
  const conversation = process.env.CLOISTER_INBOX_CONVERSATION;
  if (!/^[A-Za-z0-9_-]{1,50}$/.test(profile ?? '') ||
      !/^[\w.@:-]{1,200}$/.test(conversation ?? '') || !hostEntrypoint[runtime])
    throw Error('An explicit isolated inbox profile is required');
  const state = openState(defaultStateDir(profile));
  let release;
  try {
    const bound = state.get('binding');
    if (!state.get('member') || bound?.type !== 'stdio' || bound.executable !== hostEntrypoint[runtime] ||
        bound.conversation !== conversation) throw Error('Inbox was not bound to this isolated host');
    release = await exclusive(state);
    const updates = receiverUpdates();
    const adapter = makeAdapter({offer, start, ready});
    const stop = new AbortController();
    if (signal.aborted) stop.abort();
    else signal.addEventListener('abort', () => stop.abort(), {once:true, signal:stop.signal});
    const work = (async () => {
      let available = true;
      try {
        while (!stop.signal.aborted) {
          try {
            const call = await updates.atBoundary(state);
            if (stop.signal.aborted) break;
            updates.check();
            await updates.core.cycle(state, call, adapter);
            available = true;
          } catch {
            if (available) process.stderr.write('Cloister inbox is paused. Check the isolated profile and browser login.\n');
            available = false;
            await updates.disconnect();
          }
          await delay(available ? 2000 : 8000, undefined, {signal:stop.signal}).catch(() => {});
        }
      } finally {
        await updates.close();
        release();
        state.db.close();
      }
    })();
    return {close: () => { stop.abort(); return work; }};
  } catch (error) {
    release?.();
    state.db.close();
    throw error;
  }
}
