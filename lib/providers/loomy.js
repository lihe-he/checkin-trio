// lib/providers/loomy.js — Loomy（讯飞）每日赠送积分刷新
//
// Protocol layer vendored from lin2670/magpie-plugins
// (packages/loomy-auth, MIT). Loomy's "check-in" is POST
// /api/v1/points/first-login: the first refresh of the vendor day tops up the
// daily allowance. The magpie module also handles the one-time onboarding
// tasks and writes that fact back to the account; this adapter bridges it to
// Checkin Trio's manual account store.

import { LoomyAuthPlugin } from '../../vendor/magpie/loomy/index.mjs'
import { editAccounts, listAccounts } from '../checkin-secrets.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

const PROVIDER_ID = 'loomy'

function normalizeRecord(raw) {
  return {
    ...raw,
    access: String(raw.access || raw.session || raw.token || '').trim().replace(/^Bearer\s+/i, ''),
    accountId: String(raw.accountId || raw.userId || raw.userId || raw.displayName || raw.name || raw.id || '').trim(),
    userId: String(raw.userId || raw.user_id || '').trim(),
    displayName: String(raw.displayName || '').trim(),
    name: String(raw.name || '').trim(),
    onboardingSettled: Boolean(raw.onboardingSettled),
  }
}

function toAuth(record) {
  return {
    type: 'oauth',
    access: record.access,
    refresh: '',
    expires: 0,
    accountId: record.accountId,
    userId: record.userId,
    name: record.displayName || record.name || '',
    source: 'manual',
    ...(record.onboardingSettled ? { onboardingSettled: true } : {}),
  }
}

function mapPluginOutcome(result) {
  const raw = String(result?.outcome || '')
  if (raw === 'claimed') return OUTCOME.CLAIMED
  if (raw === 'done') return OUTCOME.ALREADY
  if (raw === 'inactive') return OUTCOME.NO_TASK
  return OUTCOME.FAILED
}

function looksLikeAuthError(error) {
  return error?.signIn === 'expired'
    || /未登录|登录态已失效|登录已过期|请重新登录|重新授权/.test(String(error?.message || ''))
}

export function createLoomyProvider({ env = process.env, log = () => {} } = {}) {
  const loadAccounts = async () => (await listAccounts(PROVIDER_ID, env))
    .map(normalizeRecord)
    .filter((a) => a.access)

  return {
    id: PROVIDER_ID,
    name: 'Loomy（讯飞）',
    short: 'Loomy',
    color: '#f97316',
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
          detail: '运行 dsh-checkin-all set loomy "<session>" --name 主号',
          code: 'LOOMY_NOT_CONFIGURED',
        }
      }
      return {
        loggedIn: true,
        label: '已配置',
        detail: `${accounts.length} 个账号（Loomy）`,
        accounts: accounts.length,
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
        description: 'Loomy 每日赠送积分刷新（首次签到会一并领取新手任务）',
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        throw Object.assign(new Error('Loomy 还没配置，运行 dsh-checkin-all set loomy "<session>" --name 主号'), { code: 'LOOMY_NOT_CONFIGURED' })
      }
      const day = beijingDayKey()
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: PROVIDER_ID, trigger, timeZone: CHECKIN_TZ,
          points: 0, day, message: `${accounts.length} 个 Loomy 账号（干跑，不真签）`,
        }
      }

      const counts = { claimed: 0, already: 0, noTask: 0, notYet: 0, needsLogin: 0, failed: 0 }
      const messages = []
      const perAccount = []
      for (const account of accounts) {
        const label = account.name || `#${account.id}`
        const key = `l:${account.id}`
        const note = (ok, outcome, message, points = 0) => {
          messages.push(`${label}：${message}`)
          perAccount.push({ key, label, ok, outcome, points, message })
          if (outcome === OUTCOME.CLAIMED) counts.claimed += 1
          else if (outcome === OUTCOME.ALREADY) counts.already += 1
          else if (outcome === OUTCOME.NOT_YET) counts.notYet += 1
          else if (outcome === OUTCOME.NO_TASK) counts.noTask += 1
          else if (outcome === OUTCOME.NEEDS_LOGIN) counts.needsLogin += 1
          else counts.failed += 1
        }

        let currentAuth = toAuth(account)
        const client = {
          auth: {
            set: async ({ body }) => {
              if (body?.access) currentAuth = { ...currentAuth, ...body }
              await editAccounts(PROVIDER_ID, (list) => {
                const target = list.find((a) => String(a.id) === String(account.id))
                if (!target) return
                if (body?.access) target.access = String(body.access)
                if (body?.onboardingSettled) target.onboardingSettled = true
              }, env)
            },
          },
        }
        try {
          const plugin = await LoomyAuthPlugin({ client })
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
        ok, outcome, provider: PROVIDER_ID, trigger, timeZone: CHECKIN_TZ,
        points: 0, day, accounts: accounts.length, perAccount,
        message: `Loomy：${messages.join('；')}`,
      }
      log(`checkin-trio: [Loomy] ${result.message}`)
      return result
    },

    async loginStart() {
      throw Object.assign(
        new Error('Loomy 请在命令行手动配置：dsh-checkin-all set loomy "<session>" --name 主号'),
        { code: 'LOOMY_MANUAL_CONFIG' },
      )
    },
  }
}
