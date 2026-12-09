import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeAdapter } from '../inbox-bridge.mjs';
import { offerMessage, startMessage } from '../presentation.mjs';
import { cycle, openState } from '../../agent-inbox/state.mjs';
import { id, privateTitle, privateBody } from './resource.mjs';
import { decisionURL, loadInstance } from '../../agent-inbox/instance.mjs';
const legacyOrigin = 'https://xjrckj.com:18081';

const dir = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'cloister-inbox-bridge-qa-'));
const state = openState(dir);
const task = {
  id, project_id:'178b32d8-1cee-4dae-9e44-2116ee6ff123', issue_id:'178b32d8-1cee-4dae-9e44-2116ee6ff124',
  generation:7, assignee:'qa-user', title:privateTitle, body:privateBody, kind:'answer'
};
const {publicOrigin} = loadInstance();
const foreignOrigin = publicOrigin === legacyOrigin ? 'https://other.invalid' : legacyOrigin;
let decision_url = decisionURL(foreignOrigin, id, state.receiver);
let browserConfirmed = false;
const handled = [], acknowledgments = [];
let claims = 0;
const adapter = makeAdapter({
  offer: ({item,receiver}) => {
    const shown = offerMessage(item,receiver).content;
    assert(!shown.includes(privateTitle) && !shown.includes(privateBody));
    handled.push('offer');
    return 'displayed';
  },
  start: ({item,claim,receiver}) => {
    assert(browserConfirmed);
    const shown = startMessage(item,claim,receiver).content;
    assert(shown.includes(privateBody) && !shown.includes(privateTitle));
    handled.push('start');
    return 'displayed';
  }
});
async function remote(name,args) {
  if (name === 'whoami') return {member:'qa-user',platform:'cloister'};
  assert.equal(args.receiver,state.receiver);
  if (name === 'cloister_inbox')
    return {items:[{...task,decision_url,phase:browserConfirmed ? 'start' : 'offer'}]};
  assert.equal(args.id,id);
  if (name === 'cloister_task_claim') {
    assert(browserConfirmed);
    claims++;
    return task;
  }
  if (name === 'cloister_delivery_ack') {
    acknowledgments.push(args.phase);
    return {id,phase:args.phase,acknowledged:true};
  }
  throw Error('Unexpected inbox operation');
}
try {
  state.set('member','qa-user');
  state.set('binding',{type:'stdio',conversation:'qa-mcp'});
  await assert.rejects(cycle(state,remote,adapter), /Invalid offer envelope or destination/);
  assert.deepEqual(handled,[]);
  assert.equal(state.db.prepare('SELECT count(*) AS n FROM delivery').get().n,0);
  decision_url = decisionURL(publicOrigin, id, state.receiver);
  await cycle(state,remote,adapter);
  await cycle(state,remote,adapter);
  assert.equal(claims,0);
  assert.deepEqual(handled,['offer']);
  assert.deepEqual(acknowledgments,['offer']);
  browserConfirmed = true;
  decision_url = decisionURL(foreignOrigin, id, state.receiver);
  await assert.rejects(cycle(state,remote,adapter), /Invalid offer envelope or destination/);
  assert.equal(claims,0);
  decision_url = decisionURL(publicOrigin, id, state.receiver);
  await cycle(state,remote,adapter);
  await cycle(state,remote,adapter);
  await cycle(state,remote,adapter);
  assert.equal(claims,1);
  assert.deepEqual(handled,['offer','start']);
  assert.deepEqual(acknowledgments,['offer','start']);
  console.log('PASS shared receiver cycle: display receipt alone did not claim; only confirmed fixture reached start once.');
} finally {
  state.db.close();
  await rm(dir,{recursive:true,force:true});
}
