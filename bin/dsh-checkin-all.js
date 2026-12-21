#!/usr/bin/env node
// bin/dsh-checkin-all.js — 不开 DSH 也能用：查状态、签到、登录、改时间
//
//   dsh-checkin-all status              所有服务：登录状态 + 本周签到表 + 连续天数
//   dsh-checkin-all checkin [服务]      立刻签到（--dry 只看不领）；不指定服务就全签
//   dsh-checkin-all login [服务]        登录（minimax、epic 设备码 / codearts、buddy、buddy-intl、lobsterai 浏览器授权 / xiaohuanxiong、teleagent 弹窗口自登）
//   dsh-checkin-all time 08:30          改自动签到时间
//   dsh-checkin-all on | off            开 / 关自动签到
//   dsh-checkin-all cron                给系统 crontab 用的静默签到
//
// 服务名：minimax（MiniMax Code）/ lingxi（WPS 灵犀）/ dumate（百度 DuMate）/ astudio（AStudio）/ qoder（Qoder）/ trae（Trae）/ doubao（豆包）/ codearts（华为 CodeArts）/ buddy（腾讯 WorkBuddy）/ buddy-intl（腾讯 WorkBuddy 国际版）/ xiaohuanxiong（商汤小浣熊）/ teleagent（天翼 AI）
//
// 系统 crontab 里可以这样挂（不想依赖 DSH 常驻时）：
//   5 10 * * * /path/to/dsh-checkin-all cron >> ~/.dsh/dsh-checkin-all/cron.log 2>&1

import { Runner } from '../lib/runner.js'
import { loadConfig, loadState, saveConfig, providerConfig } from '../lib/store.js'
import { setManual, getManual, loadSecrets, addAccount, addDoubao, loadDoubaos, listAccounts, editManual } from '../lib/checkin-secrets.js'
import { normalizeCookie } from '../lib/providers/doubao.js'
import { decodeJwtPayload } from '../lib/providers/zcode.js'
import { randomUUID } from 'node:crypto'

const argv = process.argv.slice(2)
const command = (argv[0] || 'status').toLowerCase()
const flags = new Set(argv.slice(1).filter(a => a.startsWith('-')))
const rest = argv.slice(1).filter(a => !a.startsWith('-'))

const log = (message) => console.log(message)
const runner = new Runner({ log })

// 这一组是 fork 的核心用途：WorkBuddy（国内 + 国际）/ 豆包 / ZCode（国内 + 国际）。
// 其余上游服务仍保留，但不需要在 `checkin trio` / `cron trio` 里配置或参与。
const TRIO_IDS = ['buddy', 'doubao', 'zcode', 'zcode-intl']
const TRIO_LABEL = 'WorkBuddy / 豆包 / ZCode'

const STATUS_TAG = { 1: '未到', 2: '可领', 3: '已领', 4: '未开放' }

function printPanel(panel, unit) {
  if (!panel || !panel.days.length) return console.log('  签到表读不出来')
  // 「每日登录积分」型服务（AStudio）：只显示今天一天，不显示「本周 7 天」
  if (panel.style === 'daily') {
    const day = panel.days[0]
    const tag = day.tag || (day.status === 3 ? '已到账' : '可领取')
    console.log(`  今天  +${String(day.points).padStart(5)}  ${tag}  ← 今天`)
    if (panel.accountCredits) console.log(`  账户累计 ${panel.accountCredits} ${unit}`)
    return
  }
  for (const day of panel.days) {
    const mark = day.isToday ? '  ← 今天' : ''
    const bonus = day.bonusPoints ? ` +${day.bonusPoints}奖励` : ''
    console.log(`  第 ${day.dayNo} 天  ${String(day.points).padStart(5)}${bonus.padEnd(9)}  ${STATUS_TAG[day.status] || day.status}${mark}`)
  }
  if (panel.consecutiveDays !== undefined) console.log(`  连续 ${panel.consecutiveDays} 天`)
  console.log(`  本周已领 ${panel.claimedDays} 天，共 ${panel.totalPoints} ${unit}`)
  if (panel.accountCredits) console.log(`  账户累计 ${panel.accountCredits} ${unit}`)
}

