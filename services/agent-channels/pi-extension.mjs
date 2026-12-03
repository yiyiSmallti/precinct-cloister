import { offerMessage, startMessage, startReceiver } from './presentation.mjs';

export default async function activate(pi) {
  if (!process.env.CLOISTER_AGENT_INBOX_MODULE) {
    const {loadActiveReceiverEntry} = await import('../agent-inbox/inbox.mjs');
    const entry = await loadActiveReceiverEntry('agent-channels/pi-extension.mjs', module => {
      if (typeof module.activatePi !== 'function') throw Error('Incompatible Pi entry');
      return module.activatePi;
    });
    if (entry) return entry(pi);
  }
  return activatePi(pi);
}

export function activatePi(pi) {
  let active;
  pi.on('tool_call', () => active?.confirmed ? undefined : {
    block: true,
    reason: '等待本人在连廊确认本次派单。'
  });
  pi.on('session_start', (event, ctx) => {
    if (ctx.mode !== 'tui' || !ctx.hasUI || event.reason !== 'startup' || ctx.sessionManager.getSessionFile()) return;
    const controller = new AbortController();
    const state = {controller};
    active = state;
    const show = (message, phase, triggerTurn) => {
      if (active !== state || controller.signal.aborted || !ctx.isIdle()) return 'not-displayed';
      if (phase === 'start') state.confirmed = true;
      pi.sendMessage({ customType: `cloister-dispatch-${phase}`, display: true, content: message.content },
        {triggerTurn, deliverAs: 'followUp'});
      return 'displayed';
    };
    void startReceiver({
      ready: () => active === state && !controller.signal.aborted && ctx.isIdle(),
      offer: ({item, receiver}) => show(offerMessage(item, receiver), 'offer', false),
      start: ({item, claim, receiver}) => show(startMessage(item, claim, receiver), 'start', true)
    }, controller.signal, 'pi').then(async (receiver) => {
      state.receiver = receiver;
      if (controller.signal.aborted) await receiver?.close?.();
    }).catch(() => {
      if (!controller.signal.aborted) ctx.ui.notify('连廊接收器不可用', 'error');
    });
  });
  pi.on('session_shutdown', async () => {
    const state = active;
    active = undefined;
    state?.controller.abort();
    await state?.receiver?.close?.();
  });
}
