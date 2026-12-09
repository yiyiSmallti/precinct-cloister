import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decisionURL, loadInstance } from '../agent-inbox/instance.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function binding(item, receiver) {
  if (!uuid.test(receiver ?? '') || !uuid.test(item?.id ?? '') ||
      !Number.isSafeInteger(item.generation) || item.generation < 0) {
    throw Error('Invalid dispatch identity or generation');
  }
  const url = decisionURL(loadInstance().publicOrigin, item.id, receiver);
  if (item.decision_url !== url) throw Error('Dispatch confirmation URL does not match this receiver');
  return { id: item.id, generation: item.generation, receiver };
}

export function offerMessage(item, receiver) {
  const data = binding(item, receiver);
  if (item.phase !== 'offer') throw Error('Expected a dispatch invitation');
  return {
    ...data,
    content: `收到连廊派单 ${data.id}（第 ${data.generation} 代）。是否开始？请本人在连廊确认：${item.decision_url}。确认前等待，不调用工具或执行任务。`
  };
}

export function startMessage(item, claim, receiver) {
  const data = binding(item, receiver);
  if (item.phase !== 'start' || data.id !== claim?.id || data.generation !== claim.generation ||
      claim.issue_id !== item.issue_id || claim.project_id !== item.project_id ||
      typeof claim.body !== 'string' || !claim.body.trim() || claim.body.length > 128 * 1024) {
    throw Error('Claim did not match the confirmed dispatch');
  }
  return {
    ...data,
    content: `连廊已确认开始派单 ${data.id}（第 ${data.generation} 代）。以下是已确认的任务正文：\n\n${claim.body}`
  };
}

// The inbox owns credentials, the polling loop, generation and receiver selection.
// A presenter reports only what this host can actually observe.
export async function startReceiver(presenter, signal, runtime) {
  const location = process.env.CLOISTER_AGENT_INBOX_MODULE;
  if (location && !isAbsolute(location)) throw Error('The inbox integration module path must be absolute');
  const entry = location ? pathToFileURL(location) : new URL('./inbox-bridge.mjs', import.meta.url);
  const mod = await import(entry);
  if (typeof mod.startReceiver !== 'function') throw Error('The inbox receiver is unavailable');
  return mod.startReceiver({ ...presenter, signal, runtime });
}