/** 按名字找服务 */
function findProvider(text) {
  const metas = runner.meta()
  if (!text) return null
  const t = String(text).toLowerCase()
  return metas.find(m => m.id === t || m.short === text || m.name.toLowerCase() === t
    || m.name.toLowerCase().includes(t) || m.short.includes(text)) || null
}

async function runTrio({ trigger = 'manual', dryRun = false, scheduled = false } = {}) {
  const metas = runner.meta().filter((m) => TRIO_IDS.includes(m.id))
  const cfg = await loadConfig()
  const allowed = scheduled ? metas.filter((m) => providerConfig(cfg, m.id).enabled) : metas
  const chosen = []
  for (const meta of allowed) {
    try {
      const provider = runner.providers.get(meta.id)
      let configured = false
      if (provider && typeof provider.loadAccounts === 'function') {
        // 只看本地是否存了账号，避免为了「挑选目标」先发一次线上探测；
        // 这样 --dry 才能真正做到没有任何网络请求。过期 token 也会进入
        // 本轮，由 provider 统一报 needs_login。
        configured = (await provider.loadAccounts()).length > 0
      } else {
        const acc = await runner.account(meta.id)
        configured = Boolean(acc.loggedIn || String(acc.code || '').endsWith('_AUTH'))
      }
      if (configured) chosen.push(meta)
    } catch { /* 未配置 / 查询失败的服务不进入本轮 */ }
  }
  if (!chosen.length) {
    console.error(`没有已配置的 ${TRIO_LABEL} 账号。先运行 login（WorkBuddy / ZCode）或 set（豆包 / ZCode）。`)
    process.exitCode = 1
    return []
  }
  console.log(`本轮目标：${chosen.map((m) => m.short).join('、')}`)
  const results = []
  for (const meta of chosen) {
    try {
      results.push(await runner.run(meta.id, { trigger, dryRun }))
    } catch (error) {
      results.push(error.result || { ok: false, provider: meta.id, message: error.message })
    }
    const result = results[results.length - 1]
    console.log(`${meta.short}：${result.message}`)
    if (result.panel) printPanel(result.panel, meta.unit)
  }
  process.exitCode = results.every((r) => r.ok) ? 0 : 1
  return results
}

