// lib/providers/doubao.js — 豆包每日签到（「天天领额度」，每天 +200 体验额度）
//
// 原始协议照 dsh-model 的 src/checkin/doubao.ts（原自 techysy/CreditDaddy，MIT）。
// 2026-12 对照 L0NE-6/DoubaoWork-Daily（MIT）修正了三个实测细节：
//   1. 先 POST /alice/user/launch 找当前活动组，再查 v3 detail（旧版硬编码活动组）
//   2. 每日签到任务用任务里的 daily_checkin 对象识别（旧版只认 task_kind=daily_signin）
//   3. 领取后必须回读详情 checked_in_today=true 才算成功；只看领取回执不够
// 另外请求 UA 带豆包电脑版标识 SamanthaDoubao；未签到时不要反复发领取请求，以免消耗当天资格。
// 鉴权只要 doubao.com 的登录 Cookie；只支持个人账号（企业/工作版通常没有这个任务）。

import { createHash } from 'node:crypto'
import { loadDoubaos } from '../checkin-secrets.js'
import { findDoubaoLogins, readDoubaoCookie } from './browser-cookies.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

const LAUNCH_URL = 'https://www.doubao.com/alice/user/launch'
const DETAIL_URL = 'https://www.doubao.com/alice/ug/campaign/v3/detail/'
const LEGACY_DETAIL_URL = 'https://www.doubao.com/alice/ug/campaign/list/'
const CHECKIN_URL = 'https://www.doubao.com/alice/ug/campaign/landing/checkin'
const V3_GROUP = 'pc_incentive_task_mvp_v3'
const CAMPAIGN_GROUP = V3_GROUP
const LOGIN_INVALID = 710012001
/** 服务端认这个 cookie，但这个账号没有可领的签到活动 */
const NO_ACTIVITY = 710010702
const TIMEOUT_MS = 20_000
const DOUBAO_TZ = CHECKIN_TZ
const DEFAULT_CONFIRM_DELAYS_MS = [0, 2000, 4000]

const CLIENT_VERSION = '2.33.5'
const CLIENT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.33.5'
const COMMON_PARAMS = {
  aid: '1044603',
  real_aid: '1044603',
  device_platform: 'web',
  version_code: '20800',
  samantha_web: '1',
  web_platform: 'desktop',
  doubao_device_platform: 'desktop',
  client_platform: 'pc_client',
  pkg_type: 'release_version',
  runtime: 'web',
  runtime_version: '3.42.2',
  pc_version: CLIENT_VERSION,
  doubao_pc_version: CLIENT_VERSION,
  'use-olympus-account': '1',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
}

export class DoubaoAuthError extends Error {}

/** 每个账号一组稳定的网页标识（由这个账号自己的随机种子派生，账号之间不同） */
export function deviceIdsFor(seed) {
  const h = createHash('sha256').update(`doubao-dev:${seed}`).digest()
  return {
    web_id: '76' + [...h.subarray(0, 8)].map((b) => b % 10).join(''),
    tea_uuid: [...h.subarray(8, 16)].map((b) => b % 10).join('').padEnd(16, '7'),
  }
}

function apiUrl(base, seed) {
  return `${base}?${new URLSearchParams({ ...COMMON_PARAMS, ...deviceIdsFor(seed) })}`
}

/** 用户粘贴的可能是整行 "Cookie: a=b; c=d"，也可能带换行：规整成 "a=b; c=d" */
export function normalizeCookie(raw) {
  return String(raw || '').replace(/^\s*cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').replace(/\s*;\s*/g, '; ').replace(/;\s*$/, '').trim()
}

async function post(url, cookie, body, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Referer: 'https://www.doubao.com/chat/',
      Origin: 'https://www.doubao.com',
      'User-Agent': CLIENT_UA,
      'Agw-Js-Conv': 'str',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  try {
    const json = JSON.parse(text)
    if (json && typeof json === 'object') return json
  } catch {
    // 非 JSON
  }
  throw new Error(`豆包接口返回无法解析（HTTP ${res.status}）`)
}

/** 这个账号压根没有签到活动（不是 cookie 失效，也不是网络问题） */
export class DoubaoNoTaskError extends Error {
  constructor(message, detail) {
    super(message)
    this.code = 'DOUBAO_NO_TASK'
    this.detail = detail
  }
}

/** 领取回执要求客户端活动页签名：不伪造字段，也不要把「未确认」当成功 */
export class DoubaoManualActionError extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.code = 'DOUBAO_MANUAL_ACTION'
    this.detail = detail
  }
}

/**
 * 从任意一层活动数据里找带有 daily_checkin 状态对象（checked_in_today 为布尔）的任务。
 * L0NE-6/DoubaoWork-Daily 的 2026-12 实测形状是 data.tasks[].daily_checkin；
 * 旧版 dsh-model 只认 task_kind=daily_signin，可能把「有任务」误报成「无任务」。
 */
