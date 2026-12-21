// lib/providers/codebuddy-intl.js — CodeBuddy International 每日活跃会话
//
// This is not a classic button-press check-in. Community protocol notes
// (ThedoRap/free-riding-agent) found that CodeBuddy.ai lights the daily-active
// counter when an agent conversation is created through the web console.
// The desktop /v2/chat/completions request alone was not the counted path.
// We therefore submit one tiny web-console conversation per account.
// That request can create a real conversation; it is a deliberate daily action.
//
// Note: CodeBuddy CN shares the domestic WorkBuddy/codebuddy backend used by
// the existing `buddy` provider. Use the WorkBuddy CN entry for CodeBuddy CN.
// This provider is for www.codebuddy.ai only and needs its own bearer token.

import { listAccounts } from '../checkin-secrets.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

export const CODEBUDDY_INTL_ID = 'codebuddy-intl'
const CONVERSATION_URL = 'https://www.codebuddy.ai/console/as/conversations/'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8')) || {}
  } catch {
    return {}
  }
}

function normalizeRecord(raw) {
  const claims = jwtPayload(raw.access || raw.token || '')
  return {
    ...raw,
    access: String(raw.access || raw.token || '').trim().replace(/^Bearer\s+/i, ''),
    userId: String(raw.userId || raw.user_id || raw.uid || claims.user_id || claims.userId || claims.sub || claims.uid || '').trim(),
    name: String(raw.name || '').trim(),
    expires: Number(raw.expires) > 0 ? Number(raw.expires) : (Number(claims.exp) > 0 ? Number(claims.exp) * 1000 : 0),
  }
}

export function createCodeBuddyIntlProvider({
  env = process.env, log = () => {}, fetchImpl = globalThis.fetch,
} = {}) {
  const loadAccounts = async () => (await listAccounts(CODEBUDDY_INTL_ID, env))
    .map(normalizeRecord)
    .filter((a) => a.access)

  return {
    id: CODEBUDDY_INTL_ID,
    name: 'CodeBuddy International（每日活跃）',
    short: 'CodeBuddy 国际',
    color: '#2563eb',
    unit: '活跃',
    timeZoneMode: 'fixed',
    timeZone: CHECKIN_TZ,
    loadAccounts,

    async account() {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        return {
          loggedIn: false,
          label: '未配置',
          detail: '运行 dsh-checkin-all set codebuddy-intl "<access_token>" --name 主号',
          code: 'CODEBUDDY_NOT_CONFIGURED',
        }
      }
      const valid = accounts.filter((a) => !a.expires || a.expires > Date.now())
      if (!valid.length) {
        return {
          loggedIn: false,
          label: '登录已过期',
          detail: 'CodeBuddy International token 已过期，重新 set codebuddy-intl ...',
          code: 'CODEBUDDY_AUTH',
        }
      }
      return { loggedIn: true, label: '已配置', detail: `${valid.length} 个账号（CodeBuddy International）`, accounts: valid.length }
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
        description: 'CodeBuddy International 每日活跃会话（会创建一次极短的 “Hi” 会话）',
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        throw Object.assign(new Error('CodeBuddy International 还没配置，运行 dsh-checkin-all set codebuddy-intl "<access_token>" --name 主号'), { code: 'CODEBUDDY_NOT_CONFIGURED' })
      }
      const day = beijingDayKey()
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: CODEBUDDY_INTL_ID, trigger, timeZone: CHECKIN_TZ,
          points: 0, day, message: `${accounts.length} 个 CodeBuddy International 账号（干跑，不会创建会话）`,
        }
      }

      const perAccount = []
      const messages = []
      let claimed = 0
      let already = 0
      let needsLogin = 0
      let failed = 0
      for (const account of accounts) {
        const label = account.name || `#${account.id}`
        const note = (ok, outcome, message) => {
          messages.push(`${label}：${message}`)
          perAccount.push({ key: `cb:${account.id}`, label, ok, outcome, points: 0, message })
          if (outcome === OUTCOME.CLAIMED) claimed += 1
          else if (outcome === OUTCOME.ALREADY) already += 1
          else if (outcome === OUTCOME.NEEDS_LOGIN) needsLogin += 1
          else failed += 1
        }
        try {
          const response = await fetchImpl(CONVERSATION_URL, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              authorization: `Bearer ${account.access}`,
              ...(account.userId ? { 'x-user-id': account.userId } : {}),
              origin: 'https://www.codebuddy.ai',
              referer: 'https://www.codebuddy.ai/app',
              'user-agent': UA,
            },
            body: JSON.stringify({
              prompt: 'Hi',
              model: 'hy4-preview',
              conversationOrigin: 'workbuddy-app',
              plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }],
            }),
            signal: AbortSignal.timeout(30_000),
          })
          const text = await response.text().catch(() => '')
          if (response.status === 401 || response.status === 403) {
            note(false, OUTCOME.NEEDS_LOGIN, 'CodeBuddy International 登录态已失效')
          } else if (response.status === 429) {
            note(false, OUTCOME.NOT_YET, 'CodeBuddy 国际版触发限流，稍后再试')
          } else if (!response.ok) {
            note(false, OUTCOME.FAILED, `每日活跃请求失败（HTTP ${response.status}）${text ? `：${text.slice(0, 120)}` : ''}`)
          } else {
            await text
            note(true, OUTCOME.CLAIMED, '每日活跃会话已提交（已创建一次极短的 “Hi” 会话）')
          }
        } catch (error) {
          note(false, OUTCOME.FAILED, `失败（${String(error?.message || error).slice(0, 160)}）`)
        }
      }

      const handled = claimed + already
      const ok = handled > 0 || (needsLogin === 0 && failed === 0)
      const outcome = claimed > 0 ? OUTCOME.CLAIMED
        : already > 0 ? OUTCOME.ALREADY
          : needsLogin > 0 ? OUTCOME.NEEDS_LOGIN
            : failed > 0 ? OUTCOME.FAILED
              : OUTCOME.NO_TASK
      const result = {
        ok, outcome, provider: CODEBUDDY_INTL_ID, trigger, timeZone: CHECKIN_TZ,
        points: 0, day, accounts: accounts.length, perAccount,
        message: `CodeBuddy 国际版：${messages.join('；')}`,
      }
      log(`checkin-trio: [CodeBuddy 国际版] ${result.message}`)
      return result
    },

    async loginStart() {
      throw Object.assign(
        new Error('CodeBuddy International 请在命令行手动配置：dsh-checkin-all set codebuddy-intl "<access_token>" --name 主号'),
        { code: 'CODEBUDDY_MANUAL_CONFIG' },
      )
    },
  }
}