async function main() {
  const metas = runner.meta()

  if (command === 'web' || command === 'ui' || command === 'panel') {
    const { runTrioWebCli } = await import('../lib/trio-web.js')
    await runTrioWebCli(argv.slice(1))
    return
  }

  if (command === 'status') {
    const cfg = await loadConfig()
    const state = await loadState()
    const wanted = rest[0]
    let listed = metas
    if (wanted === 'trio' || wanted === '三件套') listed = metas.filter((m) => TRIO_IDS.includes(m.id))
    else if (wanted) {
      const one = findProvider(wanted)
      if (!one) {
        console.error(`不认识的服务：${wanted}（可用 trio，或运行 checkin --help 查看服务名）`)
        process.exitCode = 2
        return
      }
      listed = [one]
    }
    for (const meta of listed) {
      const own = providerConfig(cfg, meta.id)
      const account = await runner.account(meta.id).catch(e => ({ loggedIn: false, detail: e.message }))
      const ps = (state.providers && state.providers[meta.id]) || {}
      console.log(`── ${meta.name} ──`)
      console.log(account.loggedIn
        ? `登录：已登录（${account.detail || ''}）`
        : `登录：${account.label || '未登录'}${account.detail ? `（${account.detail}）` : ''}`)
      console.log(`自动签到：${own.enabled ? `每天 ${own.time}` : '已关闭'}${meta.timeZoneMode === 'fixed' ? `（按 ${meta.timeZone} 算日期）` : ''}`)
      console.log(`连续 ${ps.streak || 0} 天`)
      if (ps.lastAttempt) console.log(`最近一次：${ps.lastAttempt.message}`)
      if (account.loggedIn) {
        try {
          const panel = await runner.panel(meta.id)
          printPanel(panel, meta.unit)
        } catch (error) {
          console.log(`  读签到表失败：${error.message}`)
        }
      }
      console.log('')
    }
    return
  }

  if (command === 'checkin' || command === 'sign' || command === '签到') {
    const target = findProvider(rest[0])
    const dryRun = flags.has('--dry') || flags.has('-d')
    if (['trio', '三件套'].includes(String(rest[0] || '').toLowerCase())) {
      await runTrio({ dryRun })
      return
    }
    if (target) {
      const result = await runner.run(target.id, { trigger: 'manual', dryRun })
      console.log(`${target.short}：${result.message}`)
      if (result.panel) printPanel(result.panel, target.unit)
      process.exitCode = result.ok ? 0 : 1
      return
    }
    const results = await runner.runAll({ trigger: 'manual', dryRun })
    for (const r of results) {
      const meta = metas.find(m => m.id === r.provider) || { short: r.provider, unit: '分' }
      console.log(`${meta.short}：${r.message}`)
      if (r.panel) printPanel(r.panel, meta.unit)
    }
    process.exitCode = results.every(r => r.ok) ? 0 : 1
    return
  }

  if (command === 'login' || command === '登录') {
    // 可选指定服务：login codearts / login minimax（默认 minimax）
    let target = rest[0] || 'minimax'
    // WorkBuddy 可选指定产品线：login buddy intl（兼容老写法，等价于 login buddy-intl）
    const regionArg = rest[1]
    if (target === 'buddy' && regionArg === 'intl') target = 'buddy-intl'
    if (target === 'zcode-cn') target = 'zcode'
    if (target === 'zcode' && regionArg === 'intl') target = 'zcode-intl'
    const loginOpts = {}
    const info = await runner.loginStart(target, loginOpts)
    const browserFlow = !info.userCode
    if (info.mode === 'browser-window') {
      // 弹窗口自登的服务：插件自己拉起了窗口，不需要用户去复制网址
      console.log(`已弹出登录窗口：${info.verificationUri}`)
      console.log('在窗口里用手机验证码或微信扫码登录，登完窗口会自动关掉、凭据自动保存。')
    } else {
      console.log(`在浏览器打开：${info.verificationUri}`)
    }
    if (!browserFlow) console.log(`设备码：${info.userCode}`)
    if (info.verificationUriComplete && info.verificationUriComplete !== info.verificationUri) {
      console.log(`（或直接打开 ${info.verificationUriComplete}）`)
    }
    if (info.remote && info.callbackUri) {
      console.log(`回调地址：${info.callbackUri}（只在这台机器上有效）`)
      console.log('如果插件跑在 VPS / 另一台电脑：在浏览器里登录完会打不开这个 127.0.0.1 地址（正常现象），把地址栏里那一整条地址复制下来粘贴到下面回车即可。')
    }
    console.log(browserFlow
      ? `等待浏览器授权…（${Math.round(info.expiresInSec / 60)} 分钟内有效）`
      : `等待确认…（${Math.round(info.expiresInSec / 60)} 分钟内有效）`)
    const waitPromise = runner.loginWait(target, { ...loginOpts, timeoutMs: info.expiresInSec * 1000 })
    // 准备读 stdin 期间别让提前 reject 变成 unhandled rejection
    waitPromise.catch(() => {})
    // 回调是本地地址的服务（LobsterAI）：支持把浏览器地址栏里的回调地址粘贴回来（VPS / 远程登录）
    let rl = null
    if (info.remote && info.callbackUri) {
      const { createInterface } = await import('node:readline')
      rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) })
      rl.on('line', async (line) => {
        const text = line.trim()
        if (!text) return
        try {
          const r = await runner.loginSubmit(target, text)
          console.log(r.message || '已收到授权码，正在完成登录…')
        } catch (error) {
          console.error(`粘贴的回调地址没用上：${error.message}`)
          if (rl && process.stdin.isTTY) rl.prompt()
        }
      })
      if (process.stdin.isTTY) {
        rl.setPrompt('粘贴回调地址后回车 > ')
        rl.prompt()
      }
    }
    let result
    try {
      result = await waitPromise
    } finally {
      if (rl) rl.close()
    }
    if (target === 'codearts') console.log(`登录成功，华为云凭据已保存（${result.expiresAt} 过期）`)
    else if (target === 'buddy' || target === 'buddy-intl') console.log(`登录成功，${result.product || 'WorkBuddy'} 凭据已保存`)
    else if (target === 'zcode' || target === 'zcode-intl') console.log(`登录成功，${result.provider || 'ZCode'} 凭据已保存${result.account ? `（${result.account}）` : ''}`)
    else if (target === 'xiaohuanxiong') console.log(`登录成功，小浣熊凭据已保存（${result.account || '账号'}，当前 ${result.points ?? '?'} 积分）`)
    else if (target === 'teleagent') console.log(`登录成功，TeleAgent 凭据已保存（${result.account || '账号'}，当前 ${result.points ?? '?'} 积分）`)
    else if (target === 'lobsterai') console.log(`登录成功，LobsterAI 凭据已保存${result.account ? `（${result.account}）` : ''}`)
    else console.log(`登录成功，凭据已写回 MiniMax Code（${result.expiresAt} 过期）`)
    return
  }

  if (command === 'time' || command === '时间') {
    const value = rest[0]
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(value || ''))) {
      console.error('用法：dsh-checkin-all time 08:30')
      process.exitCode = 2
      return
    }
    const [hour, minute] = String(value).split(':')
    const time = `${hour.padStart(2, '0')}:${minute}`
    await saveConfig({ time, providers: null })
    console.log(`全部服务自动签到时间改为每天 ${time}`)
    return
  }

  if (command === 'on' || command === 'off') {
    await saveConfig({ enabled: command === 'on', providers: null })
    console.log(`全部服务自动签到已${command === 'on' ? '开启' : '关闭'}`)
    return
  }

  if (command === 'cron') {
    const cfg = await loadConfig()
    if (!cfg.enabled) return
    if (['trio', '三件套'].includes(String(rest[0] || '').toLowerCase())) {
      const results = await runTrio({ trigger: 'auto', scheduled: true })
      if (!results.length) return
      for (const r of results) console.log(`${new Date().toISOString()} ${r.provider} ${r.outcome || ''} ${r.message || ''}`)
      process.exitCode = results.every((r) => r.ok) ? 0 : 1
      return
    }
    const results = await runner.runAll({ trigger: 'auto' })
    for (const r of results) {
      const meta = metas.find(m => m.id === r.provider) || { short: r.provider }
      console.log(`${new Date().toISOString()} ${meta.short} ${r.outcome} ${r.message}`)
    }
    process.exitCode = results.every(r => r.ok) ? 0 : 1
    return
  }

  if (command === 'set' || command === 'cred' || command === '手动配置') {
    // 支持 --name 备注名（多账号时区分）
    // 注意：外层 rest 已经滤掉了 - 开头的参数（连同标记），
    // 所以这里必须解析**原始 argv**，否则 --name 的值会被当成凭据的一部分。
    let name = ''
    let regionArg = 'cn'
    const args = []
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i]
      if (a === '--name' || a === '-n') { name = String(argv[i + 1] || ''); i += 1 }
      else if (a === '--region') { regionArg = String(argv[i + 1] || 'cn'); i += 1 }
      else if (a.startsWith('-')) { /* 其它 flag 忽略 */ }
      else args.push(a)
    }
    const provider = args[0]
    const value = args.slice(1).join(' ').trim()
    if (!provider || !value) {
      console.error('用法：dsh-checkin-all set <服务> <值> [--name 备注名]')
      console.error('  lingxi   → wps_sid 的值')
      console.error('  dumate   → 完整 Cookie 串（含 bce-user-info）')
      console.error('  astudio  → "accountId,token,ssoSessionId"（逗号分隔）')
      console.error('  trae     → Cloud-IDE-JWT token')
      console.error('  codearts → "access_key_id,secret_access_key[,security_token]"')
      console.error('  buddy    → access_token（国内版，--region cn|intl 可指定产品线）')
      console.error('  buddy-intl → access_token（国际版，等同 buddy --region intl）')
      console.error('  doubao   → 豆包网页完整 Cookie（至少含 sessionid 或 sessionid_ss）')
      console.error('  zcode    → "jwt[|device_mid[|captcha]]"（国内版；--region intl 指定国际版）')
      console.error('  zcode-intl → 同 zcode，国际版令牌（国内 / 国际 JWT 不通用）')
      console.error('  autoclaw / autoclaw-intl → "access[|refresh[|deviceId]]"（智谱 AutoClaw）')
      console.error('  loomy    → Loomy session（从浏览器登录态或导出工具取得）')
      console.error('  kukuai   → 库库 AI 完整 Cookie（含 BDUSS；建议也带 PTOKEN / 同会话字段）')
      console.error('  codebuddy-intl → CodeBuddy International 的 access_token（每日活跃会话）')
      console.error('  xiaohuanxiong → xhx_token 的值，或整条 Cookie')
      console.error('  teleagent → operationToken 的值，或整条 Cookie')
      console.error('  lobsterai → accessToken，或 accessToken,refreshToken（逗号分隔；也可以直接粘贴 {"accessToken":"…","refreshToken":"…"}）')
      process.exitCode = 2
      return
    }

    // 每个服务的凭据字段
    let entry
    if (provider === 'astudio') {
      const [accountId, token, ssoSessionId] = value.split(',').map(x => x.trim())
      if (!accountId || !token) {
        console.error('AStudio 需要 accountId 和 token（用逗号分隔）')
        process.exitCode = 2
        return
      }
      entry = { accountId, token, ...(ssoSessionId ? { ssoSessionId } : {}) }
    } else if (provider === 'lingxi') {
      entry = { wps_sid: value }
    } else if (provider === 'dumate') {
      entry = { cookie: value }
    } else if (provider === 'trae') {
      entry = { token: value }
    } else if (provider === 'codearts') {
      const [access_key_id, secret_access_key, security_token] = value.split(',').map(x => x.trim())
      if (!access_key_id || !secret_access_key) {
        console.error('CodeArts 需要 access_key_id 和 secret_access_key（用逗号分隔）')
        process.exitCode = 2
        return
      }
      entry = { access_key_id, secret_access_key, ...(security_token ? { security_token } : {}) }
    } else if (provider === 'buddy' || provider === 'buddy-intl') {
      entry = { access_token: value, region: provider === 'buddy-intl' || regionArg === 'intl' ? 'intl' : 'cn' }
    } else if (provider === 'doubao') {
      const cookie = normalizeCookie(value)
      if (!/(?:^|;\s*)(?:sessionid|sessionid_ss)=[^;\s]+/.test(cookie)) {
        console.error('豆包 Cookie 需要包含 sessionid 或 sessionid_ss（完整复制 Cookie 请求头值，不要带 "Cookie:" 前缀也可以）')
        process.exitCode = 2
        return
      }
      const id = await addDoubao({ cookie, ...(name ? { name } : {}) })
      const total = (await loadDoubaos()).length
      console.log(`已添加/更新豆包账号 #${id}${name ? `（${name}）` : ''}，现在共 ${total} 个豆包账号`)
      return
    } else if (provider === 'zcode' || provider === 'zcode-intl') {
      const pieces = value.split('|').map((x) => x.trim())
      const jwt = String(pieces[0] || '').replace(/^Bearer\s+/i, '').trim()
      if (!jwt) {
        console.error('ZCode 需要 JWT（可写成 "jwt|device_mid|captcha"，后两项可省）')
        process.exitCode = 2
        return
      }
      const region = provider === 'zcode-intl' || regionArg === 'intl' ? 'intl' : 'cn'
      const payload = decodeJwtPayload(jwt)
      let userId = payload.user_id || payload.userId || payload.sub || payload.uid || ''
      if (typeof userId !== 'string' && typeof userId !== 'number') userId = ''
      userId = String(userId || '').trim()
      const existing = (await listAccounts('zcode')).find((a) =>
        (a.region === 'intl' ? 'intl' : 'cn') === region
        && ((userId && String(a.user_id || '') === userId) || String(a.jwt || '') === jwt))
      const record = await addAccount('zcode', {
        jwt,
        region,
        device_mid: pieces[1] || existing?.device_mid || randomUUID(),
        ...(pieces[2] ? { captcha: pieces[2] } : {}),
        ...(userId ? { user_id: userId } : {}),
        ...(existing?.id ? { id: existing.id } : {}),
        ...(name ? { name } : {}),
      })
      const total = (await listAccounts('zcode')).filter((a) => (a.region === 'intl' ? 'intl' : 'cn') === region).length
      console.log(`已添加/更新 ${provider} 账号 #${record.id}${name ? `（${name}）` : ''}，该区域现有 ${total} 个账号`)
      return
    } else if (provider === 'autoclaw' || provider === 'autoclaw-intl') {
      const pieces = value.split('|').map((x) => x.trim())
      const access = String(pieces[0] || '').replace(/^Bearer\s+/i, '').trim()
      if (!access) {
        console.error('AutoClaw 需要 access token（可写成 "access|refresh|deviceId"，后两项可省）')
        process.exitCode = 2
        return
      }
      const refresh = pieces[1] || ''
      const deviceId = pieces[2] || ''
      const payload = decodeJwtPayload(access)
      const userId = String(payload.user_id || payload.userId || payload.sub || payload.uid || '').trim()
      const expires = Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : Date.now() + 3600_000
      const existing = (await listAccounts(provider)).find((a) =>
        String(a.access || '') === access || (userId && String(a.userId || '') === userId))
      const record = await addAccount(provider, {
        access,
        ...(refresh ? { refresh } : {}),
        expires,
        ...(deviceId ? { deviceId } : {}),
        ...(userId ? { userId } : {}),
        ...(existing?.id ? { id: existing.id } : {}),
        ...(name ? { name } : {}),
      })
      const total = (await listAccounts(provider)).length
      console.log(`已添加/更新 ${provider} 账号 #${record.id}${name ? `（${name}）` : ''}，现在共 ${total} 个账号`)
      return
    } else if (provider === 'loomy') {
      const access = String(value || '').replace(/^Bearer\s+/i, '').trim()
      if (!access) {
        console.error('Loomy 需要 session')
        process.exitCode = 2
        return
      }
      const existing = (await listAccounts('loomy')).find((a) => String(a.access || '') === access)
      const record = await addAccount('loomy', {
        access,
        ...(existing?.id ? { id: existing.id } : {}),
        ...(name ? { name } : {}),
      })
      const total = (await listAccounts('loomy')).length
      console.log(`已添加/更新 loomy 账号 #${record.id}${name ? `（${name}）` : ''}，现在共 ${total} 个账号`)
      return
    } else if (provider === 'kukuai') {
      const cookie = String(value || '').trim().replace(/^Cookie:\s*/i, '').replace(/\s*\r?\n\s*/g, ' ')
      if (!/(?:^|;\s*)BDUSS=[^;\s]+/i.test(cookie)) {
        console.error('库库 AI 需要完整 Cookie（至少包含 BDUSS）')
        process.exitCode = 2
        return
      }
      const existing = (await listAccounts('kukuai')).find((a) => String(a.cookie || '') === cookie)
      const record = await addAccount('kukuai', {
        cookie,
        ...(existing?.id ? { id: existing.id } : {}),
        ...(name ? { name } : {}),
      })
      const total = (await listAccounts('kukuai')).length
      console.log(`已添加/更新 kukuai 账号 #${record.id}${name ? `（${name}）` : ''}，现在共 ${total} 个账号`)
      return
    } else if (provider === 'codebuddy-intl') {
      const access = String(value || '').replace(/^Bearer\s+/i, '').trim()
      if (!access) {
        console.error('CodeBuddy International 需要 access_token')
        process.exitCode = 2
        return
      }
      const payload = decodeJwtPayload(access)
      const userId = String(payload.user_id || payload.userId || payload.sub || payload.uid || '').trim()
      const expires = Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0
      const existing = (await listAccounts('codebuddy-intl')).find((a) =>
        String(a.access || '') === access || (userId && String(a.userId || '') === userId))
      const record = await addAccount('codebuddy-intl', {
        access,
        ...(expires ? { expires } : {}),
        ...(userId ? { userId } : {}),
        ...(existing?.id ? { id: existing.id } : {}),
        ...(name ? { name } : {}),
      })
      const total = (await listAccounts('codebuddy-intl')).length
      console.log(`已添加/更新 codebuddy-intl 账号 #${record.id}${name ? `（${name}）` : ''}，现在共 ${total} 个账号`)
      return
    } else if (provider === 'xiaohuanxiong' || provider === 'raccoon') {
      // 整条 Cookie 里有 = 就整条存，否则当成裸 token（两种都能用）
      entry = value.includes('=')
        ? { cookie: value }
        : { cookie: `xhx_token=${value}`, token: value }
    } else if (provider === 'teleagent') {
      // 整条 Cookie 里有 = 就整条存，否则当成裸 operationToken
      entry = value.includes('=')
        ? { cookie: value }
        : { cookie: `operationToken=${value}`, token: value }
    } else if (provider === 'lobsterai') {
      // JSON（桌面端 SQLite 的 auth_tokens）或 accessToken[,refreshToken]
      let accessToken = ''
      let refreshToken = ''
      if (value.startsWith('{')) {
        try {
          const j = JSON.parse(value)
          accessToken = String(j.accessToken || j.access_token || '').trim()
          refreshToken = String(j.refreshToken || j.refresh_token || '').trim()
        } catch { /* 下面统一报错 */ }
      } else {
        const parts = value.replace(/^Bearer\s+/i, '').split(/[\s,]+/).filter(Boolean)
        accessToken = parts[0] || ''
        refreshToken = parts[1] || ''
      }
      if (!accessToken) {
        console.error('LobsterAI 需要 accessToken（或 accessToken,refreshToken）')
        process.exitCode = 2
        return
      }
      let userId = ''
      let yid = ''
      try {
        const part = accessToken.split('.')[1] || ''
        const payload = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
        if (payload.sub !== undefined && payload.sub !== null && payload.sub !== '') userId = String(payload.sub)
        if (typeof payload.yid === 'string' && payload.yid) yid = payload.yid
      } catch { /* 不是 JWT 也不拦着 */ }
      entry = { accessToken, ...(refreshToken ? { refreshToken } : {}), ...(userId ? { userId } : {}), ...(yid ? { yid } : {}) }
    } else {
      console.error(`不认识的服务：${provider}（doubao / zcode / zcode-intl / buddy / buddy-intl / autoclaw / autoclaw-intl / loomy / kukuai / codebuddy-intl / lingxi / dumate / astudio / trae / codearts / xiaohuanxiong / teleagent / lobsterai）`)
      process.exitCode = 2
      return
    }

    // 国际版和国内版共用 manual.buddy.accounts[]，用 region 区分
    const storeKey = provider === 'buddy-intl' ? 'buddy' : provider
    const record = await addAccount(storeKey, { ...entry, ...(name ? { name } : {}) })
    const total = (await listAccounts(storeKey)).length
    console.log(`已添加 ${provider} 账号 #${record.id}${name ? `（${name}）` : ''}，现在共 ${total} 个账号`)
    return
  }

  if (command === 'unset' || command === '删配置') {
    const provider = rest[0]
    if (!provider) {
      console.error('用法：dsh-checkin-all unset <服务>')
      process.exitCode = 2
      return
    }
    if (provider === 'buddy-intl' || provider === 'zcode-intl') {
      const storeKey = provider === 'zcode-intl' ? 'zcode' : 'buddy'
      await editManual(storeKey, (manual) => {
        const accounts = Array.isArray(manual.accounts) ? manual.accounts.filter(a => a && a.region !== 'intl') : []
        if (accounts.length) manual.accounts = accounts
        else delete manual.accounts
      })
    } else {
      await setManual(provider, null)
    }
    console.log(`已删除 ${provider} 的手动凭据`)
    return
  }

  console.log(`用法：
  dsh-checkin-all status [trio|服务]  登录状态 + 签到表（trio = WorkBuddy / 豆包 / ZCode）
  dsh-checkin-all checkin [trio|服务] 立刻签到（--dry 只看不领；trio 只跑已配置的三家）
  dsh-checkin-all login <服务>        登录（buddy / buddy-intl / zcode / zcode-intl 浏览器授权；其余见上游说明）
  dsh-checkin-all set <服务> <值>     手动配置凭据（doubao / zcode / autoclaw / loomy / kukuai / buddy 等）
  dsh-checkin-all unset <服务>        删除某个服务的手动凭据
  dsh-checkin-all cron trio           给系统计划任务用：只跑已配置的三家
  dsh-checkin-all time 08:30          改 DSH 插件调度器的时间（不控制系统 crontab / 任务计划）
  dsh-checkin-all on | off            开 / 关 cron 的全局总开关

服务名：${metas.map(m => `${m.id}（${m.name}）`).join(' / ')}`)
}

