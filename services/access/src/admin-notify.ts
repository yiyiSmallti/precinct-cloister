// Tells the organization's administrators on WeCom that a device waits for their approval.
//
// The message goes into the bot host's WeCom queue (bot_wecom_out, services/bothost/migrations/304_wecom.sql), the
// same way the bot host queues its own notices to one WeCom user (WecomChannel.notice): the bot host sends it. No new
// channel. Without the bot host's tables, or without an administrator reachable on WeCom, nothing is queued and the
// reason is logged; the join itself never depends on it.
import { sha256 } from './crypto.ts'
import type { Queryable } from './db.ts'
import { orgAdminAccounts } from './roles.ts'
import { resolveWecomTouser } from './wecom-binding.ts'

/** The board page where administrators approve devices (services/project/web/devices.js: 设备与成员). */
export const BOARD_DEVICES_PATH = '/board/#/devices'

export interface PendingDevice { device_id: string; org_user_id: string; display_name?: string; device_name: string }

/** The text an administrator reads on WeCom. */
export function pendingDeviceText(d: PendingDevice, boardUrl?: string): string {
  const who = d.display_name && d.display_name !== d.org_user_id ? `${d.display_name}（${d.org_user_id}）` : d.org_user_id
  const where = boardUrl ? `请到连廊看板的「设备与成员」页批准或拒绝：${new URL(BOARD_DEVICES_PATH, boardUrl).toString()}` : '请到管理端批准或拒绝。'
  return `有一台新设备在等组织管理员批准：${who} 的「${d.device_name}」。\n批准之前，这台设备用不了组织的功能。${where}`
}

/**
 * Queues the notice for every organization administrator (the accounts in CLOISTER_ORG_ADMINS, or org_admin and
 * org_owner when it is unset; not those who have left) that WeCom can reach. Idempotent per device and administrator.
 * Returns how many were queued.
 */
export async function notifyPendingDevice(q: Queryable, d: PendingDevice, boardUrl: string | undefined, log: (msg: string) => void): Promise<number> {
  if (!(await q.query("SELECT to_regclass('bot_wecom_out') AS t")).rows[0].t) {
    log(`device ${d.device_id} is pending approval; administrators not told: the WeCom channel (bot host) is not set up`)
    return 0
  }
  const accounts = orgAdminAccounts()
  const admins = (await (accounts.length
    ? q.query('SELECT org_user_id FROM users WHERE org_user_id = ANY($1::text[]) AND left_at IS NULL ORDER BY org_user_id', [accounts])
    : q.query(`SELECT org_user_id FROM users WHERE org_role IN ('org_admin', 'org_owner') AND left_at IS NULL
    ORDER BY org_user_id`))).rows.map(r => r.org_user_id as string)
  if (!admins.length) {
    log(`device ${d.device_id} is pending approval; administrators not told: the organization has no org_admin`)
    return 0
  }
  const text = pendingDeviceText(d, boardUrl)
  const at = new Date().toISOString()
  let n = 0
  for (const admin of admins) {
    const touser = await resolveWecomTouser(q, admin)
    if (!touser) { log(`device ${d.device_id} is pending approval; administrator ${admin} has no WeCom account to tell`); continue }
    const m = {
      id: `out_access_device_pending_${sha256(`${admin}|${d.device_id}`).slice(0, 32)}`,
      channel: { source: 'wecom', thread: touser, address: { touser } }, kind: 'notice', text, at
    }
    const r = await q.query(`INSERT INTO bot_wecom_out(org_user_id, touser, message_id, message) VALUES ($1, $2, $3, $4)
      ON CONFLICT (org_user_id, message_id) DO NOTHING`, [admin, touser, m.id, m])
    if (r.rowCount) { n++; await q.query("SELECT pg_notify('cloister_wecom_out', $1)", [admin]) }
  }
  if (!n) log(`device ${d.device_id} is pending approval; no administrator could be told on WeCom`)
  return n
}
