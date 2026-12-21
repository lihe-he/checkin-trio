// lib/providers/autoclaw.js — AutoClaw 国内版 / 国际版每日签到
//
// The request/protocol layer is adapted from lin2670/magpie-plugins
// (packages/autoclaw-cn-auth, MIT), itself ported from aimod-cc/agent2api.
// The unmodified MIT module is vendored under vendor/magpie/autoclaw.
// This adapter bridges it to Checkin Trio's account store and result model:
//   - daily task "daily_signin" (+200)
//   - desktop check-in card (+300, read/claim/read-back)
//   - login activity reward (read ledger, trigger user-info, confirm)
//   - token refresh on expiry (written back to the account store)

import {
  makeAutoClawPlugin, CN_REGION, INTL_REGION,
} from '../../vendor/magpie/autoclaw/index.mjs'
import { editAccounts, listAccounts } from '../checkin-secrets.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

const REGIONS = { cn: CN_REGION, intl: INTL_REGION }
const REFRESH_LEAD_MS = 60_000

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8')) || {}
  } catch {
    return {}
  }
}

function jwtExpiryMs(token) {
  const exp = Number(jwtPayload(token).exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function normalizeRecord(raw) {
  const access = String(raw.access || raw.access_token || raw.token || '').trim().replace(/^Bearer\s+/i, '')
  const refresh = String(raw.refresh || raw.refresh_token || '').trim()
  const storedExpiry = Number(raw.expires)
  const expires = Number.isFinite(storedExpiry) && storedExpiry > 0
    ? storedExpiry
    : (jwtExpiryMs(access) || (refresh ? 0 : Date.now() + 3_600_000))
  const claims = jwtPayload(access)
  const userId = String(raw.userId || raw.user_id || raw.uid || raw.sub || claims.user_id || claims.userId || claims.sub || claims.uid || '').trim()
  return {
    ...raw,
    access,
    refresh,
    expires,
    deviceId: String(raw.deviceId || raw.device_id || '').trim(),
    userId,
    accountId: String(raw.accountId || userId || raw.displayName || raw.name || raw.id || '').trim(),
    displayName: String(raw.displayName || '').trim(),
    name: String(raw.name || '').trim(),
  }
}

function toAuth(record) {
  return {
    type: 'oauth',
    access: record.access,
    refresh: record.refresh,
    expires: record.expires,
    deviceId: record.deviceId,
    accountId: record.accountId,
    userId: record.userId,
    uid: record.userId,
    name: record.displayName || record.name || '',
    source: 'manual',
  }
}

function authPatch(auth) {
  const patch = {
    access: String(auth.access || '').trim().replace(/^Bearer\s+/i, ''),
    refresh: String(auth.refresh || '').trim(),
    expires: Number(auth.expires) || 0,
  }
  if (auth.deviceId) patch.deviceId = String(auth.deviceId).trim()
  if (auth.accountId) patch.accountId = String(auth.accountId).trim()
  if (auth.userId || auth.uid) patch.userId = String(auth.userId || auth.uid).trim()
  if (auth.name) patch.displayName = String(auth.name).trim()
  return patch
}

function mapPluginOutcome(result) {
  const raw = String(result?.outcome || '')
  if (raw === 'claimed') return OUTCOME.CLAIMED
  if (raw === 'done') return OUTCOME.ALREADY
  if (raw === 'failed') return OUTCOME.FAILED
  if (raw === 'inactive') {
    return /稍后|发放中|尚未跨日|待回查|待确认/.test(String(result?.message || '')) ? OUTCOME.NOT_YET : OUTCOME.NO_TASK
  }
  return OUTCOME.FAILED
}

function looksLikeAuthError(error) {
  return error?.signIn === 'expired'
    || /未登录|登录态已失效|登录已过期|请重新登录|重新授权/.test(String(error?.message || ''))
}

export function createAutoClawProvider({
  region = 'cn', env = process.env, log = () => {},
} = {}) {
  const regionKey = region === 'intl' ? 'intl' : 'cn'
  const info = REGIONS[regionKey]
  const providerId = info.id

  const loadAccounts = async () => (await listAccounts(providerId, env))
    .map(normalizeRecord)
    .filter((a) => a.access)

  return {
    id: providerId,
    name: info.name,
    short: regionKey === 'intl' ? 'AutoClaw 国际' : 'AutoClaw',
    color: regionKey === 'intl' ? '#0d9488' : '#7c3aed',
    unit: '积分',
    timeZoneMode: 'fixed',
    timeZone: CHECKIN_TZ,
    loadAccounts,

    async account() {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        return {
          loggedIn: false,
          label: '未配置',
          detail: `运行 dsh-checkin-all set ${providerId} "<access|refresh|deviceId>" --name 主号`,
          code: 'AUTOCLAW_NOT_CONFIGURED',
        }
      }
      const valid = accounts.filter((a) => a.refresh || !a.expires || a.expires - Date.now() > REFRESH_LEAD_MS)
      if (!valid.length) {
        return {
          loggedIn: false,
          label: '登录已过期',
          detail: `access_token 已过期，重新运行 set ${providerId} ...`,
          code: 'AUTOCLAW_AUTH',
        }
      }
      return {
        loggedIn: true,
        label: '已配置',
        detail: `${valid.length} 个账号（${info.name}）${valid.length < accounts.length ? `，${accounts.length - valid.length} 个已过期` : ''}`,
        accounts: valid.length,
      }
    },

    async needsLogin() {
      return !(await this.account()).loggedIn
    },

    async panel() {
      const day = beijingDayKey()
      return {
        style: 'daily',
        days: [{ dayNo: 1, date: day, points: 0, bonusPoints: 0, status: 1, isToday: true }],
        today: { dayNo: 1, date: day, points: 0, bonusPoints: 0, status: 1, isToday: true },
        claimable: false,
        claimedDays: 0,
        totalPoints: 0,
        timeZone: CHECKIN_TZ,
        description: `${info.name} 每日签到（含桌面签到卡与登录活动奖励）`,
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        throw Object.assign(new Error(`${info.name} 还没配置，运行 dsh-checkin-all set ${providerId} "<access|refresh|deviceId>" --name 主号`), { code: 'AUTOCLAW_NOT_CONFIGURED' })
      }
      const day = beijingDayKey()
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: providerId, trigger, timeZone: CHECKIN_TZ,
          points: 0, day, message: `${accounts.length} 个 ${info.name} 账号（干跑，不真签）`,
        }
      }

      const counts = { claimed: 0, already: 0, noTask: 0, notYet: 0, needsLogin: 0, failed: 0 }
      const messages = []
      const perAccount = []
      for (const account of accounts) {
        const label = account.name || `#${account.id}`
        const key = `a:${regionKey}:${account.id}`
        const note = (ok, outcome, message, points = 0) => {
          messages.push(`${label}：${message}`)
          perAccount.push({ key, label, ok, outcome, points, message })
          if (outcome === OUTCOME.CLAIMED) counts.claimed += 1
          else if (outcome === OUTCOME.ALREADY) counts.already += 1
          else if (outcome === OUTCOME.NO_TASK) counts.noTask += 1
          else if (outcome === OUTCOME.NOT_YET) counts.notYet += 1
          else if (outcome === OUTCOME.NEEDS_LOGIN) counts.needsLogin += 1
          else counts.failed += 1
        }

        let currentAuth = toAuth(account)
        const client = {
          auth: {
            set: async ({ body }) => {
              currentAuth = { ...currentAuth, ...(body || {}) }
              await editAccounts(providerId, (list) => {
                const target = list.find((a) => String(a.id) === String(account.id))
                if (target) Object.assign(target, authPatch(currentAuth))
              }, env)
            },
          },
        }
        try {
          const plugin = await makeAutoClawPlugin(info, { client })
          const result = await plugin.auth.checkin(async () => currentAuth)
          const outcome = mapPluginOutcome(result)
          note(outcome !== OUTCOME.FAILED, outcome, result?.message || '完成', Number(result?.credit) || 0)
        } catch (error) {
          if (looksLikeAuthError(error)) note(false, OUTCOME.NEEDS_LOGIN, error.message || '登录已过期')
          else note(false, OUTCOME.FAILED, `失败（${String(error?.message || error).slice(0, 180)}）`)
        }
      }

      const handled = counts.claimed + counts.already
      const ok = handled > 0 || (counts.failed === 0 && counts.needsLogin === 0)
      let outcome
      if (counts.claimed > 0) outcome = OUTCOME.CLAIMED
      else if (counts.already > 0) outcome = OUTCOME.ALREADY
      else if (counts.needsLogin > 0) outcome = OUTCOME.NEEDS_LOGIN
      else if (counts.failed > 0) outcome = OUTCOME.FAILED
      else if (counts.notYet > 0) outcome = OUTCOME.NOT_YET
      else outcome = OUTCOME.NO_TASK
      const result = {
        ok, outcome, provider: providerId, trigger, timeZone: CHECKIN_TZ,
        points: 0, day, accounts: accounts.length, perAccount,
        message: `${info.name}：${messages.join('；')}`,
      }
      log(`checkin-trio: [${info.short}] ${result.message}`)
      return result
    },

    async loginStart() {
      throw Object.assign(
        new Error(`${info.name} 目前请在命令行手动配置：dsh-checkin-all set ${providerId} "<access|refresh|deviceId>" --name 主号`),
        { code: 'AUTOCLAW_MANUAL_CONFIG' },
      )
    },
  }
}
