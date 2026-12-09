// Continue the real Gitea-backed board login with the same browser and Project fixture.
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { cycle, openState } from '../services/agent-inbox/state.mjs';
import { check, until } from './instance-forge/runtime.mjs';

const dispatch = '/v1/project/dispatch';

export async function exerciseBoardDispatch(browser, f, fixture) {
  const { publicOrigin, actor } = f;
  const url = new URL(publicOrigin);
  const project = new URL(fixture.project);
  check(url.origin === publicOrigin && url.protocol === 'https:' && url.hostname.endsWith('.localhost') &&
    project.hostname === '127.0.0.1' && Number(project.port) === f.projectPort,
  'dispatch requires the isolated board gateway and Project listener');
  const profile = process.env.CLOISTER_INSTANCE_FILE;
  check(profile && isAbsolute(profile), 'dispatch requires the absolute disposable instance profile');

  // Browser fetch uses the existing HttpOnly session. Only this receiver's dispatch calls send its proof.
  async function request(method, path, { body, proof, status = 200 } = {}) {
    check(path.startsWith('/v1/project/') || path.startsWith('/v1/projects'), 'dispatch request must be a Project route');
    check(!proof || path.startsWith(dispatch + '/'), 'receiver proof must stay on dispatch routes');
    const result = await browser.evaluate(`(async () => {
      if (location.origin !== ${JSON.stringify(publicOrigin)}) return null;
      const response = await fetch(${JSON.stringify(path)}, ${JSON.stringify({
        method, credentials: 'same-origin', redirect: 'error',
        headers: {
          'X-Cloister-Web': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(proof === undefined ? {} : { 'X-Cloister-Receiver-Proof': proof })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      })});
      return { status: response.status, value: response.ok ? await response.json() : null };
    })()`);
    check(result?.status === status, method + ' ' + path.split('?')[0] + ' expected HTTP ' + status +
      ', received ' + (result?.status ?? 'no response'));
    return result.value;
  }

  const whoami = () => request('GET', '/v1/project/web/me');
  const me = await whoami();
  check(me.provider === 'gitea' && me.user_id === actor.member, 'expected the mapped Gitea board session');
  const taskBody = 'isolated-board-body-' + randomUUID();
  const summary = 'Isolated board dispatch completed';
  const created = await request('POST', '/v1/projects', {
    status: 201, body: { name: 'Second instance board dispatch' }
  });
  const issuePath = '/v1/projects/' + encodeURIComponent(created.id) + '/issues';
  const issue = await request('POST', issuePath, {
    status: 201, body: {
      title: 'Board dispatch acceptance', body: taskBody, assignee: actor.member, kind: 'answer', review: false
    }
  });
  check(issue.creator === actor.member && issue.assignee === actor.member && issue.state === 'pending',
    'the same board member publishes a pending issue assigned to themselves');

  const oldProfile = process.env.CLOISTER_RECEIVER_INSTANCE_FILE;
  process.env.CLOISTER_RECEIVER_INSTANCE_FILE = profile;
  let receiver;
  try {
    receiver = openState(fixture.tempReceiverDirectory());
    check(receiver.get('publicOrigin') === publicOrigin, 'receiver uses the board instance profile');
    receiver.set('member', actor.member);
    receiver.set('binding', { conversation: randomUUID() });
    const { proof } = receiver;
    const inboxPath = dispatch + '/inbox?receiver=' + encodeURIComponent(receiver.receiver);
    const mailbox = () => request('GET', inboxPath, { proof });
    const inbox = await mailbox();
    const offers = inbox.items.filter(item => item.issue_id === issue.id);
    check(offers.length === 1 && offers[0].phase === 'offer' && !JSON.stringify(offers).includes(taskBody),
      'receiver inbox exposes only the offer before confirmation');
    const [offer] = offers;
    const decisionPath = '/board/dispatch/' + offer.id + '/' + receiver.receiver;
    check(offer.decision_url === publicOrigin + decisionPath, 'offer points to the active second-instance board');
    const pickup = { id: offer.id, receiver: receiver.receiver };
    const assignmentPath = dispatch + '/' + offer.id;
    const hits = [];
    // Reuse the production receipt loop with a thin mapping to the Project routes.
    const remote = async (tool, args) => {
      hits.push(tool);
      if (tool !== 'whoami') {
        check(args.receiver === pickup.receiver && (!Object.hasOwn(args, 'id') || args.id === pickup.id),
          'receiver invokes Project for the selected assignment');
      }
      switch (tool) {
        case 'whoami':
          return { platform: 'cloister', member: (await whoami()).user_id };
        case 'cloister_inbox':
          return mailbox();
        case 'cloister_delivery_ack':
          return request('POST', assignmentPath + '/ack', { proof, body: { ...pickup, phase: args.phase } });
        case 'cloister_task_claim':
          return request('POST', assignmentPath + '/claim', { proof, body: pickup });
        case 'cloister_task_report':
          return request('POST', assignmentPath + '/report', {
            proof, body: { ...pickup, state: args.state, summary: args.summary }
          });
        default:
          throw new Error('unexpected receiver operation');
      }
    };
    const notices = new Map();
    const adapter = {
      idempotent: false,
      async observe({ key }) { return notices.get(key)?.receipt ?? { status: 'missing', idle: true }; },
      async send(event) {
        check(!notices.has(event.key) && event.id === offer.id && event.issue_id === issue.id &&
          event.generation === issue.generation, 'receiver presents each phase once for the same issue generation');
        notices.set(event.key, { event, receipt: { status: 'pending' } });
      }
    };
    const tick = () => cycle(receiver, remote, adapter, offer.id);

    await tick();
    const [notice] = notices.values();
    check(notices.size === 1 && notice.event.phase === 'offer' && notice.event.decision_url === offer.decision_url &&
      notice.event.task === undefined, 'presentation contains the confirmation link without execution content');
    notice.receipt = { status: 'displayed' };
    await tick();
    await request('POST', assignmentPath + '/claim', { proof, body: pickup, status: 409 });
    check(!hits.includes('cloister_task_claim') && notices.size === 1, 'presentation ACK alone cannot start the issue');

    // Submit the real HTML form so the browser supplies the same session, Origin and CSRF fields.
    await browser.navigate(offer.decision_url);
    await browser.waitForLocation('dispatch confirmation page', current => current.href === offer.decision_url);
    const button = 'form[method=post] button[name=decision][value=start]';
    await until('signed-in decision form', () => browser.evaluate(`(() => {
      const control = document.querySelector(${JSON.stringify(button)});
      return control?.form.action === location.href &&
        document.querySelector('.dispatch-body')?.textContent === ${JSON.stringify(taskBody)};
    })()`));
    const beforeSubmit = browser.seen.length;
    await browser.button(button);
    const confirmed = await until('dispatch form response',
      () => browser.seen.slice(beforeSubmit).find(entry => entry.path === offer.decision_url));
    check(confirmed.status === 200, 'dispatch form expected HTTP 200, received ' + confirmed.status);
    await until('signed-in member confirmed dispatch', () =>
      browser.evaluate(`document.querySelector('main h1')?.textContent === '已确认开始'`));
    // The form response blocks fetch by CSP. Resume Project calls from the normal board page.
    await browser.navigate(publicOrigin + '/board/');
    await browser.waitForLocation('return to the board after confirmation',
      current => current.origin === publicOrigin && current.pathname === '/board/');

    await tick();
    const started = [...notices.values()].find(item => item.event.phase === 'start');
    check(notices.size === 2 && started?.event.task?.body === taskBody &&
      hits.filter(tool => tool === 'cloister_task_claim').length === 1, 'only the confirmed receiver claims execution content');
    started.receipt = { status: 'finished', state: 'completed', summary };
    await tick();
    await tick();
    check(hits.filter(tool => tool === 'cloister_task_report').length === 1, 'receiver reports completion once');

    // Replay the same HTTP result and then read the persisted issue history through the board session.
    const replay = await request('POST', assignmentPath + '/report', {
      proof, body: { ...pickup, state: 'completed', summary }
    });
    check(replay.issue_state === 'completed', 'identical result replay is idempotent');
    const result = await request('GET', issuePath + '/' + encodeURIComponent(issue.id));
    check(result.issue.state === 'completed' && result.issue.generation === issue.generation &&
      result.deliveries.length === 1 && result.deliveries[0].state === 'merged' &&
      result.deliveries[0].reference.text === summary &&
      result.events.filter(event => event.state === 'completed').length === 1 &&
      result.events.filter(event => event.event === 'external_claimed').length === 1,
    'the board records exactly one claim, delivery and completion for the issue');
    check((await whoami()).user_id === actor.member, 'the original Gitea-backed board session remains active');
    console.log('PASS same Gitea-backed board session published, confirmed, claimed and completed one issue');
  } finally {
    receiver?.db.close();
    if (oldProfile === undefined) delete process.env.CLOISTER_RECEIVER_INSTANCE_FILE;
    else process.env.CLOISTER_RECEIVER_INSTANCE_FILE = oldProfile;
  }
}
