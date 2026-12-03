import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { cycle, exclusive, openState } from '../agent-inbox/state.mjs';
import { defaultStateDir } from '../agent-inbox/storage.mjs';

const hostEntrypoint = {
  claude: fileURLToPath(new URL('./claude.mjs', import.meta.url)),
  pi: fileURLToPath(new URL('./pi-extension.mjs', import.meta.url))
};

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
    const {connectRemote} = await import('../agent-inbox/oauth.mjs');
    const adapter = makeAdapter({offer, start, ready});
    const stop = new AbortController();
    if (signal.aborted) stop.abort();
    else signal.addEventListener('abort', () => stop.abort(), {once:true});
    const work = (async () => {
      let remote;
      let available = true;
      try {
        while (!stop.signal.aborted) {
          try {
            remote ??= await connectRemote(state);
            if (stop.signal.aborted) break;
            await cycle(state, remote.call, adapter);
            available = true;
          } catch {
            if (available) process.stderr.write('Cloister inbox is paused. Check the isolated profile and browser login.\n');
            available = false;
            await remote?.close().catch(() => {});
            remote = undefined;
          }
          await delay(available ? 2000 : 8000, undefined, {signal:stop.signal}).catch(() => {});
        }
      } finally {
        await remote?.close().catch(() => {});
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
