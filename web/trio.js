'use strict'

const API_BASE = '/api'
const VIEW_IDS = ['buddy', 'buddy-intl', 'doubao', 'zcode', 'zcode-intl']
const VIEW = {
  buddy: {
    name: 'WorkBuddy 国内版',
    short: 'WorkBuddy',
    group: '腾讯 WorkBuddy',
    subtitle: '每日签到 · 国内版',
    accent: 'blue',
    icon: 'buddy.png',
    action: '签到',
    login: true,
    loginHint: '会打开腾讯 WorkBuddy 的官方浏览器授权页。在页面里用你的账号登录，授权完成后会自动保存凭据。',
  },
  'buddy-intl': {
    name: 'WorkBuddy 国际版',
    short: 'WorkBuddy 国际',
    group: '腾讯 WorkBuddy',
    subtitle: '每日签到 · 国际版',
    accent: 'cyan',
    icon: 'buddy.png',
    action: '签到',
    login: true,
    loginHint: '会打开 WorkBuddy 国际版的官方浏览器授权页。国内版与国际版是独立账号，需要分别登录。',
  },
  doubao: {
    name: '豆包',
    short: '豆包',
    group: '字节豆包',
    subtitle: '天天领额度 · 个人账号',
    accent: 'sky',
    icon: 'doubao.png',
    action: '签到',
    login: false,
    loginHint: '',
  },
  zcode: {
    name: 'ZCode 国内版',
    short: 'ZCode',
    group: '智谱 ZCode',
    subtitle: '限时套餐领取 · 国内版',
    accent: 'violet',
    icon: 'zcode.svg',
    action: '领取套餐',
    login: true,
    loginHint: '会打开 ZCode 的 CLI 网页授权流程。在浏览器里完成授权后，会自动保存 JWT 和一套独立的 device_mid。',
  },
  'zcode-intl': {
    name: 'ZCode 国际版',
    short: 'ZCode 国际',
    group: '智谱 ZCode',
    subtitle: '限时套餐领取 · 国际版',
    accent: 'violet',
    icon: 'zcode.svg',
    action: '领取套餐',
    login: true,
    loginHint: '会打开 ZCode 国际版的 CLI 网页授权流程。国际版与国内版的 JWT 不通用，需要单独登录。',
  },
}

const OUTCOMES = {
  claimed: { label: '新领取', tone: 'ok' },
  already_claimed: { label: '今日已签', tone: 'ok' },
  'dry-run': { label: '演练', tone: 'muted' },
  no_task: { label: '暂无活动', tone: 'muted' },
  not_yet: { label: '等待窗口', tone: 'warn' },
  needs_login: { label: '需要登录', tone: 'bad' },
  to_claim: { label: '需手动处理', tone: 'warn' },
  failed: { label: '失败', tone: 'bad' },
}

let statusData = null
let lastRefresh = null
let busy = false
let toastTimer = null
let accountProvider = ''
let accountRenderSeq = 0
let loginState = null

const $ = (selector, root = document) => root.querySelector(selector)
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]))

const getView = (id) => VIEW[id] || {
  name: id, short: id, group: 'Checkin Trio', subtitle: '', accent: 'blue',
  icon: 'buddy.png', action: '签到', login: false, loginHint: '',
}

