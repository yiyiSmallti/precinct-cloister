export const boardSessionPattern = /^wbs_[A-Za-z0-9_-]{43}$/;

export class BoardStatus extends Error {
  constructor(status) {
    super('Cloister board authorization unavailable');
    this.status = status;
  }
}

export function boardAuthorization(projectUrl, fetchImpl) {
  const base = new URL(projectUrl);
  const loopback = ['127.0.0.1','[::1]','localhost'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      !(base.protocol === 'https:' || (loopback && base.protocol === 'http:'))) {
    throw Error('Invalid trusted Cloister Project origin');
  }
  async function request(path, options) {
    try {
      return await fetchImpl(base.origin+path, {
        ...options,redirect:'error',signal:AbortSignal.timeout(10000)
      });
    } catch { throw new BoardStatus(503); }
  }
  async function attestEnrollment(attempt, member, proof) {
    const response=await request('/internal/v1/browser-enrollment/attest', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attempt,member,proof})
    });
    if (response.status===204) return;
    await response.body?.cancel();
    if (response.status===410) throw new BoardStatus(410);
    if ([401,403].includes(response.status)) throw new BoardStatus(403);
    throw new BoardStatus(503);
  }
  async function get(path, session) {
    const response=await request(path,{headers:{Cookie:'cloister_board='+session,Accept:'application/json'}});
    if (!response.ok) {
      await response.body?.cancel();
      throw new BoardStatus([401,403].includes(response.status) ? response.status : 503);
    }
    try { return await response.json(); } catch { throw new BoardStatus(503); }
  }
  async function checkBoard(session) {
    if (typeof session !== 'string' || !boardSessionPattern.test(session)) throw new BoardStatus(401);
    // web/me verifies the live session, current membership and an approved device.
    const me = await get('/v1/project/web/me',session);
    const until = typeof me?.session_expires_at === 'string' ? Math.floor(Date.parse(me.session_expires_at)/1000) : NaN;
    if (!Number.isSafeInteger(until)) throw new BoardStatus(503);
    if (typeof me.user_id !== 'string' || !me.user_id.trim() || until <= Date.now()/1000) throw new BoardStatus(401);
    // /v1/projects applies the current edition policy. An empty list is valid for a new member.
    const list = await get('/v1/projects',session);
    if (!Array.isArray(list?.projects)) throw new BoardStatus(503);
    return {member:me.user_id,display:typeof me.display_name==='string'?me.display_name:'',until,
      enrollmentAttempt:me.enrollment_attempt ?? null};
  }
  return {checkBoard,attestEnrollment};
}
