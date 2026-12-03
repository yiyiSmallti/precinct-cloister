const endpoint = '/v1/project/web/enroll'
const finish = '/cloister-mcp/oauth/finish'
const $ = id => document.getElementById(id)
let record, client, timer, busy = false, leaving = false

async function json(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...options })
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}))
    throw Object.assign(new Error(), {status:response.status,
      otherDevice:response.status === 409 && problem.message === 'device_pending_elsewhere'})
  }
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
function showError(err) {
  clearTimeout(timer)
  if (err.otherDevice) {
    $('title').textContent = '已有同名设备正在等待审批'
    $('message').textContent = '请返回原申请页面查看进度。如果原页面已关闭，等管理员批准后从原 Agent 重新登录。'
    $('notice').textContent = ''
    $('enroll').hidden = true
    $('refresh').hidden = true
    return
  }
  const restart = [401,403,404,410].includes(err.status) || err.changed
  $('notice').textContent = restart ? '本次登录已结束或已切换账号。请回到发起登录的 Agent 或看板重新连接。' :
    err.status === 400 ? '请检查设备名称和操作系统。' :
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
  if (!leaving && record?.state === 'pending') timer = setTimeout(refresh, 4500)
}
async function refresh() {
  if (busy || leaving) return
  busy = true
  clearTimeout(timer)
  try {
    const current = await json(endpoint + '/status')
    // The fragment identifies this tab even if another Agent replaced the cookie
    // between navigation and the first status request. It grants no access.
    if (location.hash && location.hash.slice(1) !== current.pageId) throw Object.assign(new Error(), {changed:true})
    if (record && (record.csrf !== current.csrf || record.member !== current.member || record.mcpAttempt !== current.mcpAttempt))
      throw Object.assign(new Error(), { changed: true })
    record = current
    $('notice').textContent = ''
    $('details').hidden = false
    $('member').textContent = record.member
    $('device').textContent = record.deviceId || ''
    setVisible('.receipt', Boolean(record.deviceId))
    if (record.mcpAttempt && !client) {
      try {
        client = await json(finish, { headers: {'X-Cloister-Enrollment':record.mcpAttempt} })
      } catch (e) {
        if ([400,401,403,404,409,410].includes(e.status)) e.changed = true
        throw e
      }
      $('client').textContent = client.clientName + (client.clientId ? ' (' + client.clientId + ')' : '')
      $('redirect').textContent = client.redirectUri
      setVisible('.agent', true)
    }
    const fresh = record.state === 'new'
    const pending = record.state === 'pending'
    const needsConsent = Boolean(client && client.preapprovedMember !== record.member)
    $('enroll').hidden = !(fresh || (pending && needsConsent))
    setVisible('label, #name, #platform', fresh)
    $('name').required = fresh
    $('platform').required = fresh
    $('scope').hidden = !client
    $('submit').textContent = fresh ? (client ? '提交审批，批准后授权此客户端' : '提交设备审批') : '批准后授权此客户端'
    $('refresh').hidden = !pending
    if (fresh) {
      $('title').textContent = '登记这台设备'
      $('message').textContent = '请给设备起一个管理员能辨认的名称。'
    } else if (pending) {
      $('title').textContent = '等待管理员批准'
      $('message').textContent = '已提交「' + (record.deviceName || '当前设备') + '」。保持此页打开，审批通过后将继续本次登录。'
    } else if (record.state === 'approved') {
      $('title').textContent = '设备已获批准'
      $('message').textContent = '正在继续本次登录…'
      const {next} = await post('complete')
      if (new URL(next, location.origin).origin !== location.origin) throw new Error()
      leaving = true
      location.replace(next)
    } else {
      $('title').textContent = record.state === 'rejected' ? '设备申请已被拒绝' : '设备申请已撤销'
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
  if (!record || busy || leaving) return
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
    if (record.state === 'new') await post('submit', {name:$('name').value.trim(),platform:$('platform').value})
  } catch (err) {
    showError(err)
    if (!err.changed && (!err.status || err.status >= 500)) schedule()
    return
  } finally { busy = false; $('submit').disabled = false }
  await refresh()
})
$('refresh').addEventListener('click', refresh)
const os = navigator.userAgentData?.platform || navigator.platform || ''
$('platform').value = /win/i.test(os) ? 'windows' : /mac/i.test(os) ? 'macos' : /linux/i.test(os) ? 'linux' : ''
refresh()