async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = {}
  if (method !== 'GET') {
    headers['content-type'] = 'application/json'
    headers['x-dsh-checkin-all'] = '1'
  }
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    signal,
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(text ? `接口返回的不是 JSON：${text.slice(0, 120)}` : `接口没有返回内容（HTTP ${res.status}）`)
  }
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`)
  return data
}

function isConfigured(provider) {
  const acc = provider && provider.account ? provider.account : {}
  return Boolean(acc.loggedIn || String(acc.code || '').endsWith('_AUTH'))
}

function outcomeInfo(outcome) {
  return OUTCOMES[outcome] || { label: outcome || '—', tone: 'muted' }
}

function fmtTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function toast(message, kind = 'info', duration = 4200) {
  const el = $('#toast')
  el.textContent = message
  el.className = `toast ${kind}`
  el.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = duration > 0 ? setTimeout(() => el.classList.add('hidden'), duration) : null
}

function renderCard(provider) {
  const v = getView(provider.id)
  const acc = provider.account || {}
  const state = provider.state || {}
  const configured = isConfigured(provider)
  const statusLabel = !configured ? '未配置' : acc.loggedIn ? '已登录' : (acc.label || '需处理')
  const statusTone = !configured ? 'status-muted' : acc.loggedIn ? 'status-ok' : 'status-warn'
  const last = state.lastAttempt
  const lastInfo = outcomeInfo(last && last.outcome)
  const lastHtml = last
    ? `<div class="provider-last"><span class="outcome outcome-${lastInfo.tone}">${esc(lastInfo.label)}</span><span class="last-msg">${esc(last.message || '')}</span></div>`
    : `<div class="provider-last"><span class="outcome outcome-muted">暂无记录</span><span class="last-msg">还没有在本机运行过这个入口</span></div>`
  const actions = []
  if (v.login) {
    actions.push(`<button class="btn small ${configured ? 'btn-ghost' : 'btn-primary'}" type="button" data-action="login" data-id="${provider.id}" ${busy ? 'disabled' : ''}>${configured ? '再登一个账号' : '浏览器登录'}</button>`)
  }
  if (configured) {
    actions.push(`<button class="btn small btn-primary" type="button" data-action="checkin" data-id="${provider.id}" ${busy ? 'disabled' : ''}>${esc(v.action)}</button>`)
  }
  actions.push(`<button class="btn small ${!configured && !v.login ? 'btn-primary' : 'btn-ghost'}" type="button" data-action="manage" data-id="${provider.id}" ${busy ? 'disabled' : ''}>${!configured && !v.login ? '配置 Cookie' : '管理账号'}</button>`)
  const detailText = !configured
    ? (v.login
      ? '还没有连接账号。点击「浏览器登录」，在官方授权页完成登录。'
      : '还没有连接账号。点击「配置 Cookie」添加豆包账号，也可以从本机读取。')
    : (acc.detail || '正在读取账号状态…')
  const detail = `<p class="provider-detail">${esc(detailText)}</p>`
  return `
    <article class="provider-card accent-${v.accent}" data-provider="${provider.id}">
      <div class="provider-head">
        <div class="provider-id">
          <div class="provider-icon"><img src="/api/icons/${v.icon}" alt="" loading="lazy"></div>
          <div class="provider-title">
            <h3>${esc(v.name)}</h3>
            <p>${esc(v.subtitle)}</p>
          </div>
        </div>
        <span class="status-pill ${statusTone}">${esc(statusLabel)}</span>
      </div>
      ${detail}
      ${lastHtml}
      <div class="provider-actions">${actions.join('')}</div>
      <div class="provider-foot"><span>${esc(v.group)}</span><span>${configured ? '凭据已在本机' : '等待配置'}</span></div>
    </article>`
}

function renderRecent() {
  const entries = []
  for (const provider of (statusData && statusData.providers) || []) {
    const last = provider.state && provider.state.lastAttempt
    if (last) entries.push({ name: getView(provider.id).short, last })
  }
  entries.sort((a, b) => (Date.parse(b.last.at) || 0) - (Date.parse(a.last.at) || 0))
  const box = $('#recent')
  if (!entries.length) {
    box.innerHTML = '<p class="empty">还没有签到或领取记录。连接账号并运行一次后，这里会出现最近的结果。</p>'
    return
  }
  box.innerHTML = entries.slice(0, 8).map(({ name, last }) => {
    const info = outcomeInfo(last.outcome)
    return `<div class="recent-row">
      <span class="recent-name">${esc(name)}</span>
      <span class="outcome outcome-${info.tone}">${esc(info.label)}</span>
      <span class="last-msg">${esc(last.message || '')}</span>
      <span class="recent-time">${esc(fmtTime(last.at))}</span>
    </div>`
  }).join('')
}

function render() {
  if (!statusData) return
  const providers = statusData.providers || []
  const byId = new Map(providers.map((p) => [p.id, p]))
  $('#providers').innerHTML = VIEW_IDS.map((id) => renderCard(byId.get(id) || {
    id,
    account: { loggedIn: false, label: '未提供' },
    state: {},
  })).join('')

  const configured = VIEW_IDS.filter((id) => isConfigured(byId.get(id)))
  const done = providers.filter((p) => p.state && p.state.claimedToday).length
  const version = statusData.version
  if (version) {
    const badge = $('#version-badge')
    badge.textContent = `v${version}`
    badge.classList.remove('hidden')
  }

  $('#stat-configured').textContent = `${configured.length} / ${VIEW_IDS.length}`
  $('#stat-done').textContent = String(done)
  $('#stat-refreshed').textContent = lastRefresh
    ? lastRefresh.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : '—'

  if (configured.length === 0) {
    $('#greeting').textContent = '先连接一个账号，开始每日签到'
    $('#hero-note').textContent = '点击下方卡片的「浏览器登录」或「配置 Cookie」。所有操作都在本机完成。'
    $('#action-note').textContent = '还没有已配置账号，先在下方连接一个平台。'
  } else {
    $('#greeting').textContent = done > 0 ? `今天已签 ${done} 项，继续保持` : '今天还没有签到记录，准备好就行动'
    $('#hero-note').textContent = '「全部签到」只处理已配置的账号；「全部干跑」不会发送签到或领取请求。'
    $('#action-note').textContent = `将处理已配置的 ${configured.length} 个入口：${configured.map((id) => getView(id).short).join('、')}`
  }

  const runAllBtn = $('#run-all')
  const runDryBtn = $('#run-dry')
  runAllBtn.disabled = busy || configured.length === 0
  runDryBtn.disabled = busy || configured.length === 0
  $('#refresh').disabled = busy
  renderRecent()
}

async function refreshStatus({ silent = false } = {}) {
  const btn = $('#refresh')
  if (btn) btn.disabled = true
  try {
    statusData = await api('/status')
    lastRefresh = new Date()
    render()
  } catch (error) {
    if (!statusData) {
      $('#providers').innerHTML = '<div class="loading-card">读取状态失败，请点击右上角「刷新状态」重试。</div>'
      $('#greeting').textContent = '暂时读取不到状态'
      $('#recent').innerHTML = '<p class="empty">读取失败。</p>'
    }
    if (!silent) toast(`读取状态失败：${error.message}`, 'error', 6500)
  } finally {
    if (btn) btn.disabled = false
  }
}

function summarizeResult(response) {
  const result = response.result || (Array.isArray(response.results) ? response.results[0] : null)
  const outcome = result && result.outcome ? result.outcome : response.outcome
  return {
    ok: Boolean(response.ok),
    outcome: outcome || '',
    message: (result && result.message) || response.message || outcomeInfo(outcome).label,
  }
}

async function runSingle(id) {
  if (busy) return
  const v = getView(id)
  busy = true
  render()
  try {
    toast(`${v.short}：正在${v.action}…`, 'info', 0)
    const response = await api('/checkin', { method: 'POST', body: { id } })
    if (response.status) statusData = response.status
    lastRefresh = new Date()
    const summary = summarizeResult(response)
    render()
    toast(`${v.short}：${summary.message}`, summary.ok ? 'success' : 'error', 6000)
  } catch (error) {
    toast(`${v.short}：${error.message}`, 'error', 6000)
  } finally {
    busy = false
    render()
  }
}

async function runAll(dryRun) {
  if (busy) return
  const byId = new Map(((statusData && statusData.providers) || []).map((p) => [p.id, p]))
  const targets = VIEW_IDS.filter((id) => isConfigured(byId.get(id)))
  if (!targets.length) {
    toast('还没有已配置的账号，请先登录或配置凭据。', 'info')
    return
  }
  busy = true
  render()
  const summaries = []
  let allOk = true
  for (let i = 0; i < targets.length; i += 1) {
    const id = targets[i]
    const v = getView(id)
    toast(`${dryRun ? '干跑' : '签到'}中 ${i + 1}/${targets.length}：${v.name}`, 'info', 0)
    try {
      const response = await api('/checkin', { method: 'POST', body: { id, dryRun } })
      if (response.status) statusData = response.status
      lastRefresh = new Date()
      const summary = summarizeResult(response)
      summaries.push(`${v.short}：${summary.message}`)
      if (!response.ok) allOk = false
      render()
    } catch (error) {
      summaries.push(`${v.short}：${error.message}`)
      allOk = false
    }
  }
  busy = false
  render()
  const text = summaries.join('；')
  toast(text.length > 900 ? `${text.slice(0, 900)}…` : text, allOk ? 'success' : 'error', 8000)
}

// ── 账号管理对话框 ───────────────────────────────────────────

const accountDialog = $('#account-dialog')
const accountBody = $('#account-body')

function regionFor(id) {
  if (id === 'doubao') return ''
  return id.endsWith('-intl') ? 'intl' : 'cn'
}

function accountHint(id) {
  if (id === 'doubao') return '豆包个人账号；Cookie 至少包含 sessionid 或 sessionid_ss。凭据只保存在本机。'
  if (id === 'buddy' || id === 'buddy-intl') return '推荐浏览器登录，也可以手动粘贴 access_token。保存的 token 不会在页面中回显。'
  return '推荐浏览器 OAuth，也可以手动粘贴 ZCode 套餐 JWT。后两项（device_mid、captcha）可以省略。'
}

async function fetchAccountList(id) {
  if (id === 'doubao') {
    const response = await api('/doubao')
    if (!response.ok) throw new Error(response.message || '读取豆包账号失败')
    return response.doubaos || []
  }
  if (id === 'buddy' || id === 'buddy-intl') {
    const response = await api(`/buddy?region=${regionFor(id)}`)
    if (!response.ok) throw new Error(response.message || '读取 WorkBuddy 账号失败')
    return response.accounts || []
  }
  if (id === 'zcode' || id === 'zcode-intl') {
    const response = await api(`/zcode?region=${regionFor(id)}`)
    if (!response.ok) throw new Error(response.message || '读取 ZCode 账号失败')
    return response.accounts || []
  }
  return []
}

function accountRows(id, accounts) {
  if (!accounts.length) {
    return `<p class="account-empty">${id === 'doubao'
      ? '还没有账号。用下面的 Cookie 表单添加一个，也可以从本机豆包读取。'
      : '还没有账号。用下面的浏览器登录或手动粘贴凭据添加一个。'}</p>`
  }
  return `<ul class="account-list">${accounts.map((a) => {
    let name = ''
    let meta = ''
    let deleteAttrs = ''
    if (id === 'doubao') {
      name = a.name || `豆包账号 #${a.id}`
      meta = `Cookie ${a.cookieLength || 0} 字符${a.from ? ` · 来源 ${a.from}` : ''}${a.savedAt ? ` · 保存于 ${fmtTime(a.savedAt)}` : ''}`
      deleteAttrs = `data-account-id="${esc(a.id)}"`
    } else if (id === 'buddy' || id === 'buddy-intl') {
      name = a.name || 'WorkBuddy 账号'
      meta = `access_token 尾号 ${a.tokenTail || '—'}`
      deleteAttrs = `data-index="${esc(a.index)}" data-region="${regionFor(id)}"`
    } else {
      name = a.name || 'ZCode 账号'
      meta = `用户尾号 ${a.userId || '—'}${a.deviceMidTail ? ` · 设备尾号 ${a.deviceMidTail}` : ''}${a.hasCaptcha ? ' · 已保存验证码参数' : ''}`
      deleteAttrs = `data-account-id="${esc(a.id)}" data-region="${regionFor(id)}"`
    }
    return `<li class="account-row">
      <div>
        <p class="account-name">${esc(name)}</p>
        <p class="account-meta">${esc(meta)}</p>
      </div>
      <button class="btn small btn-ghost" type="button" data-acct-action="delete" ${deleteAttrs}>删除</button>
    </li>`
  }).join('')}</ul>`
}

function manualFormHtml(id) {
  if (id === 'doubao') {
    return `<div class="dialog-section">
      <h3>添加豆包账号</h3>
      <p class="muted">在浏览器登录 doubao.com 后，从 Network 请求头复制完整 Cookie。至少包含 sessionid 或 sessionid_ss。</p>
      <div class="field">
        <label for="acct-secret">Cookie</label>
        <textarea id="acct-secret" placeholder="sessionid=…; sessionid_ss=…" spellcheck="false" autocomplete="off"></textarea>
      </div>
      <div class="field">
        <label for="acct-name">备注名（可选）</label>
        <input id="acct-name" maxlength="24" placeholder="例如：主号" autocomplete="off">
      </div>
      <div class="form-actions">
        <button class="btn btn-primary" type="button" data-acct-action="add">保存 Cookie</button>
        <button class="btn btn-ghost" type="button" data-acct-action="scan">从本机豆包读取</button>
        <span id="acct-msg" class="form-msg" role="status"></span>
      </div>
    </div>`
  }
  const isBuddy = id === 'buddy' || id === 'buddy-intl'
  return `<div class="dialog-section">
    <h3>手动添加</h3>
    <p class="muted">${isBuddy
      ? '推荐先用上面的浏览器登录。手动粘贴的 access_token 只保存在本机，不会在页面上回显。'
      : '后两项可以省略；没有验证码参数就留空。验证码参数只在服务端要求时使用。'}</p>
    <details class="manual">
      <summary>${isBuddy ? '手动粘贴 access_token' : '手动粘贴 ZCode JWT'}</summary>
      <div class="manual-body">
        <div class="field">
          <label for="acct-secret">${isBuddy ? 'access_token' : 'ZCode JWT（可写 jwt|device_mid|captcha）'}</label>
          <textarea id="acct-secret" placeholder="${isBuddy ? '粘贴 Bearer 后面的 access_token' : '粘贴 JWT；可选在竖线后追加 device_mid 和验证码参数'}" spellcheck="false" autocomplete="off"></textarea>
        </div>
        <div class="field">
          <label for="acct-name">备注名（可选）</label>
          <input id="acct-name" maxlength="24" placeholder="例如：主号" autocomplete="off">
        </div>
        <div class="form-actions">
          <button class="btn btn-soft" type="button" data-acct-action="add">保存</button>
          <span id="acct-msg" class="form-msg" role="status"></span>
        </div>
      </div>
    </details>
  </div>`
}

function accountDialogHtml(id, accounts) {
  const v = getView(id)
  const addLogin = v.login
    ? `<div class="dialog-section">
        <h3>添加账号</h3>
        <p class="muted">点「浏览器登录」会打开官方授权页，不会索取密码。</p>
        <div class="form-actions">
          <button class="btn btn-primary" type="button" data-acct-action="login">浏览器登录</button>
        </div>
      </div>`
    : ''
  return `<div class="dialog-head">
      <div class="provider-icon accent-${v.accent}"><img src="/api/icons/${v.icon}" alt=""></div>
      <div>
        <h2>${esc(v.name)} · 账号管理</h2>
        <p>${esc(accountHint(id))}</p>
      </div>
    </div>
    ${accountRows(id, accounts)}
    ${addLogin}
    ${manualFormHtml(id)}`
}

async function renderAccountDialog() {
  const id = accountProvider
  if (!id) return
  const seq = ++accountRenderSeq
  const v = getView(id)
  accountBody.innerHTML = `<div class="dialog-head">
      <div class="provider-icon accent-${v.accent}"><img src="/api/icons/${v.icon}" alt=""></div>
      <div><h2>${esc(v.name)} · 账号管理</h2><p>正在读取本机账号…</p></div>
    </div>
    <p class="account-empty">正在读取账号列表…</p>`
  try {
    const accounts = await fetchAccountList(id)
    if (seq !== accountRenderSeq || id !== accountProvider) return
    accountBody.innerHTML = accountDialogHtml(id, accounts)
  } catch (error) {
    if (seq !== accountRenderSeq || id !== accountProvider) return
    accountBody.innerHTML = `<div class="dialog-head">
        <div class="provider-icon accent-${v.accent}"><img src="/api/icons/${v.icon}" alt=""></div>
        <div><h2>${esc(v.name)} · 账号管理</h2></div>
      </div>
      <p class="account-empty">读取账号失败：${esc(error.message)}</p>
      <div class="form-actions"><button class="btn btn-ghost" type="button" data-acct-action="reload">重试</button></div>`
  }
}

function openAccountDialog(id) {
  accountProvider = id
  if (!accountDialog.open) accountDialog.showModal()
  void renderAccountDialog()
}

function closeAccountDialog() {
  accountProvider = ''
  accountRenderSeq += 1
  if (accountDialog.open) accountDialog.close()
}

function setAccountMessage(text, ok = false) {
  const el = $('#acct-msg')
  if (!el) return
  el.textContent = text
  el.classList.toggle('ok', ok)
}

async function withButton(button, work) {
  const old = button.textContent
  button.disabled = true
  button.textContent = '处理中…'
  try {
    return await work()
  } finally {
    if (button.isConnected) {
      button.disabled = false
      button.textContent = old
    }
  }
}

async function submitAccountForm(id, button) {
  const secret = String(($('#acct-secret') || {}).value || '').trim()
  const name = String(($('#acct-name') || {}).value || '').trim()
  if (!secret) {
    setAccountMessage('请先粘贴凭据。')
    return
  }
  await withButton(button, async () => {
    try {
      setAccountMessage('')
      let response
      if (id === 'doubao') {
        response = await api('/doubao', { method: 'POST', body: { cookie: secret, name } })
      } else if (id === 'buddy' || id === 'buddy-intl') {
        response = await api('/buddy', { method: 'POST', body: { token: secret, name, region: regionFor(id) } })
      } else {
        const pieces = secret.split('|').map((part) => part.trim())
        response = await api('/zcode', {
          method: 'POST',
          body: {
            jwt: pieces[0] || '',
            device_mid: pieces[1] || '',
            captcha: pieces[2] || '',
            name,
            region: regionFor(id),
          },
        })
      }
      if (!response.ok) throw new Error(response.message || '保存失败')
      toast(`${getView(id).name} 凭据已保存`, 'success')
      await Promise.all([renderAccountDialog(), refreshStatus({ silent: true })])
    } catch (error) {
      setAccountMessage(error.message)
    }
  })
}

async function scanDoubao(button) {
  const name = String(($('#acct-name') || {}).value || '').trim()
  await withButton(button, async () => {
    try {
      setAccountMessage('')
      const response = await api('/doubao', { method: 'POST', body: { fromLocal: true, name } })
      if (!response.ok) throw new Error(response.message || '没有从本机读到豆包登录态')
      toast('已从本机读取豆包 Cookie', 'success')
      await Promise.all([renderAccountDialog(), refreshStatus({ silent: true })])
    } catch (error) {
      setAccountMessage(error.message)
    }
  })
}

async function deleteAccount(id, button) {
  if (!window.confirm('确定删除这个账号吗？删除后需要重新登录。')) return
  await withButton(button, async () => {
    try {
      let response
      if (id === 'doubao') {
        response = await api(`/doubao?id=${encodeURIComponent(button.dataset.accountId || '')}`, { method: 'DELETE', body: {} })
      } else if (id === 'buddy' || id === 'buddy-intl') {
        response = await api(`/buddy?index=${encodeURIComponent(button.dataset.index || '')}&region=${regionFor(id)}`, { method: 'DELETE', body: {} })
      } else {
        response = await api(`/zcode?id=${encodeURIComponent(button.dataset.accountId || '')}&region=${regionFor(id)}`, { method: 'DELETE', body: {} })
      }
      if (!response.ok) throw new Error(response.message || '删除失败')
      toast('账号已删除', 'success')
      await Promise.all([renderAccountDialog(), refreshStatus({ silent: true })])
    } catch (error) {
      toast(error.message, 'error')
    }
  })
}

accountBody.addEventListener('click', (event) => {
  const button = event.target.closest('[data-acct-action]')
  if (!button || !accountProvider) return
  const action = button.dataset.acctAction
  if (action === 'login') {
    const id = accountProvider
    closeAccountDialog()
    openLogin(id)
  } else if (action === 'delete') {
    void deleteAccount(accountProvider, button)
  } else if (action === 'add') {
    void submitAccountForm(accountProvider, button)
  } else if (action === 'scan') {
    void scanDoubao(button)
  } else if (action === 'reload') {
    void renderAccountDialog()
  }
})

$('#account-close').addEventListener('click', closeAccountDialog)
accountDialog.addEventListener('click', (event) => {
  if (event.target === accountDialog) closeAccountDialog()
})
accountDialog.addEventListener('cancel', (event) => {
  event.preventDefault()
  closeAccountDialog()
})

// ── 浏览器登录对话框 ───────────────────────────────────────

const loginDialog = $('#login-dialog')

function closeLoginDialog() {
  const state = loginState
  loginState = null
  if (state) {
    state.controller.abort()
    api(`/login/cancel?id=${encodeURIComponent(state.id)}`, { method: 'POST', body: {} }).catch(() => {})
  }
  if (loginDialog.open) loginDialog.close()
}

function openLogin(id) {
  if (loginState) closeLoginDialog()
  const v = getView(id)
  const controller = new AbortController()
  loginState = { id, controller }
  $('#login-title').textContent = `${v.name} · 浏览器登录`
  $('#login-detail').textContent = v.loginHint || '正在生成授权链接…'
  $('#login-status').textContent = '正在生成授权链接…'
  $('#login-status-row').classList.remove('error')
  $('#login-icon').innerHTML = `<img src="/api/icons/${v.icon}" alt="">`
  const link = $('#login-link')
  link.classList.add('hidden')
  link.removeAttribute('href')
  if (!loginDialog.open) loginDialog.showModal()
  void (async () => {
    try {
      const info = await api(`/login/start?id=${encodeURIComponent(id)}`, { method: 'POST', body: {} })
      if (loginState?.controller !== controller) return
      if (!info.ok) throw new Error(info.message || '发起登录失败')
      const authUrl = info.verificationUriComplete || info.verificationUri || ''
      if (authUrl) {
        link.href = authUrl
        link.classList.remove('hidden')
      }
      $('#login-detail').textContent = info.opened
        ? '已在这台电脑上打开授权页面。如果没看到，点击「打开授权页面」手动打开。'
        : '请点击「打开授权页面」，在浏览器里完成授权。'
      $('#login-status').textContent = '等待你在浏览器里完成授权…'
      const result = await api(`/login/wait?id=${encodeURIComponent(id)}`, {
        method: 'POST', body: {}, signal: controller.signal,
      })
      if (loginState?.controller !== controller) return
      if (!result.ok) throw new Error(result.message || '登录未完成')
      $('#login-status').textContent = '登录成功，账号已保存。'
      toast(`${v.name} 登录成功`, 'success')
      await refreshStatus({ silent: true })
      if (loginState?.controller === controller) {
        setTimeout(() => {
          if (loginState?.controller === controller) closeLoginDialog()
        }, 700)
      }
    } catch (error) {
      if (error.name === 'AbortError' || loginState?.controller !== controller) return
      $('#login-status').textContent = `登录未完成：${error.message}`
      $('#login-status-row').classList.add('error')
    }
  })()
}

$('#login-close').addEventListener('click', closeLoginDialog)
$('#login-cancel').addEventListener('click', closeLoginDialog)
loginDialog.addEventListener('click', (event) => {
  if (event.target === loginDialog) closeLoginDialog()
})
loginDialog.addEventListener('cancel', (event) => {
  event.preventDefault()
  closeLoginDialog()
})

// ── 主页面事件 ─────────────────────────────────────────────

$('#refresh').addEventListener('click', () => { void refreshStatus() })
$('#run-all').addEventListener('click', () => { void runAll(false) })
$('#run-dry').addEventListener('click', () => { void runAll(true) })

$('#providers').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]')
  if (!button) return
  const id = button.dataset.id
  const action = button.dataset.action
  if (action === 'manage') openAccountDialog(id)
  else if (action === 'login') openLogin(id)
  else if (action === 'checkin') void runSingle(id)
})

void refreshStatus()
