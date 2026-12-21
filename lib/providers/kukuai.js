// lib/providers/kukuai.js — 库库 AI（百度文库 GenFlowPro）每日 kukuai30 签到
//
// The battle-tested stdlib-only Python script is vendored from
// L0NE-6/KukuAI-Daily (MIT) under vendor/kukuai.  We keep it as a subprocess
// so its session/STOKEN handling stays in sync with the reference rather than
// forking a large fragile protocol into JavaScript.
// Requirements: Python 3.8+ on PATH (or CHECKIN_TRIO_PYTHON pointing to it).
// We invoke it with --no-tasks --no-lottery: this adapter only does the daily
// check-in, not the extra task center or lottery.

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listAccounts } from '../checkin-secrets.js'
import { pluginHome } from '../paths.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

const PROVIDER_ID = 'kukuai'
const SCRIPT = fileURLToPath(new URL('../../vendor/kukuai/kuku_daily.py', import.meta.url))
function pythonFor(env) {
  return env.CHECKIN_TRIO_PYTHON || env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
}

function runPython(cookie, env) {
  const childEnv = { ...process.env, ...env }
  childEnv.KUKU_COOKIES = cookie
  childEnv.KUKU_NO_NOTIFY = '1'
  childEnv.KUKU_STOKEN_CACHE = join(pluginHome(env), 'kuku-stoken-cache.json')
  childEnv.PYTHONIOENCODING = 'utf-8'
  delete childEnv.KUKU_TOKENS
  delete childEnv.KUKU_STOKEN
  return new Promise((resolve) => {
    execFile(pythonFor(env), [SCRIPT, '--no-tasks', '--no-lottery'], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 150_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

export function parseKukuOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim())
  const marker = lines.findIndex((line) => line.includes('KukuAI 签到汇总'))
  const candidateLines = marker >= 0 ? lines.slice(marker + 1) : lines
  let matched = null
  for (const line of candidateLines) {
    const match = line.match(/^([✅❌])\s*(.*?)：(.*)$/)
    if (match) { matched = match; break }
  }
  if (!matched) return null
  const ok = matched[1] === '✅'
  const message = matched[3].trim()
  return { ok, message }
}

export function mapKukuOutcome(parsed, error) {
  if (!parsed) {
    const reason = error?.killed ? 'Python 执行超时' : (error?.message || '没有解析到签到结果')
    return { ok: false, outcome: OUTCOME.FAILED, message: `失败（${String(reason).slice(0, 180)}）` }
  }
  if (!parsed.ok) {
    if (/BDUSS|STOKEN|会话身份|登录|未登录|重新登录|PTOKEN/.test(parsed.message)) {
      return { ok: false, outcome: OUTCOME.NEEDS_LOGIN, message: parsed.message }
    }
    return { ok: false, outcome: OUTCOME.FAILED, message: parsed.message }
  }
  return {
    ok: true,
    outcome: /今日已签到/.test(parsed.message) ? OUTCOME.ALREADY : OUTCOME.CLAIMED,
    message: parsed.message,
  }
}

export function createKukuProvider({ env = process.env, log = () => {} } = {}) {
  const loadAccounts = async () => (await listAccounts(PROVIDER_ID, env)).filter((a) => String(a.cookie || '').trim())

  return {
    id: PROVIDER_ID,
    name: '库库 AI（百度文库 GenFlowPro）',
    short: '库库 AI',
    color: '#2563eb',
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
          detail: '运行 dsh-checkin-all set kukuai "<完整 Cookie>" --name 主号',
          code: 'KUKUAI_NOT_CONFIGURED',
        }
      }
      return { loggedIn: true, label: '已配置', detail: `${accounts.length} 个账号（库库 AI）`, accounts: accounts.length }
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
        description: '库库 AI kukuai30 每日签到',
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        throw Object.assign(new Error('库库 AI 还没配置，运行 dsh-checkin-all set kukuai "<完整 Cookie>" --name 主号'), { code: 'KUKUAI_NOT_CONFIGURED' })
      }
      const day = beijingDayKey()
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: PROVIDER_ID, trigger, timeZone: CHECKIN_TZ,
          points: 0, day, message: `${accounts.length} 个库库 AI 账号（干跑，不真签）`,
        }
      }

      const counts = { claimed: 0, already: 0, noTask: 0, notYet: 0, needsLogin: 0, failed: 0 }
      const messages = []
      const perAccount = []
      for (const account of accounts) {
        const label = account.name || `#${account.id}`
        const key = `k:${account.id}`
        const { error, stdout } = await runPython(String(account.cookie || ''), env)
        const mapped = mapKukuOutcome(parseKukuOutput(stdout), error)
        messages.push(`${label}：${mapped.message}`)
        perAccount.push({ key, label, ok: mapped.ok, outcome: mapped.outcome, points: 0, message: mapped.message })
        if (mapped.outcome === OUTCOME.CLAIMED) counts.claimed += 1
        else if (mapped.outcome === OUTCOME.ALREADY) counts.already += 1
        else if (mapped.outcome === OUTCOME.NEEDS_LOGIN) counts.needsLogin += 1
        else if (mapped.outcome === OUTCOME.NO_TASK) counts.noTask += 1
        else if (mapped.outcome === OUTCOME.NOT_YET) counts.notYet += 1
        else counts.failed += 1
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
        message: `库库 AI：${messages.join('；')}`,
      }
      log(`checkin-trio: [库库 AI] ${result.message}`)
      return result
    },

    async loginStart() {
      throw Object.assign(
        new Error('库库 AI 请在命令行手动配置：dsh-checkin-all set kukuai "<完整 Cookie>" --name 主号'),
        { code: 'KUKUAI_MANUAL_CONFIG' },
      )
    },
  }
}
