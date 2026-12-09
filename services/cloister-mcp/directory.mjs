import { z } from 'zod';
import { instance } from '../gitea-mcp/instance.mjs';
import { ProjectError } from './project.mjs';

const account = z.string().regex(/^[A-Za-z0-9_.@-]{1,64}$/);
const invite = z.string().regex(/^inv_[a-f0-9]{20}$/);
const pageSize = z.number().int().min(1).max(100).default(50);

const messages = {
  400: '连廊目录参数无效',
  401: '连廊登录已过期或撤销',
  403: '当前成员没有目录操作权限',
  404: '目录功能未启用，或邀请不属于当前成员',
  409: '账号已存在、有尚未使用的邀请，或邀请当前状态不允许操作'
};

function invitation(row) {
  const { invite_id, org_user_id, display_name, department, state, pickup_state,
    created_at, expires_at, used_at, revoked_at, device_state, pickup_url } = row;
  return { invite_id, org_user_id, display_name, department, state, pickup_state,
    created_at, expires_at, used_at, revoked_at, device_state, pickup_url };
}

export function registerDirectoryTools(_server, ctx, accessUrl = instance().accessUrl) {
  const access = accessUrl.replace(/\/$/, '') + '/v1/internal/directory';
  const { tool, member, session } = ctx;

  async function call(method, path, body) {
    if (!/^wbs_[\w-]{43}$/.test(session ?? '') || typeof member !== 'string' || !member)
      throw new ProjectError('需要重新登录连廊', 401);
    let response;
    try {
      response = await fetch(access + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: 'Bearer ' + session,
          'x-cloister-member': encodeURIComponent(member),
          ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch {
      throw new ProjectError('连廊目录暂不可用。写入超时后，请先查看邀请列表再重试。', 503);
    }
    if (!response.ok) throw new ProjectError(messages[response.status] ?? '连廊目录暂不可用', response.status);
    return response.status === 204 ? null : response.json();
  }

  const route = id => '/invites/' + encodeURIComponent(id);
  tool('cloister_directory_invite', '由目录管理员为新连廊成员发邀请。返回供邀请发起人在看板浏览器打开的领取链接。', {
    org_user_id: account, display_name: z.string().trim().min(1).max(128),
    department: z.string().trim().max(128).optional()
  }, async ({ org_user_id, display_name, department }) =>
    invitation(await call('POST', '/invites', { org_user_id, display_name, department })));

  tool('cloister_directory_invites', '列出当前目录管理员本人发出的邀请和领取、加入、设备状态。', {
    limit: pageSize, before: invite.optional()
  }, async ({ limit, before }) => {
    const query = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
    const result = await call('GET', '/invites?' + query);
    return { invites: result.invites.map(invitation), next_before: result.next_before };
  });

  tool('cloister_directory_invite_status', '查看本人发出的指定邀请及其登记设备的状态。', { invite_id: invite },
    async ({ invite_id }) => invitation(await call('GET', route(invite_id))));

  tool('cloister_directory_invite_revoke', '撤销本人发出且尚未用于加入的邀请。', { invite_id: invite },
    async ({ invite_id }) => {
      await call('DELETE', route(invite_id));
      return { invite_id, state: 'revoked' };
    });

  tool('cloister_directory_device_approve', '批准本人邀请所登记的第一台待审批设备。请先和受邀人核对登记。', { invite_id: invite },
    async ({ invite_id }) => {
      const row = await call('POST', route(invite_id) + '/approve');
      return { invite_id: row.invite_id, org_user_id: row.org_user_id, device_state: row.device_state };
    });

  const approvalId = z.string().regex(/^mad_[0-9a-f]{32}$/);
  tool('cloister_directory_member_requests', '查看本人邀请关联的成员网页与 MCP 准入申请。', {
    state: z.enum(['pending', 'approved', 'rejected', 'revoked', 'all']).default('pending'),
    limit: pageSize, before: approvalId.optional()
  }, async ({ state, limit, before }) => {
    const query = new URLSearchParams({ state, limit: String(limit), ...(before ? { before } : {}) });
    return call('GET', '/member-requests?' + query);
  });

  tool('cloister_directory_member_decide', '批准、拒绝或撤销本人邀请关联的成员网页与 MCP 准入。', {
    approval_id: approvalId, action: z.enum(['approve', 'reject', 'revoke'])
  }, async ({ approval_id, action }) => call('POST', '/member-requests/' + approval_id + '/' + action));

  tool('cloister_directory_members', '由目录管理员列出已获设备批准或成员准入批准的组织成员 ID 和显示名称。', {
    limit: pageSize, after: z.string().min(1).max(128).optional()
  }, async ({ limit, after }) => {
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const result = await call('GET', '/members?' + query);
    return {
      members: result.members.map(({ org_user_id, display_name }) => ({ org_user_id, display_name })),
      next_after: result.next_after
    };
  });
}