main().catch((error) => {
  console.error(`出错：${error.message}`)
  if (error.code === 'AUTH_REQUIRED' || error.code === 'AUTH_INVALID_GRANT' || error.code === 'AUTH_NO_REFRESH_TOKEN') {
    console.error('MiniMax 登录状态没了，跑一次：dsh-checkin-all login')
  }
  if (error.code === 'LINGXI_NOT_LOGGED_IN' || error.code === 'LINGXI_NO_COOKIE_DB') {
    console.error('灵犀没登录：打开 WPS 灵犀 App 登录一次')
  }
  if (error.code === 'ASTUDIO_NOT_LOGGED_IN' || error.code === 'ASTUDIO_SESSION_EXPIRED') {
    console.error('AStudio 没登录或登录失效：打开 AStudio App 登录一次')
  }
  if (error.code === 'QODER_NOT_CONFIGURED' || error.code === 'QODER_MANUAL_CONFIG') {
    console.error('命令行可设置 DSH_CHECKIN_ALL_QODER_ENV=1，并提供 QODERCN_PERSONAL_ACCESS_TOKEN（国内版）或 QODER_PERSONAL_ACCESS_TOKEN（海外版）')
  }
  if (error.code === 'TRAE_NOT_LOGGED_IN') {
    console.error('Trae 没登录：打开 Trae App 登录一次（要在装了 Trae 的电脑上签）')
  }
  if (error.code === 'DOUBAO_NOT_CONFIGURED') {
    console.error('豆包没配置：运行 dsh-checkin-all set doubao "<完整 Cookie>"')
  }
  if (error.code === 'ZCODE_NOT_CONFIGURED') {
    console.error('ZCode 没配置：运行 dsh-checkin-all login zcode（国际版 login zcode intl），或 set zcode "<jwt>"')
  }
  if (error.code === 'ZCODE_AUTH') {
    console.error('ZCode 登录失效：重新运行 dsh-checkin-all login zcode 或 login zcode intl')
  }
  if (error.code === 'ZCODE_LOGIN_INIT' || error.code === 'ZCODE_LOGIN_POLL' || error.code === 'ZCODE_LOGIN_FAILED') {
    console.error('ZCode 登录未完成：重新运行 login zcode（国际版 login zcode intl）')
  }
  if (error.code === 'ZCODE_LOGIN_TIMEOUT') {
    console.error('ZCode 登录超时：重新运行 login zcode（国际版 login zcode intl）')
  }
  if (error.code === 'CODEARTS_NOT_CONFIGURED') {
    console.error('CodeArts 没配置：跑一次 dsh-checkin-all login codearts，或点面板上的「登录」按钮')
  }
  if (error.code === 'CODEARTS_LOGIN_TIMEOUT') {
    console.error('CodeArts 登录超时：再跑一次 dsh-checkin-all login codearts（授权要在 3 分钟内完成）')
  }
  if (error.code === 'CODEARTS_HTTP_ERROR' || error.code === 'CODEARTS_API_ERROR') {
    console.error('CodeArts 调用被拒：检查 AK/SK 是否正确、账号是不是积分计费')
  }
  if (error.code === 'BUDDY_NOT_CONFIGURED') {
    console.error('WorkBuddy 没配置：跑一次 dsh-checkin-all login buddy，或点面板上的「登录」按钮')
  }
  if (error.code === 'BUDDY_LOGIN_TIMEOUT') {
    console.error('WorkBuddy 登录超时：再跑一次 dsh-checkin-all login buddy（授权要在 5 分钟内完成）')
  }
  if (error.code === 'BUDDY_AUTH') {
    console.error('WorkBuddy 登录失效：重新点面板上的「登录」授权，或从对应站点（国内 copilot.tencent.com / 国际 www.workbuddy.ai）复制 access_token')
  }
  if (error.code === 'LOBSTERAI_NOT_CONFIGURED') {
    console.error('LobsterAI 还没登录：打开 LobsterAI 桌面端登录一次，或跑 dsh-checkin-all login lobsterai，或点面板上的「登录」按钮')
  }
  if (error.code === 'LOBSTERAI_NEEDS_LOGIN') {
    console.error('LobsterAI 登录过期：跑一次 dsh-checkin-all login lobsterai，或点面板上的「登录」重新授权')
  }
  if (error.code === 'LOBSTERAI_LOGIN_TIMEOUT') {
    console.error('LobsterAI 登录超时：再跑一次 dsh-checkin-all login lobsterai（授权要在 5 分钟内完成）')
  }
  process.exitCode = 1
})