export function findDailyCheckinTasks(root) {
  const found = []
  const seen = new WeakSet()
  let budget = 4096
  const walk = (node, depth) => {
    if (depth > 12 || budget <= 0 || !node || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    budget -= 1
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    const daily = node.daily_checkin
    if (daily && typeof daily === 'object' && typeof daily.checked_in_today === 'boolean') {
      found.push(node)
    }
    for (const value of Object.values(node)) walk(value, depth + 1)
  }
  walk(root, 0)
  return found
}

function taskKinds(root) {
  const kinds = new Set()
  const seen = new WeakSet()
  let budget = 2048
  const walk = (node, depth) => {
    if (depth > 12 || budget <= 0 || !node || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    budget -= 1
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (typeof node.task_kind === 'string' && node.task_kind) kinds.add(node.task_kind)
    for (const value of Object.values(node)) walk(value, depth + 1)
  }
  walk(root, 0)
  return [...kinds]
}

function detailUrl(group) {
  return group === V3_GROUP ? DETAIL_URL : LEGACY_DETAIL_URL
}

function taskFromDetail(body) {
  const data = body?.data && typeof body.data === 'object' ? body.data : {}
  const tasks = findDailyCheckinTasks(data)
  if (!tasks.length) {
    throw new DoubaoNoTaskError('这个豆包账号没有「每日签到」任务', {
      kinds: taskKinds(data),
      taskCount: Array.isArray(data.tasks) ? data.tasks.length : 0,
    })
  }
  if (tasks.length > 1) {
    throw new Error('豆包返回了多个每日签到任务，无法确定领取对象，未提交领取')
  }
  return tasks[0]
}

/** 先 launch 找当前活动组；有活动组才查详情。 */
async function loadDailyTask(cookie, seed, { fetchImpl = globalThis.fetch } = {}) {
  const launch = await post(apiUrl(LAUNCH_URL, seed), cookie, {}, { fetchImpl })
  const launchCode = Number(launch.code)
  if (launchCode === LOGIN_INVALID) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效）')
  if (launchCode === NO_ACTIVITY) throw new DoubaoNoTaskError('当前没有豆包签到活动', { code: launchCode, stage: 'launch' })
  if (launchCode !== 0) {
    throw new Error(`豆包活动入口返回异常：${String(launch.msg ?? launch.message ?? '')}（code ${launchCode}）`)
  }
  const group = String(launch.data?.ug_campaign_info?.campaign_group_code || '').trim()
  if (!group) throw new DoubaoNoTaskError('当前没有豆包签到活动', { stage: 'launch' })
  const body = await post(apiUrl(detailUrl(group), seed), cookie, { campaign_group_code: group }, { fetchImpl })
  const code = Number(body.code)
  if (code === LOGIN_INVALID) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效）')
  if (code === NO_ACTIVITY) throw new DoubaoNoTaskError('豆包当前没有可领取的签到活动', { code, stage: 'detail' })
  if (code !== 0) throw new Error(`豆包任务面板返回异常：${String(body.msg ?? body.message ?? '')}（code ${code}）`)
  return { group, task: taskFromDetail(body), data: body.data ?? {} }
}

/** 签到状态（launch → detail）。Cookie 不对抛 DoubaoAuthError；没签到活动抛 DoubaoNoTaskError */
export async function doubaoStatus(cookie, seed, { fetchImpl = globalThis.fetch } = {}) {
  const { group, task, data } = await loadDailyTask(cookie, seed, { fetchImpl })
  const c = task.daily_checkin ?? {}
  return {
    checkedIn: c.checked_in_today === true,
    continuousDays: Number(c.continuous_days) || 0,
    rewardAmount: Number(c.reward?.reward_amount ?? c.reward_amount) || 0,
    totalAmount: Number(data.progress?.total_amount) || 0,
    group,
  }
}

/** 签到：先看今天签没签，没签才领；领取后必须回读详情确认 checked_in_today=true。 */
export async function doubaoCheckin(cookie, seed, {
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  confirmDelaysMs = DEFAULT_CONFIRM_DELAYS_MS,
} = {}) {
  const st = await doubaoStatus(cookie, seed, { fetchImpl })
  if (st.checkedIn) return { state: 'already' }
  const body = await post(apiUrl(CHECKIN_URL, seed), cookie, { scene: st.group || CAMPAIGN_GROUP }, { fetchImpl })
  const code = Number(body.code)
  if (code === LOGIN_INVALID) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效）')
  if (code === NO_ACTIVITY) {
    // 2026-12 实测：landing/checkin 可能要求活动页 SDK 现场生成的 biz_params。
    // 继续重试可能消耗当天资格，因此交给用户在豆包电脑版里手动点一次。
    throw new DoubaoManualActionError(
      '豆包要求活动页客户端签名，本次未确认到账；请手动打开豆包电脑版的活动页签到，不要反复重试。',
      { code, group: st.group },
    )
  }
  if (code !== 0) throw new Error(`豆包签到失败：${String(body.msg ?? body.message ?? '')}（code ${code}）`)
  const d = body.data ?? {}
  const biz = d.biz_error
  if (biz && Number(biz.code) !== 0) {
    throw new Error(`豆包签到回执业务错误：${String(biz.message ?? biz.msg ?? '')}（code ${biz.code}）`)
  }
  if (d.checked_in !== true && d.idempotent !== true) {
    throw new Error('豆包签到回执未确认 checked_in=true，暂不记成功')
  }
  const delays = Array.isArray(confirmDelaysMs) ? confirmDelaysMs : DEFAULT_CONFIRM_DELAYS_MS
  for (const delay of delays) {
    if (Number(delay) > 0) await sleep(Number(delay))
    try {
      const after = await doubaoStatus(cookie, seed, { fetchImpl })
      if (after.checkedIn) {
        const credit = after.rewardAmount || st.rewardAmount
        return {
          state: d.idempotent === true ? 'already' : 'signed',
          ...(credit ? { credit } : {}),
          continuousDays: after.continuousDays,
        }
      }
    } catch (error) {
      if (error instanceof DoubaoAuthError) throw error
      if (error instanceof DoubaoNoTaskError) break
      // 回读暂时失败继续按 0/2/4 秒重试；最后仍未确认就返回 pending，不记成功
    }
  }
  return { state: 'pending', message: '领取回执已提交，但详情尚未确认 checked_in_today=true；稍后只读回查，不重复领取。' }
}

export function createDoubaoProvider({
  log = () => {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  confirmDelaysMs = DEFAULT_CONFIRM_DELAYS_MS,
} = {}) {
  const platform = env.DOUBAO_PLATFORM || process.platform

  return {
    id: 'doubao',
    name: '豆包',
    short: '豆包',
    color: '#3a7afe',
    unit: '额度',
    timeZoneMode: 'fixed',
    timeZone: DOUBAO_TZ,
    loadAccounts: () => loadDoubaos(env),

    async account() {
      const doubaos = await loadDoubaos(env)
      if (!doubaos.length) {
        return { loggedIn: false, label: '未配置', detail: '运行 dsh-checkin-all set doubao "<完整 Cookie>"（或在面板里粘贴 / 从浏览器读）', code: 'DOUBAO_NOT_CONFIGURED' }
      }
      const names = doubaos.map(d => d.name || `#${d.id}`).join('、')
      // 顺手探一下有没有签到活动：工作版/飞书企业账号没有，
      // 提前说清楚，省得每天到点白试。
      let detail = `${doubaos.length} 个账号${names ? `（${names}）` : ''}`
      let noTask = false
      try {
        await doubaoStatus(doubaos[0].cookie, doubaos[0].seed, { fetchImpl })
      } catch (error) {
        if (error instanceof DoubaoNoTaskError) {
          noTask = true
          const kinds = error.detail?.kinds
          detail = `这个账号没有每日签到任务${kinds?.length ? `（现有：${kinds.join('/')}）` : ''}，换个人豆包账号`
        } else if (error instanceof DoubaoAuthError) {
          return { loggedIn: false, label: '登录已失效', detail: 'Cookie 过期了，重新登录豆包再复制', code: 'DOUBAO_AUTH' }
        }
      }
      return { loggedIn: true, label: noTask ? '已登录 · 无签到任务' : '已登录', detail, noTask, accounts: doubaos.length }
    },

    async needsLogin() {
      return !(await this.account()).loggedIn
    },

    async panel() {
      const doubaos = await loadDoubaos(env)
      const day = doubaos.length
      // 探一次真实状态：没有活动或今天已签，都不要假装「今天可领 +200」
      let noTask = false
      let checked = false
      let reward = 0
      let queryError = ''
      if (day) {
        try {
          const st = await doubaoStatus(doubaos[0].cookie, doubaos[0].seed, { fetchImpl })
          checked = st.checkedIn
          reward = st.rewardAmount
        } catch (error) {
          if (error instanceof DoubaoNoTaskError) noTask = true
          else queryError = error.message
        }
      }
      const status = !day ? 4 : noTask || queryError ? 4 : checked ? 3 : 2
      return {
        style: 'daily',
        days: [{ dayNo: 1, date: beijingDay(), points: checked ? reward : 0, bonusPoints: 0, status, isToday: true }],
        today: { dayNo: 1, date: beijingDay(), points: checked ? reward : 0, bonusPoints: 0, status, isToday: true },
        claimable: day > 0 && !noTask && !queryError && !checked,
        claimedDays: checked ? 1 : 0,
        totalPoints: 0,
        accounts: day,
        timeZone: DOUBAO_TZ,
        description: !day
          ? '未配置豆包 Cookie'
          : noTask
            ? '这个豆包账号没有「每日签到」任务（工作版/飞书企业账号没有这个玩法）'
            : queryError
              ? `签到状态查询失败：${queryError.slice(0, 100)}`
            : checked
              ? `今天已签到${reward ? `（${reward} 额度）` : ''}`
              : `已配置 ${day} 个豆包账号，今天可领取`,
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const doubaos = await loadDoubaos(env)
      if (!doubaos.length) {
        throw Object.assign(new Error('没有配置豆包 Cookie'), { code: 'DOUBAO_NOT_CONFIGURED' })
      }
      const day = beijingDay()
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: 'doubao', trigger, timeZone: DOUBAO_TZ,
          points: 0, day, message: `已配置 ${doubaos.length} 个豆包账号（干跑，不真签）`,
        }
      }
      let signed = 0
      let already = 0
      let noTask = 0
      let pending = 0
      let manual = 0
      let needsLogin = 0
      let points = 0
      const messages = []
      const perAccount = []
      for (const d of doubaos) {
        const label = d.name || `#${d.id}`
        const note = (ok, outcome, message, pts = 0) => {
          messages.push(`${label}：${message}`)
          perAccount.push({ key: `d:${d.id}`, label, ok, outcome, points: pts, message })
        }
        try {
          const r = await doubaoCheckin(d.cookie, d.seed, { fetchImpl, sleep, confirmDelaysMs })
          if (r.state === 'signed') { signed += 1; points += r.credit ?? 0; note(true, OUTCOME.CLAIMED, `+${r.credit ?? '?'} 额度`, r.credit ?? 0) }
          else if (r.state === 'already') { already += 1; note(true, OUTCOME.ALREADY, '今天已签') }
          else {
            pending += 1
            note(false, OUTCOME.NOT_YET, r.message || '领取回执已提交，等待详情确认；稍后重试')
          }
        } catch (error) {
          if (error instanceof DoubaoNoTaskError) {
            // 账号本身没有这个玩法：说清楚，不当成故障重试
            noTask += 1
            const kinds = error.detail?.kinds
            note(false, OUTCOME.NO_TASK, `${error.message}${kinds?.length ? `（这个账号现有任务：${kinds.join('/')}）` : ''}`)
          } else if (error instanceof DoubaoManualActionError || error.code === 'DOUBAO_MANUAL_ACTION') {
            manual += 1
            note(false, OUTCOME.TO_CLAIM, error.message)
          } else if (error instanceof DoubaoAuthError || error.code === 'DOUBAO_AUTH') {
            needsLogin += 1
            note(false, OUTCOME.NEEDS_LOGIN, error.message)
          } else {
            note(false, OUTCOME.FAILED, `失败（${error.message.slice(0, 160)}）`)
          }
        }
      }
      const ok = signed + already > 0 || noTask === doubaos.length
      const outcome = signed > 0 ? OUTCOME.CLAIMED
        : already > 0 ? OUTCOME.ALREADY
          : needsLogin > 0 ? OUTCOME.NEEDS_LOGIN
            : manual > 0 ? OUTCOME.TO_CLAIM
              : pending > 0 ? OUTCOME.NOT_YET
                : noTask > 0 ? OUTCOME.NO_TASK
                  : OUTCOME.FAILED
      const result = {
        ok, outcome, provider: 'doubao', trigger, timeZone: DOUBAO_TZ, points, day,
        noTask, consecutiveDays: undefined,
        accounts: doubaos.length,
        perAccount,
        message: `豆包：${messages.join('；')}`,
      }
      log(`dsh-checkin-all: [豆包] ${result.message}`)
      if (!ok) throw Object.assign(new Error(result.message), { code: 'DOUBAO_ALL_FAILED', result })
      return result
    },

    async loginStart() {
      throw Object.assign(new Error('豆包要在命令行 set doubao "<完整 Cookie>"，或在面板里添加 Cookie'), { code: 'DOUBAO_MANUAL_CONFIG' })
    },
  }
}

/** 从本机浏览器/豆包电脑版自动读 doubao.com 登录 Cookie（供面板「从本机读」用） */
export async function readLocalDoubaoCookie() {
  const logins = await findDoubaoLogins()
  if (!logins.length) return null
  const cookie = await readDoubaoCookie(logins[0])
  return { cookie, label: logins[0].label }
}

const beijingDay = beijingDayKey
