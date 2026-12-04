const endpoint = '/v1/project/web/enroll'
const finish = '/cloister-mcp/oauth/finish'
const $ = id => document.getElementById(id)
let record, client, timer, busy = false, leaving = false

async function json(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...options })
  if (!response.ok) throw Object.assign(new Error(), {status:response.status})
  return response.json()
}
function setVisible(selector, visible) {
  document.querySelectorAll(selector).forEach(el => { el.hidden = !visible })
}
function post(action, body = {}) {
  return json(endpoint + '/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cloister-CSRF': record.csrf },
    body: JSON.stringify(body)
  })
}
async function agentConsent(attempt) {
  try {
    return await json(finish, { headers: {'X-Cloister-Enrollment':attempt} })
  } catch (err) {
    if ([400,401,403,404,409,410].includes(err.status)) err.changed = true
    throw err
  }
}
function go(next) {
  if (new URL(next, location.origin).origin !== location.origin) throw new Error()
  leaving = true
  location.replace(next)
}
function showError(err) {
  clearTimeout(timer)
  const restart = [401,403,404,410].includes(err.status) || err.changed
  $('notice').textContent = restart ? '本次登录已结束或已切换账号。请回到发起登录的 Agent 或看板重新连接。' :
    err.status === 400 ? '申请无效，请从原登录入口重新连接。' :
    err.status === 409 ? '申请状态已经变化，请刷新查看。' : '暂时无法连接连廊，请刷新状态后重试。'
  $('refresh').hidden = restart
  if (restart) {
    $('title').textContent = '本次登录已结束'
    $('message').textContent = '请回到发起登录的 Agent 或看板重新连接。'
    $('notice').textContent = ''
    $('enroll').hidden = true
    $('details').hidden = true
  }
}
function schedule() {
  clearTimeout(timer)
  if (!leaving && (record?.reauth || ['new', 'pending'].includes(record?.state))) timer = setTimeout(refresh, 4500)
}
async function refresh() {
  if (busy || leaving) return
  busy = true
  clearTimeout(timer)
  try {
    const current = await json(endpoint + '/status', { headers: {'X-Cloister-Enrollment-Reauth':'1'} })
    // The fragment identifies this tab even if another Agent replaced the cookie
    // between navigation and the first status request. It grants no access.
    if (location.hash && location.hash.slice(1) !== current.pageId) throw Object.assign(new Error(), {changed:true})
    if (record && (record.csrf !== current.csrf || record.member !== current.member || record.mcpAttempt !== current.mcpAttempt))
      throw Object.assign(new Error(), { changed: true })
    record = current
    $('notice').textContent = ''
    $('details').hidden = false
    $('member').textContent = record.member
    $('approval').textContent = record.approvalId || ''
    setVisible('.receipt', Boolean(record.approvalId))
    if (record.mcpAttempt && !client) {
      client = await agentConsent(record.mcpAttempt)
      $('client').textContent = client.clientName + (client.clientId ? ' (' + client.clientId + ')' : '')
      $('redirect').textContent = client.redirectUri
      setVisible('.agent', true)
    }
    const fresh = record.state === 'new'
    const pending = record.state === 'pending'
    const needsConsent = Boolean(client && client.preapprovedMember !== record.member)
    $('enroll').hidden = Boolean(record.reauth) || !(fresh || (pending && needsConsent))
    $('scope').hidden = !client
    $('submit').textContent = fresh ? (client ? '申请成员访问，批准后授权此客户端' : '申请成员访问') : '批准后授权此客户端'
    $('refresh').hidden = !(record.reauth || pending)
    $('refresh').textContent = record.reauth ? '使用 Gitea 重新登录' : '刷新状态'
    if (record.reauth) {
      $('title').textContent = '请重新登录 Gitea'
      $('message').textContent = '成员审批已关闭。请用同一 Gitea 账号重新登录' +
        (record.mcpAttempt ? '，然后继续当前 Agent 的授权。' : '，然后返回看板。')
    } else if (fresh) {
      $('title').textContent = '申请加入连廊'
      $('message').textContent = '首次使用需要管理员批准你的组织账号。批准后，换电脑或 Agent 可直接登录。'
    } else if (pending) {
      $('title').textContent = '等待管理员批准'
      $('message').textContent = '账号 ' + record.member + ' 的成员申请正在等待审批。保持此页打开，批准后会继续本次登录。'
    } else if (record.state === 'approved') {
      $('title').textContent = '成员访问已获批准'
      $('message').textContent = '正在继续本次登录…'
      const {next} = await post('complete')
      go(next)
    } else {
      $('title').textContent = record.state === 'rejected' ? '成员申请已被拒绝' : '成员访问已撤销'
      $('message').textContent = '请联系组织管理员核对这次申请。'
      if (record.mcpAttempt) {
        leaving = true
        location.replace('/cloister-mcp/oauth/denied?enrollment=' + encodeURIComponent(record.mcpAttempt))
      }
    }
    schedule()
  } catch (err) {
    showError(err)
    if (!err.changed && (!err.status || err.status >= 500)) schedule()
  } finally { busy = false }
}

$('enroll').addEventListener('submit', async event => {
  event.preventDefault()
  if (!record || record.reauth || busy || leaving) return
  busy = true
  $('submit').disabled = true
  clearTimeout(timer)
  try {
    if (client && client.preapprovedMember !== record.member) {
      const response = await fetch(finish, {method:'POST', credentials:'same-origin', redirect:'error',
        body:new URLSearchParams({enrollment_attempt:record.mcpAttempt, csrf:client.csrf, applicant_proof:record.csrf, member:record.member, decision:'approve_enrollment'})})
      if (!response.ok) throw Object.assign(new Error(), { status:response.status, changed:[400,403,410].includes(response.status) })
      client.preapprovedMember = record.member
    }
    if (record.state === 'new') await post('submit')
  } catch (err) {
    showError(err)
    if (!err.changed && (!err.status || err.status >= 500)) schedule()
    return
  } finally { busy = false; $('submit').disabled = false }
  await refresh()
})
$('refresh').addEventListener('click', async () => {
  if (!record?.reauth) return refresh()
  if (busy || leaving) return
  busy = true
  clearTimeout(timer)
  try {
    if (record.mcpAttempt) await agentConsent(record.mcpAttempt)
    go(record.reauth)
  } catch (err) {
    showError(err)
    if (!err.changed && (!err.status || err.status >= 500)) schedule()
  } finally { busy = false }
})
refresh()
