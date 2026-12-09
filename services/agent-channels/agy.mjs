#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { offerMessage, startMessage, startReceiver } from './presentation.mjs';

const protocol = 'cloister.inbox.v1';
const serviceBase = '/product.v1.ConversationService/';
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const loopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/;

export function resolveAgyConfig(env = process.env) {
  let fileConfig = {};
  const candidates = env.CLOISTER_AGY_CONFIG
    ? [env.CLOISTER_AGY_CONFIG]
    : [
        ...(process.platform === 'win32' && env.LOCALAPPDATA
          ? [join(env.LOCALAPPDATA, 'Cloister Agent Inbox', 'agy-ls.json')]
          : []),
        join(homedir(), '.config', 'cloister-agy-ls.json')
      ];
  for (const configPath of candidates) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      if (raw && typeof raw === 'object') { fileConfig = raw; break; }
    } catch {}
  }
  const address = (env.ANTIGRAVITY_LS_ADDRESS || fileConfig.address || '').trim();
  const csrfToken = (env.ANTIGRAVITY_CSRF_TOKEN || fileConfig.csrfToken || '').trim();
  const projectId = (env.CLOISTER_AGY_PROJECT_ID || env.ANTIGRAVITY_PROJECT_ID || fileConfig.projectId || '').trim();
  const model = (env.CLOISTER_AGY_MODEL || fileConfig.model || '').trim();
  if (!loopbackHost.test(address) || !csrfToken) {
    throw Error('Antigravity local ConversationService address or CSRF token is unavailable');
  }
  return { address, csrfToken, projectId: projectId || undefined, model: model || undefined };
}

export async function callConversationService(config, method, body, fetchImpl = fetch) {
  const response = await fetchImpl(`http://${config.address}${serviceBase}${method}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': config.csrfToken
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw Error(`ConversationService ${method} failed with HTTP ${response.status}`);
  return response.json();
}

function eventTag(key) {
  return 'cloister-event:' + key;
}

async function findByEventKey(config, key, fetchImpl) {
  const data = await callConversationService(config, 'ListConversations', {
    pageSize: 5,
    tags: [eventTag(key)],
    includeArchived: true
  }, fetchImpl);
  return Array.isArray(data?.conversations) ? data.conversations[0] ?? null : null;
}

async function targetIdle(config, conversation, fetchImpl) {
  if (!uuidPattern.test(conversation ?? '')) return true;
  try {
    const data = await callConversationService(config, 'GetConversation', { conversationId: conversation }, fetchImpl);
    const runState = data?.state?.runState;
    return !runState || runState === 'RUN_STATE_IDLE';
  } catch {
    return true;
  }
}

async function createDispatchConversation(config, { key, id, generation, phase, content }, fetchImpl) {
  const titlePrefix = phase === 'start' ? '连廊任务' : '连廊派单确认';
  const payload = {
    title: `${titlePrefix} ${id.slice(0, 8)} (g${generation})`,
    tags: ['cloister-inbox', `cloister-${phase}:${id}`, eventTag(key)],
    prompt: [{ text: content }]
  };
  if (config.projectId) payload.projectId = config.projectId;
  if (config.model) payload.model = config.model;
  const created = await callConversationService(config, 'CreateConversation', payload, fetchImpl);
  if (!created?.conversation?.id) throw Error('ConversationService did not return a conversation id');
  return created.conversation;
}

export async function handleAgyRequest(request, { env = process.env, fetchImpl = fetch } = {}) {
  if (!request || request.protocol !== protocol || !['inspect', 'deliver'].includes(request.method)) {
    throw Error('Invalid cloister.inbox.v1 request');
  }
  const identity = {
    protocol,
    key: request.key,
    member: request.member,
    receiver: request.receiver,
    conversation: request.conversation,
    id: request.id,
    generation: request.generation,
    phase: request.phase
  };
  const config = resolveAgyConfig(env);
  const existing = await findByEventKey(config, request.key, fetchImpl);
  if (request.method === 'inspect') {
    if (existing) return { ...identity, status: 'displayed' };
    const idle = await targetIdle(config, request.conversation, fetchImpl);
    return { ...identity, status: 'missing', idle };
  }
  if (existing) return { ...identity, status: 'displayed' };
  let message;
  if (request.phase === 'offer') {
    message = offerMessage(request, request.receiver);
  } else if (request.phase === 'start') {
    message = startMessage(request, {
      id: request.id,
      generation: request.generation,
      project_id: request.project_id,
      issue_id: request.issue_id,
      body: request.task?.body
    }, request.receiver);
  } else {
    throw Error('Unexpected inbox delivery phase');
  }
  await createDispatchConversation(config, {
    key: request.key,
    id: request.id,
    generation: request.generation,
    phase: request.phase,
    content: message.content
  }, fetchImpl);
  return { ...identity, status: 'displayed' };
}

export async function runAgyChannel({ env = process.env, fetchImpl = fetch } = {}) {
  const config = resolveAgyConfig(env);
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let receiver;
  try {
    receiver = await startReceiver({
      ready: () => true,
      async offer({ item, receiver: receiverId }) {
        const msg = offerMessage(item, receiverId);
        const key = `${item.id}:${item.generation}:offer`;
        const existing = await findByEventKey(config, key, fetchImpl);
        if (!existing) {
          await createDispatchConversation(config, {
            key, id: item.id, generation: item.generation, phase: 'offer', content: msg.content
          }, fetchImpl);
        }
        return 'displayed';
      },
      async start({ item, receiver: receiverId, claim }) {
        const msg = startMessage(item, claim, receiverId);
        const key = `${item.id}:${item.generation}:start`;
        const existing = await findByEventKey(config, key, fetchImpl);
        if (!existing) {
          await createDispatchConversation(config, {
            key, id: item.id, generation: item.generation, phase: 'start', content: msg.content
          }, fetchImpl);
        }
        return 'displayed';
      }
    }, stop.signal, 'agy');
    await new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await receiver?.close();
  }
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 256 * 1024) throw Error('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

if (import.meta.main) {
  try {
    if (process.argv.includes('--channel')) {
      let entry;
      if (!process.env.CLOISTER_AGENT_INBOX_MODULE) {
        const { loadActiveReceiverEntry } = await import('../agent-inbox/inbox.mjs');
        entry = await loadActiveReceiverEntry('agent-channels/agy.mjs', module => {
          if (typeof module.runAgyChannel !== 'function') throw Error('Incompatible Antigravity entry');
          return module.runAgyChannel;
        });
      }
      await (entry ?? runAgyChannel)();
    } else {
      const request = JSON.parse(await readStdin());
      const reply = await handleAgyRequest(request);
      process.stdout.write(JSON.stringify(reply) + '\n');
    }
  } catch (error) {
    process.stderr.write((error?.message || 'Antigravity Cloister adapter failed') + '\n');
    process.exitCode = 1;
  }
}
