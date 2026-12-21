// lib/providers/zcode.js — ZCode 国内版 / 国际版限时套餐领取
//
// 这是本 fork 新增的适配器。协议和边界处理移植自 L0NE-6/ZCode-Daily（MIT）：
//   - 套餐来源同时读取 billing/preview 与 marketing/touch，任一失败不阻断另一来源
//   - 只领取当前时间窗内、优先级最高（或 ZCODE_PLAN_ID 指定）的套餐
//   - 领取前补报 app_launch / app_daily_active；可用 ZCODE_ACTIVATION=0 关闭
//   - 领取后把服务端确认的套餐写入 90 天台账；1003 视为本期已领取
//   - 3007 验证码 / 3001 设备校验不会自动求解，会明确要求用户处理
//
// 注意：ZCode 不是「每日积分签到」，而是领取活动期内的限时套餐；JWT 国内版与国际版不通用。

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { addAccount, listAccounts } from '../checkin-secrets.js'
import {
  appendZcodeClaim,
  claimMatchesPlan,
  findZcodeClaim,
  latestZcodeClaim,
  loadZcodeLedger,
  saveZcodeLedger,
  stableZcodeAccountHash,
} from '../zcode-ledger.js'
import { OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'

export const ZCODE_TZ = CHECKIN_TZ
export const ZCODE_ORIGIN = 'https://zcode.z.ai'
export const ZCODE_DEFAULT_APP_VERSION = '3.18.0'
export const ZCODE_MARKETING_MIN_APP_VERSION = '3.17.1'

const PREVIEW_PATH = '/api/v1/zcode-plan/billing/preview'
const CLAIM_PATH = '/api/v1/zcode-plan/billing/claim'
const EVENT_REPORT_PATH = '/api/v1/event/report'
const MARKETING_QUERY_PATH = '/api/v1/marketing/touch'
const MARKETING_ACTION_PATH = '/api/v1/marketing/touch/action'
const OAUTH_INIT_PATH = '/api/v1/oauth/cli/init'
const OAUTH_POLL_PATH = '/api/v1/oauth/cli/poll'
const REQUEST_TIMEOUT_MS = 20_000
const MARKETING_MAX_DEPTH = 12
const MARKETING_MAX_NODES = 4096
const MARKETING_MAX_DELIVERIES = 32
const MARKETING_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

export const ZCODE_REGIONS = {
  cn: {
    id: 'zcode',
    provider: 'bigmodel',
    name: 'ZCode 国内版',
    short: 'ZCode',
    label: '国内版',
    language: 'zh-CN',
    color: '#6f4bff',
  },
  intl: {
    id: 'zcode-intl',
    provider: 'zai',
    name: 'ZCode 国际版',
    short: 'ZCode 国际',
    label: '国际版',
    language: 'en-US',
    color: '#0d9488',
  },
}

export class ZcodeError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class ZcodeAuthError extends ZcodeError {
  constructor(message = 'ZCode 登录已过期，请重新运行 login zcode') {
    super('ZCODE_AUTH', message)
  }
}

// ── 基础工具 ────────────────────────────────────────────────

function stripBearer(value) {
  return String(value || '').trim().replace(/^Bearer\s+/i, '').trim()
}

export function decodeJwtPayload(token) {
  try {
    const part = stripBearer(token).split('.')[1]
    if (!part) return {}
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const payload = JSON.parse(json)
    return payload && typeof payload === 'object' ? payload : {}
  } catch {
    return {}
  }
}

function userIdFromAccount(account) {
  const explicit = String(account?.user_id || '').trim()
  if (explicit) return explicit
  const payload = decodeJwtPayload(account?.jwt)
  for (const key of ['user_id', 'userId', 'sub', 'uid', 'id']) {
    const value = payload[key]
    if ((typeof value === 'string' || typeof value === 'number') && String(value).trim()) {
      return String(value).trim()
    }
  }
  return ''
}

function deviceMidFallback(region, jwt) {
  // Only used when someone edited secrets.json by hand without a device_mid.
  // Normal CLI set / OAuth login always stores a random persistent UUID.
  const h = createHash('sha256').update(`zcode-device:${region}:${jwt}`).digest('hex')
  const variant = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function normalizeStoredAccount(raw, region) {
  if (!raw || typeof raw !== 'object') return null
  const jwt = stripBearer(raw.jwt || raw.token)
  if (!jwt) return null
  const user_id = userIdFromAccount({ ...raw, jwt })
  const device_mid = String(raw.device_mid || raw.deviceMid || '').trim() || deviceMidFallback(region, jwt)
  const name = String(raw.name || '').trim()
  return {
    id: raw.id === undefined || raw.id === null ? '' : String(raw.id),
    region,
    jwt,
    device_mid,
    ...(raw.captcha ? { captcha: String(raw.captcha).trim() } : {}),
    ...(user_id ? { user_id } : {}),
    ...(name ? { name } : {}),
    label: name || `#${raw.id || '?'} ${user_id ? user_id.slice(-8) : ''}`.trim(),
  }
}

function appVersion(env = process.env) {
  return String(env.ZCODE_APP_VERSION || env.CHECKIN_TRIO_ZCODE_APP_VERSION || '').trim()
    || ZCODE_DEFAULT_APP_VERSION
}

export function zcodePlatform(env = process.env, platform = process.platform, arch = process.arch) {
  const override = String(env.ZCODE_PLATFORM || '').trim()
  if (override) return override
  if (platform === 'win32') return 'win32-x64'
  if (platform === 'darwin') return /arm|aarch64/i.test(arch) ? 'darwin-arm64' : 'darwin-x64'
  return /arm|aarch64/i.test(arch) ? 'linux-arm64' : 'linux-x64'
}

function versionTuple(value) {
  const text = String(value || '').trim().toLowerCase().replace(/^v/, '').split('-')[0]
  if (!text) return null
  const parts = text.split('.')
  const numbers = []
  for (const part of parts.slice(0, 3)) {
    if (!/^\d+$/.test(part)) return null
    numbers.push(Number(part))
  }
  while (numbers.length < 3) numbers.push(0)
  return numbers
}

export function versionAtLeast(current, minimum) {
  const a = versionTuple(current)
  const b = versionTuple(minimum)
  if (!a || !b) return false
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

function epochSeconds(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null
}

function safeIdentifier(value, limit = 256) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > limit || /[\u0000-\u001f]/.test(text)) return ''
  return text
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function formatZcodeBeijing(seconds) {
  const n = epochSeconds(seconds)
  if (n === null) return '立即'
  return new Date((n + 8 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ')
}

function beijingNowSeconds(now = new Date()) {
  return Math.floor((now instanceof Date ? now.getTime() : Number(now)) / 1000)
}

function sameBeijingDay(timestamp, now = new Date()) {
  const ts = epochSeconds(timestamp)
  if (ts === null) return false
  return beijingDayKey(new Date(ts * 1000)) === beijingDayKey(now)
}

// ── 套餐解析 / 合并 ─────────────────────────────────────────

export function parseEntitlements(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const name = firstText(entry.show_name, entry.showName, entry.name)
    if (!name) continue
    out.push({
      name,
      unit: firstText(entry.unit_type, entry.unitType, entry.unit),
      grant: entry.grant_units ?? entry.grantUnits ?? entry.grant ?? 0,
      period: firstText(entry.period),
    })
  }
  return out
}

export function normalizeZcodePlan(raw, source, defaultPriority = 0, campaignIds = []) {
  if (!raw || typeof raw !== 'object') return null
  const plan_id = safeIdentifier(firstText(raw.plan_id, raw.planId))
  if (!plan_id) return null
  const rawPriority = Number(raw.priority)
  const priority = Number.isFinite(rawPriority) ? Math.trunc(rawPriority) : defaultPriority
  const campaigns = []
  for (const value of campaignIds || []) {
    const campaign = safeIdentifier(value)
    if (campaign && !campaigns.includes(campaign)) campaigns.push(campaign)
  }
  return {
    plan_id,
    name: firstText(raw.name) || plan_id,
    description: firstText(raw.description),
    priority,
    starts_at: epochSeconds(raw.starts_at ?? raw.startsAt),
    ends_at: epochSeconds(raw.ends_at ?? raw.endsAt),
    entitlements: parseEntitlements(raw.entitlements),
    sources: [source],
    campaign_ids: campaigns,
  }
}

export function parseBillingPlans(payload) {
  const raw = payload?.data && typeof payload.data === 'object' ? payload.data.plans : null
  if (!Array.isArray(raw)) return []
  const plans = []
  for (const item of raw) {
    const plan = normalizeZcodePlan(item, 'billing')
    if (plan) plans.push(plan)
  }
  return plans
}

function clonePlan(plan) {
  return {
    ...plan,
    entitlements: (plan.entitlements || []).map((entry) => ({ ...entry })),
    sources: [...(plan.sources || [])],
    campaign_ids: [...(plan.campaign_ids || [])],
  }
}

function mergePlanInto(existing, incoming) {
  if (!existing.name || existing.name === existing.plan_id) {
    existing.name = incoming.name || existing.name
  }
  if (!existing.description) existing.description = incoming.description || ''
  existing.priority = Math.max(existing.priority || 0, incoming.priority || 0)
  if (existing.starts_at === null && incoming.starts_at !== null) existing.starts_at = incoming.starts_at
  if (existing.ends_at === null && incoming.ends_at !== null) existing.ends_at = incoming.ends_at
  if (!(existing.entitlements || []).length && (incoming.entitlements || []).length) {
    existing.entitlements = incoming.entitlements.map((entry) => ({ ...entry }))
  }
  for (const source of incoming.sources || []) {
    if (!existing.sources.includes(source)) existing.sources.push(source)
  }
  for (const campaign of incoming.campaign_ids || []) {
    if (!existing.campaign_ids.includes(campaign)) existing.campaign_ids.push(campaign)
  }
}

export function mergePlanSources(...groups) {
  const plans = []
  const byId = new Map()
  for (const group of groups) {
    for (const raw of group || []) {
      if (!raw || typeof raw !== 'object') continue
      const planId = safeIdentifier(raw.plan_id)
      if (!planId) continue
      const incoming = {
        plan_id: planId,
        name: firstText(raw.name) || planId,
        description: firstText(raw.description),
        priority: Number.isFinite(Number(raw.priority)) ? Math.trunc(Number(raw.priority)) : 0,
        starts_at: epochSeconds(raw.starts_at),
        ends_at: epochSeconds(raw.ends_at),
        entitlements: parseEntitlements(raw.entitlements),
        sources: [...(raw.sources || [])],
        campaign_ids: [...(raw.campaign_ids || [])],
      }
      const existing = byId.get(planId)
      if (!existing) {
        byId.set(planId, incoming)
        plans.push(incoming)
      } else {
        mergePlanInto(existing, incoming)
      }
    }
  }
  return plans
}

function marketingPlanMetadata(raw, defaultPriority) {
  let plan = normalizeZcodePlan(raw, 'marketing', defaultPriority)
  if (!plan && raw && typeof raw === 'object') {
    plan = normalizeZcodePlan(raw.zcode_plan, 'marketing', defaultPriority)
  }
  return plan
}

function walkMarketingDelivery(delivery) {
  const metadata = new Map()
  const actionPlanIds = []
  const seen = new WeakSet()
  let budget = MARKETING_MAX_NODES
  const deliveryPriority = Number.isFinite(Number(delivery?.priority)) ? Math.trunc(Number(delivery.priority)) : 0

  const rememberPlan = (plan) => {
    if (!plan) return
    const existing = metadata.get(plan.plan_id)
    if (!existing) metadata.set(plan.plan_id, plan)
    else mergePlanInto(existing, plan)
  }

  const walk = (node, depth) => {
    if (depth > MARKETING_MAX_DEPTH || budget <= 0 || node === null || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    budget -= 1
    if (Array.isArray(node)) {
      for (const value of node) walk(value, depth + 1)
      return
    }
    rememberPlan(marketingPlanMetadata(node, deliveryPriority))
    if (node.zcode_plan && typeof node.zcode_plan === 'object') {
      rememberPlan(normalizeZcodePlan(node.zcode_plan, 'marketing', deliveryPriority))
    }
    const action = node.action
    if (action && typeof action === 'object' && action.type === 'claim_zcode_plan' && action.args && typeof action.args === 'object') {
      const planId = safeIdentifier(action.args.plan_id)
      if (planId && !actionPlanIds.includes(planId)) actionPlanIds.push(planId)
    }
    for (const value of Object.values(node)) walk(value, depth + 1)
  }

  walk(delivery, 0)
  const campaignId = safeIdentifier(delivery?.campaign_id)
  const found = []
  for (const planId of actionPlanIds) {
    let plan = metadata.get(planId)
    if (plan) plan = clonePlan(plan)
    else {
      plan = {
        plan_id: planId,
        name: planId,
        description: '',
        priority: deliveryPriority,
        starts_at: null,
        ends_at: null,
        entitlements: [],
        sources: ['marketing'],
        campaign_ids: [],
      }
    }
    if (campaignId && !plan.campaign_ids.includes(campaignId)) plan.campaign_ids.push(campaignId)
    found.push(plan)
  }
  return found
}

export function parseMarketingPlans(payload) {
  const data = payload && typeof payload === 'object' ? payload.data : null
  const deliveries = data && typeof data === 'object' ? data.deliveries : null
  if (!Array.isArray(deliveries)) return { plans: [], error: '营销套餐查询失败：上游未返回有效活动列表' }
  if (deliveries.length > MARKETING_MAX_DELIVERIES) {
    return { plans: [], error: `营销套餐查询失败：活动列表超过上限 ${MARKETING_MAX_DELIVERIES}` }
  }
  const plans = []
  for (const delivery of deliveries) {
    if (delivery && typeof delivery === 'object') plans.push(...walkMarketingDelivery(delivery))
  }
  return { plans: mergePlanSources(plans), error: '' }
}

export function planWindowState(plan, now = new Date()) {
  const nowTs = beijingNowSeconds(now)
  const startsAt = epochSeconds(plan?.starts_at)
  const endsAt = epochSeconds(plan?.ends_at)
  if (startsAt !== null && nowTs < startsAt) return 'future'
  if (endsAt !== null && nowTs >= endsAt) return 'expired'
  return 'active'
}

function bestPriority(plans) {
  let best = null
  for (const plan of plans) {
    if (best === null || (plan.priority || 0) > (best.priority || 0)) best = plan
  }
  return best
}

export function chooseZcodePlan(plans, now = new Date(), wantedId = '') {
  const wanted = safeIdentifier(String(wantedId || '').trim())
  const candidates = wanted ? (plans || []).filter((plan) => plan.plan_id === wanted) : (plans || [])
  if (!candidates.length) {
    return { state: wanted ? 'missing' : 'none', plan: null, message: wanted ? `指定的 ZCODE_PLAN_ID 不在当前列表里：${wanted}` : '当前没有可领取的套餐' }
  }
  const active = candidates.filter((plan) => planWindowState(plan, now) === 'active')
  if (active.length) return { state: 'active', plan: bestPriority(active) }
  const future = candidates
    .filter((plan) => planWindowState(plan, now) === 'future')
    .sort((a, b) => (a.starts_at ?? Infinity) - (b.starts_at ?? Infinity))
  if (future.length) return { state: 'future', plan: future[0] }
  const expired = candidates.filter((plan) => planWindowState(plan, now) === 'expired')
  if (expired.length) return { state: 'expired', plan: bestPriority(expired) }
  return { state: 'none', plan: null }
}

export function describeZcodePlan(plan) {
  let text = plan.name || plan.plan_id
  if ((plan.entitlements || []).length) {
    const parts = plan.entitlements.map((entry) => {
      const period = entry.period === 'daily' ? '每日' : '一次性'
      return `${entry.name} ${entry.grant ?? 0}${entry.unit || ''}（${period}）`
    })
    text += `：${parts.join('，')}`
  }
  return text
}

// ── HTTP 请求 / 套餐来源 ────────────────────────────────────

async function request(fetchImpl, url, {
  method = 'GET', headers = {}, body, timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { Accept: 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new ZcodeError('ZCODE_NETWORK', `请求 zcode.z.ai 失败：${error.message}`)
  }
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { status: response.status, json, text }
}

function responseCode(payload) {
  if (!payload || typeof payload !== 'object' || payload.code === null || payload.code === undefined || payload.code === '') return null
  const n = Number(payload.code)
  return Number.isFinite(n) ? n : null
}

function payloadError(payload, status) {
  return firstText(payload?.msg, payload?.message) || `HTTP ${status}`
}

function authHeaders(account) {
  return {
    Authorization: `Bearer ${account.jwt}`,
    ...(account.device_mid ? { 'X-Device-Mid': account.device_mid } : {}),
  }
}

function marketingHeaders(account, env) {
  return {
    ...authHeaders(account),
    'X-Client-Language': ZCODE_REGIONS[account.region]?.language || 'zh-CN',
    'X-ZCode-App-Version': appVersion(env),
  }
}

export async function queryBillingPlans(account, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const query = new URLSearchParams({ app_version: appVersion(env), platform: zcodePlatform(env) })
  let res
  try {
    res = await request(fetchImpl, `${ZCODE_ORIGIN}${PREVIEW_PATH}?${query}`, { headers: authHeaders(account) })
  } catch (error) {
    return { ok: false, plans: [], error: error.message }
  }
  if (res.status === 401 || res.status === 403) throw new ZcodeAuthError('ZCode 登录已过期（套餐预览返回 HTTP ' + res.status + '）')
  if (res.status === 404) return { ok: false, plans: [], error: '套餐预览接口尚未部署（活动未上线）' }
  if (res.status !== 200) return { ok: false, plans: [], error: `套餐预览查询失败：${payloadError(res.json, res.status)}` }
  if (!res.json || typeof res.json !== 'object') return { ok: false, plans: [], error: '套餐预览查询失败：上游响应不是 JSON 对象' }
  const code = responseCode(res.json)
  if ((code !== null && code !== 0) || res.json.success === false) {
    return { ok: false, plans: [], error: `套餐预览查询失败：${payloadError(res.json, res.status)}` }
  }
  return { ok: true, plans: parseBillingPlans(res.json), error: '' }
}

export async function queryMarketingPlans(account, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const version = appVersion(env)
  if (!versionAtLeast(version, ZCODE_MARKETING_MIN_APP_VERSION)) {
    return {
      ok: false,
      plans: [],
      skipped: true,
      error: `营销套餐查询跳过：ZCODE_APP_VERSION=${version} 低于最低版本 ${ZCODE_MARKETING_MIN_APP_VERSION}`,
    }
  }
  let res
  try {
    res = await request(fetchImpl, `${ZCODE_ORIGIN}${MARKETING_QUERY_PATH}?seq=0`, {
      headers: marketingHeaders(account, env),
      timeoutMs: 15_000,
    })
  } catch (error) {
    return { ok: false, plans: [], error: `营销套餐查询失败：${error.message}` }
  }
  if (res.status === 401 || res.status === 403) throw new ZcodeAuthError('ZCode 登录已过期（营销查询返回 HTTP ' + res.status + '）')
  if (res.status === 404) return { ok: true, plans: [], deployed: false, delivery_count: 0, error: '' }
  if (Buffer.byteLength(res.text || '', 'utf8') > MARKETING_MAX_RESPONSE_BYTES) {
    return { ok: false, plans: [], error: '营销套餐查询失败：响应超过大小上限' }
  }
  if (!res.json || typeof res.json !== 'object') return { ok: false, plans: [], error: '营销套餐查询失败：上游响应不是 JSON 对象' }
  const code = responseCode(res.json)
  if (res.status !== 200 || (code !== null && code !== 0) || res.json.success === false) {
    return { ok: false, plans: [], error: `营销套餐查询失败：${payloadError(res.json, res.status)}` }
  }
  const parsed = parseMarketingPlans(res.json)
  if (parsed.error) return { ok: false, plans: [], error: parsed.error }
  const deliveries = res.json.data?.deliveries
  return {
    ok: true,
    plans: parsed.plans,
    deployed: true,
    delivery_count: Array.isArray(deliveries) ? deliveries.length : 0,
    error: '',
  }
}

function sourceWarning(...sources) {
  const failures = []
  const skipped = []
  for (const [label, result] of sources) {
    if (result.ok) continue
    const item = `${label}: ${result.error || '未知错误'}`
    if (result.skipped) skipped.push(item)
    else failures.push(item)
  }
  const parts = []
  if (failures.length) parts.push(`部分来源失败: ${failures.join('；')}`)
  if (skipped.length) parts.push(`来源未查询: ${skipped.join('；')}`)
  return parts.length ? `；${parts.join('；')}` : ''
}

// ── 领取 / 回执 / 激活事件 ─────────────────────────────────

async function confirmMarketingClaim(account, plan, { env, fetchImpl }) {
  const campaignIds = []
  for (const value of plan?.campaign_ids || []) {
    const id = safeIdentifier(value)
    if (id && !campaignIds.includes(id)) campaignIds.push(id)
  }
  if (!campaignIds.length) return { total: 0, confirmed: 0, errors: [], note: '' }
  const errors = []
  let confirmed = 0
  for (const campaignId of campaignIds) {
    try {
      const res = await request(fetchImpl, `${ZCODE_ORIGIN}${MARKETING_ACTION_PATH}`, {
        method: 'POST',
        headers: { ...marketingHeaders(account, env), 'Content-Type': 'application/json' },
        body: { campaign_id: campaignId, action_type: 'confirm' },
        timeoutMs: 15_000,
      })
      const code = responseCode(res.json)
      if (res.status >= 200 && res.status < 300 && (code === null || code === 0) && res.json?.success !== false) {
        confirmed += 1
      } else {
        errors.push(`${campaignId}: ${payloadError(res.json, res.status)}`)
      }
    } catch (error) {
      errors.push(`${campaignId}: ${error.message}`)
    }
  }
  const total = campaignIds.length
  if (errors.length) {
    return {
      total,
      confirmed,
      errors,
      note: confirmed
        ? `；营销回执部分成功（${confirmed}/${total}）: ${errors.join('；')}`
        : `；营销回执失败: ${errors.join('；')}`,
    }
  }
  return { total, confirmed, errors, note: `；营销回执已确认（${confirmed}/${total}）` }
}

function osCategory(platform = process.platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  return 'linux'
}

function activationBody(event, account, env) {
  let timezone = 'unknown'
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown' } catch { /* ignore */ }
  return {
    event_id: randomUUID(),
    client_timezone: timezone,
    client_language: ZCODE_REGIONS[account.region]?.language || 'zh-CN',
    element_name: event,
    event_region: 'app',
    event_type: 'view',
    event_text: '',
    event_extra_detail: {},
    user_id: account.user_id,
    screen_resolution: '2560x1440',
    app_version: appVersion(env),
    device_os_category: osCategory(),
    device_os_version: '',
    device_mid: account.device_mid,
    source_page: '',
    source_element: '{}',
  }
}

async function reportActivation(account, { env, fetchImpl, log = () => {} }) {
  if (String(env.ZCODE_ACTIVATION ?? '1').trim() === '0') return { ok: false, disabled: true }
  if (!account.user_id) return { ok: false, skipped: true, reason: '缺少用户标识' }
  const errors = []
  for (const event of ['app_launch', 'app_daily_active']) {
    try {
      const res = await request(fetchImpl, `${ZCODE_ORIGIN}${EVENT_REPORT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: activationBody(event, account, env),
        timeoutMs: 10_000,
      })
      const code = responseCode(res.json)
      if (res.status !== 200 || (code !== null && code !== 0)) {
        errors.push(`${event}: ${payloadError(res.json, res.status)}`)
      }
    } catch (error) {
      errors.push(`${event}: ${error.message}`)
    }
  }
  if (errors.length) {
    log(`checkin-trio: [ZCode] 激活事件未上报（不阻断领取）：${errors.join('；')}`)
    return { ok: false, errors }
  }
  return { ok: true }
}

async function claimZcodePlan(account, planId, { env, fetchImpl }) {
  const headers = {
    ...authHeaders(account),
    'Content-Type': 'application/json',
    'X-ZCode-App-Version': appVersion(env),
    'X-Platform': zcodePlatform(env),
  }
  if (account.captcha) headers['X-Aliyun-Captcha-Verify-Param'] = account.captcha
  return request(fetchImpl, `${ZCODE_ORIGIN}${CLAIM_PATH}`, {
    method: 'POST',
    headers,
    body: { plan_id: planId },
  })
}

function claimStatusMessage(claim, now = new Date()) {
  const planId = claim.plan_id
  const expiry = epochSeconds(claim.expiry)
  const prefix = sameBeijingDay(claim.claimed_at, now)
    ? `今日已领取：${planId}`
    : `当前无新套餐；最近已领取：${planId}`
  return expiry ? `${prefix}（有效期至 ${formatZcodeBeijing(expiry)}）` : prefix
}

async function saveClaimResult(env, now, { accountHash, region, plan, result }) {
  const ledger = await loadZcodeLedger(env, now)
  const next = appendZcodeClaim(ledger, { account: accountHash, region, plan, result, now })
  try {
    await saveZcodeLedger(next, env, now)
    return ''
  } catch (error) {
    return `；本地领取台账保存失败: ${error.message}`
  }
}

/**
 * 执行一个账号的官方领取流程。返回统一 outcome，不直接写签到历史。
 * 只在服务端明确确认（code=0 + plan 对象，或 code=1003）后才返回 claimed / already_claimed。
 */
export async function runZcodeAccount(account, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  log = () => {},
} = {}) {
  const current = now()
  const region = account.region === 'intl' ? 'intl' : 'cn'
  const accountHash = stableZcodeAccountHash(account, region)
  const wanted = String(env.ZCODE_PLAN_ID || env.CHECKIN_TRIO_ZCODE_PLAN_ID || '').trim()
  const ledger = await loadZcodeLedger(env, current)

  const billing = await queryBillingPlans(account, { env, fetchImpl })
  const marketing = await queryMarketingPlans(account, { env, fetchImpl })
  const warning = sourceWarning(['billing', billing], ['marketing', marketing])
  const plans = mergePlanSources(billing.plans, marketing.plans)

  if (!plans.length) {
    const prior = latestZcodeClaim(ledger, accountHash, region, current, wanted)
    if (prior) {
      return { ok: true, outcome: OUTCOME.ALREADY, plan_id: prior.plan_id, message: `${claimStatusMessage(prior, current)}${warning}` }
    }
    if (!billing.ok && !marketing.ok) {
      return { ok: false, outcome: OUTCOME.FAILED, message: `套餐来源查询失败${warning}` }
    }
    return { ok: true, outcome: OUTCOME.NO_TASK, message: `当前没有可领取的 ZCode 套餐${warning}` }
  }

  const choice = chooseZcodePlan(plans, current, wanted)
  if (choice.state === 'missing' || choice.state === 'none') {
    const prior = latestZcodeClaim(ledger, accountHash, region, current, wanted)
    if (prior) {
      return { ok: true, outcome: OUTCOME.ALREADY, plan_id: prior.plan_id, message: `${claimStatusMessage(prior, current)}${warning}` }
    }
    if (choice.state === 'missing') {
      return { ok: true, outcome: OUTCOME.NO_TASK, message: `${choice.message}${warning}` }
    }
    return { ok: true, outcome: OUTCOME.NO_TASK, message: `当前没有可领取的 ZCode 套餐${warning}` }
  }

  const target = choice.plan
  const prior = findZcodeClaim(ledger, accountHash, region, target, current)
  if (prior) {
    return { ok: true, outcome: OUTCOME.ALREADY, plan_id: target.plan_id, message: `${claimStatusMessage(prior, current)}${warning}` }
  }
  if (choice.state === 'future') {
    return {
      ok: true,
      outcome: OUTCOME.NOT_YET,
      plan_id: target.plan_id,
      message: `活动窗口未开启：${target.name}（北京时间 ${formatZcodeBeijing(target.starts_at)} 开启）${warning}`,
    }
  }
  if (choice.state === 'expired') {
    return {
      ok: true,
      outcome: OUTCOME.NO_TASK,
      plan_id: target.plan_id,
      message: `活动已结束：${target.name}（北京时间 ${formatZcodeBeijing(target.ends_at)} 结束）${warning}`,
    }
  }

  await reportActivation(account, { env, fetchImpl, log })
  log(`checkin-trio: [ZCode] 目标套餐：${describeZcodePlan(target)}（来源：${(target.sources || []).join('/') || 'unknown'}）`)

  const claimRes = await claimZcodePlan(account, target.plan_id, { env, fetchImpl })
  if (claimRes.status === 401 || claimRes.status === 403) {
    throw new ZcodeAuthError('ZCode 登录已过期（领取返回 HTTP ' + claimRes.status + '）')
  }
  const body = claimRes.json && typeof claimRes.json === 'object' ? claimRes.json : {}
  const code = responseCode(body)

  if (claimRes.status === 200 && code === 0 && body.data && typeof body.data.plan === 'object' && body.data.plan !== null) {
    const result = body.data.plan
    const saveNote = await saveClaimResult(env, current, { accountHash, region, plan: target, result })
    const confirm = await confirmMarketingClaim(account, target, { env, fetchImpl })
    const starts = epochSeconds(result.starts_at ?? result.startsAt) ?? target.starts_at
    const ends = epochSeconds(result.ends_at ?? result.endsAt) ?? target.ends_at
    const window = `${formatZcodeBeijing(starts)} ~ ${formatZcodeBeijing(ends)}`
    return {
      ok: true,
      outcome: OUTCOME.CLAIMED,
      plan_id: target.plan_id,
      ...(ends ? { expiry: ends } : {}),
      message: `领取成功：${describeZcodePlan(target)}（${window}）${saveNote}${confirm.note}${warning}`,
    }
  }

  if (code === 1003) {
    const saveNote = await saveClaimResult(env, current, { accountHash, region, plan: target, result: {} })
    const confirm = await confirmMarketingClaim(account, target, { env, fetchImpl })
    return {
      ok: true,
      outcome: OUTCOME.ALREADY,
      plan_id: target.plan_id,
      message: `该账号已领取过这一期${saveNote}${confirm.note}${warning}`,
    }
  }
  if (code === 1005) {
    const ends = body.data?.plan?.ends_at ?? body.data?.plan?.endsAt
    return {
      ok: false,
      outcome: OUTCOME.NOT_YET,
      plan_id: target.plan_id,
      message: `本轮未领到${ends ? `（下轮重试不早于北京时间 ${formatZcodeBeijing(ends)}）` : ''}：${payloadError(body, claimRes.status)}${warning}`,
    }
  }
  if (code === 3007) {
    return {
      ok: false,
      outcome: OUTCOME.NEEDS_LOGIN,
      plan_id: target.plan_id,
      message: '需要阿里云验证码参数：从浏览器抓一次 claim 请求的 X-Aliyun-Captcha-Verify-Param，按 "jwt|device_mid|captcha" 重新 set zcode；未自动求解验证码。',
    }
  }
  if (code === 3001) {
    return {
      ok: false,
      outcome: OUTCOME.NEEDS_LOGIN,
      plan_id: target.plan_id,
      message: '设备校验未通过：检查 device_mid 与应用版本（ZCODE_APP_VERSION）；若带验证码，确认参数未过期。',
    }
  }
  if (code === 0) {
    return {
      ok: false,
      outcome: OUTCOME.FAILED,
      plan_id: target.plan_id,
      message: `领取回执缺少套餐对象，暂未确认到账（HTTP ${claimRes.status}）${warning}`,
    }
  }
  return {
    ok: false,
    outcome: OUTCOME.FAILED,
    plan_id: target.plan_id,
    message: `领取未成功：${payloadError(body, claimRes.status)}（code=${code ?? '?'}）${warning}`,
  }
}

// ── OAuth 网页授权（CLI device flow）────────────────────────

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function applyZcodeInterstitial(region, authorizeUrl, version = ZCODE_DEFAULT_APP_VERSION) {
  const param = region === 'cn' ? 'redirect' : 'redirect_uri'
  const target = encodeRfc3986(
    `${ZCODE_ORIGIN}/app/oauth/login?redirect=zcode%3A%2F%2Foauth%2Fcallback&app_version=${version}`,
  )
  const hashAt = authorizeUrl.indexOf('#')
  const head = hashAt >= 0 ? authorizeUrl.slice(0, hashAt) : authorizeUrl
  const fragment = hashAt >= 0 ? authorizeUrl.slice(hashAt) : ''
  const qAt = head.indexOf('?')
  if (qAt < 0) return authorizeUrl
  const path = head.slice(0, qAt)
  const query = head.slice(qAt + 1)
  const prefix = `${param}=`
  const parts = []
  let replaced = false
  for (const segment of query.split('&').filter(Boolean)) {
    if (segment.startsWith(prefix)) {
      if (!replaced) {
        parts.push(prefix + target)
        replaced = true
      }
    } else parts.push(segment)
  }
  return `${path}?${parts.join('&')}${fragment}`
}

export function createZcodeProvider({
  log = () => {},
  env = process.env,
  region = 'cn',
  opener = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const regionKey = region === 'intl' ? 'intl' : 'cn'
  const info = ZCODE_REGIONS[regionKey]
  const providerId = info.id
  let pending = null

  const loadAccounts = async () => {
    const all = await listAccounts('zcode', env)
    return all
      .filter((a) => (a?.region === 'intl' ? 'intl' : 'cn') === regionKey)
      .map((a) => normalizeStoredAccount(a, regionKey))
      .filter(Boolean)
  }

  const tokenExpired = (account) => {
    const exp = Number(decodeJwtPayload(account.jwt).exp)
    return Number.isFinite(exp) && exp > 0 && exp <= beijingNowSeconds(now())
  }

  return {
    id: providerId,
    name: info.name,
    short: info.short,
    color: info.color,
    unit: '套餐',
    timeZoneMode: 'fixed',
    timeZone: ZCODE_TZ,
    loadAccounts,

    async account() {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        return {
          loggedIn: false,
          label: '未配置',
          detail: `运行 dsh-checkin-all login ${providerId}，或 set ${providerId} <jwt>`,
          code: 'ZCODE_NOT_CONFIGURED',
        }
      }
      const valid = accounts.filter((a) => !tokenExpired(a))
      if (!valid.length) {
        return {
          loggedIn: false,
          label: '登录已过期',
          detail: `JWT 已过期，运行 dsh-checkin-all login ${providerId} 重新授权`,
          code: 'ZCODE_AUTH',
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
      const day = beijingDayKey(now())
      const blank = (status, description) => ({
        style: 'daily',
        days: [{ dayNo: 1, date: day, points: 0, bonusPoints: 0, status, isToday: true }],
        today: { dayNo: 1, date: day, points: 0, bonusPoints: 0, status, isToday: true },
        claimable: status === 2,
        claimedDays: status === 3 ? 1 : 0,
        totalPoints: 0,
        timeZone: ZCODE_TZ,
        description,
      })
      const accounts = (await loadAccounts()).filter((a) => !tokenExpired(a))
      if (!accounts.length) return blank(4, `未配置 ${info.name} 登录凭据`)
      const first = accounts[0]
      try {
        const billing = await queryBillingPlans(first, { env, fetchImpl })
        const marketing = await queryMarketingPlans(first, { env, fetchImpl })
        const warning = sourceWarning(['billing', billing], ['marketing', marketing])
        const plans = mergePlanSources(billing.plans, marketing.plans)
        if (!plans.length) {
          if (!billing.ok && !marketing.ok) return blank(4, `查询失败${warning}`)
          return blank(4, `当前没有可领取的套餐${warning}`)
        }
        const wanted = String(env.ZCODE_PLAN_ID || env.CHECKIN_TRIO_ZCODE_PLAN_ID || '').trim()
        const choice = chooseZcodePlan(plans, now(), wanted)
        if (choice.state === 'active' && choice.plan) {
          const ledger = await loadZcodeLedger(env, now())
          const hash = stableZcodeAccountHash(first, regionKey)
          const already = findZcodeClaim(ledger, hash, regionKey, choice.plan, now())
          const end = choice.plan.ends_at ? `，至 ${formatZcodeBeijing(choice.plan.ends_at)}` : ''
          return {
            ...blank(already ? 3 : 2, already ? '本期已领取' : `可领取：${describeZcodePlan(choice.plan)}${end}${warning}`),
            accounts: accounts.length,
          }
        }
        if (choice.state === 'future' && choice.plan) {
          return blank(1, `活动未开始：${choice.plan.name}（北京时间 ${formatZcodeBeijing(choice.plan.starts_at)} 开启）${warning}`)
        }
        if (choice.state === 'expired' && choice.plan) {
          return blank(4, `套餐活动已结束：${choice.plan.name}${warning}`)
        }
        return blank(4, `当前没有可领取的套餐${warning}`)
      } catch (error) {
        return blank(4, error instanceof ZcodeAuthError ? error.message : `查询失败：${error.message}`)
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const accounts = await loadAccounts()
      if (!accounts.length) {
        throw new ZcodeError('ZCODE_NOT_CONFIGURED', `${info.short} 还没配置：运行 dsh-checkin-all login ${providerId}，或 set ${providerId} <jwt>`)
      }
      const day = beijingDayKey(now())
      if (dryRun) {
        return {
          ok: true,
          outcome: OUTCOME.DRY,
          provider: providerId,
          trigger,
          timeZone: ZCODE_TZ,
          points: 0,
          day,
          message: `${accounts.length} 个 ${info.short} 账号（干跑：未请求套餐接口，未领取）`,
        }
      }

      const counts = { claimed: 0, already: 0, notYet: 0, noTask: 0, needsLogin: 0, failed: 0 }
      const messages = []
      const perAccount = []
      for (const account of accounts) {
        const accountHash = stableZcodeAccountHash(account, regionKey)
        const key = `z:${regionKey}:${accountHash.slice(0, 16)}`
        const note = (result) => {
          const outcome = result.outcome || OUTCOME.FAILED
          perAccount.push({
            key,
            label: account.label,
            ok: Boolean(result.ok),
            outcome,
            points: 0,
            message: result.message || '',
          })
          messages.push(`${account.label}：${result.message}`)
          if (outcome === OUTCOME.CLAIMED) counts.claimed += 1
          else if (outcome === OUTCOME.ALREADY) counts.already += 1
          else if (outcome === OUTCOME.NOT_YET) counts.notYet += 1
          else if (outcome === OUTCOME.NO_TASK) counts.noTask += 1
          else if (outcome === OUTCOME.NEEDS_LOGIN) counts.needsLogin += 1
          else counts.failed += 1
        }
        try {
          note(await runZcodeAccount(account, { env, fetchImpl, now, log }))
        } catch (error) {
          if (error instanceof ZcodeAuthError || error.code === 'ZCODE_AUTH') {
            note({ ok: false, outcome: OUTCOME.NEEDS_LOGIN, message: error.message })
          } else {
            note({ ok: false, outcome: OUTCOME.FAILED, message: `失败（${error.message.slice(0, 160)}）` })
          }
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
        ok,
        outcome,
        provider: providerId,
        trigger,
        timeZone: ZCODE_TZ,
        points: 0,
        day,
        accounts: accounts.length,
        perAccount,
        message: `${info.short}：${messages.join('；')}`,
      }
      log(`checkin-trio: [${info.short}] ${result.message}`)
      return result
    },

    async loginStart() {
      const pollToken = randomBytes(32).toString('hex')
      const res = await request(fetchImpl, `${ZCODE_ORIGIN}${OAUTH_INIT_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${pollToken}`, 'content-type': 'application/json' },
        body: { provider: info.provider },
      })
      const code = responseCode(res.json)
      if ((code !== null && code !== 0) || !res.json || typeof res.json !== 'object') {
        throw new ZcodeError('ZCODE_LOGIN_INIT', `发起 ZCode 登录失败：${payloadError(res.json, res.status)}`)
      }
      const data = res.json.data || {}
      const flowId = firstText(data.flow_id)
      const authorizeUrl = firstText(data.authorize_url)
      if (!flowId || !authorizeUrl) throw new ZcodeError('ZCODE_LOGIN_INIT', '发起 ZCode 登录失败：响应缺少 flow_id / authorize_url')
      const authUrl = applyZcodeInterstitial(regionKey, authorizeUrl, appVersion(env))
      const pollInterval = Number(data.poll_interval_sec)
      const intervalMs = Number.isFinite(pollInterval) && pollInterval > 0 ? Math.max(1000, pollInterval * 1000) : 2000
      const expiresAt = Number(data.expires_at)
      const nowMs = now().getTime()
      const expiresInSec = Number.isFinite(expiresAt) && expiresAt * 1000 > nowMs
        ? Math.max(30, Math.min(600, Math.floor(expiresAt - nowMs / 1000)))
        : 300
      let opened = false
      try {
        const open = opener || (await import('./codearts-login.js')).openBrowser
        opened = Boolean(open(authUrl))
      } catch { /* CLI 仍会打印授权地址 */ }
      pending = {
        pollToken,
        flowId,
        authUrl,
        intervalMs,
        expiresInSec,
        abort: false,
      }
      return {
        userCode: '',
        verificationUri: authUrl,
        verificationUriComplete: authUrl,
        expiresInSec,
        opened,
        provider: info.name,
      }
    },

    async loginWait({ timeoutMs = 300_000 } = {}) {
      if (!pending) throw new ZcodeError('ZCODE_NO_PENDING_LOGIN', `没有正在进行的 ${info.short} 登录，先运行 login ${providerId}`)
      const current = pending
      pending = null
      const deadline = Date.now() + Math.max(1000, Math.min(timeoutMs, current.expiresInSec * 1000))
      while (Date.now() < deadline) {
        await sleep(current.intervalMs)
        if (current.abort) throw new ZcodeError('ZCODE_LOGIN_CANCELLED', '已取消 ZCode 登录')
        let res
        try {
          res = await request(fetchImpl, `${ZCODE_ORIGIN}${OAUTH_POLL_PATH}/${encodeURIComponent(current.flowId)}`, {
            headers: { authorization: `Bearer ${current.pollToken}` },
            timeoutMs: 15_000,
          })
        } catch {
          continue
        }
        if (res.status >= 500 || res.status === 408 || res.status === 429) continue
        const code = responseCode(res.json)
        if ((code !== null && code !== 0) || res.status >= 400) {
          throw new ZcodeError('ZCODE_LOGIN_POLL', `轮询 ZCode 授权被拒：${payloadError(res.json, res.status)}`)
        }
        const data = res.json?.data
        if (!data || typeof data !== 'object') continue
        if (data.status === 'failed') throw new ZcodeError('ZCODE_LOGIN_FAILED', 'ZCode 授权被拒绝或已失效，请重新运行登录')
        if (data.status !== 'ready') continue
        const jwt = firstText(data.token)
        if (!jwt) throw new ZcodeError('ZCODE_LOGIN_BAD_RESPONSE', 'ZCode 授权响应缺少套餐 token')
        const payload = decodeJwtPayload(jwt)
        const userId = firstText(data.user?.user_id, data.user?.userId, data.user_id, payload.user_id, payload.sub)
        const deviceMid = randomUUID()
        const entry = {
          region: regionKey,
          jwt,
          device_mid: deviceMid,
          ...(userId ? { user_id: userId } : {}),
        }
        const existing = (await listAccounts('zcode', env)).find((a) =>
          (a?.region === 'intl' ? 'intl' : 'cn') === regionKey
          && ((userId && String(a.user_id || '') === userId) || String(a.jwt || '') === jwt))
        const saved = await addAccount('zcode', { ...entry, ...(existing?.id ? { id: existing.id } : {}) }, env)
        log(`checkin-trio: [${info.short}] 登录成功，凭据已保存（账号 #${saved.id}）`)
        return { ok: true, userCode: '', account: userId || `#${saved.id}`, provider: info.name }
      }
      throw new ZcodeError('ZCODE_LOGIN_TIMEOUT', 'ZCode 登录超时，请重新运行登录命令')
    },

    cancelLogin() {
      if (pending) {
        pending.abort = true
        pending = null
      }
    },
  }
}

// Exported for small focused tests.
export const __zcodeTest = {
  appVersion,
  normalizeStoredAccount,
  deviceMidFallback,
  responseCode,
  claimStatusMessage,
  sameBeijingDay,
  claimMatchesPlan,
}
