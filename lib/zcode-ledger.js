// lib/zcode-ledger.js — ZCode 套餐领取台账（只记录已由服务端确认的结果）
//
// 协议和边界处理移植自 L0NE-6/ZCode-Daily（MIT）的 zcode_cn_daily.py：
//   - 台账保存在插件私有目录，不进入日志、不保存 JWT
//   - 账号身份优先使用 user_id；没有时使用 JWT 的 SHA-256，重新登录同一账号不会串账
//   - 同一账号、同一活动期（按到期时间 / 开始时间 / 北京时间当天）只记录一次
//   - 保留 90 天；损坏或版本不认识时按空台账处理，不编造「已领取」

import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pluginHome } from './paths.js'
import { beijingDayKey } from './tz.js'

export const ZCODE_LEDGER_VERSION = 1
export const ZCODE_LEDGER_RETENTION_SECONDS = 90 * 24 * 60 * 60

export function zcodeLedgerPath(env = process.env) {
  return join(pluginHome(env), 'zcode-ledger.json')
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

function nowSeconds(now = new Date()) {
  return Math.floor((now instanceof Date ? now.getTime() : Number(now)) / 1000)
}

function sameBeijingDay(timestamp, now) {
  const ts = epochSeconds(timestamp)
  if (ts === null) return false
  return beijingDayKey(new Date(ts * 1000)) === beijingDayKey(now instanceof Date ? now : new Date(Number(now) * 1000))
}

export function emptyZcodeLedger() {
  return { version: ZCODE_LEDGER_VERSION, claims: [] }
}

export function stableZcodeAccountHash(account, region) {
  const userId = String(account?.user_id || '').trim()
  const subject = userId
    ? `user:${userId}`
    : `token:${createHash('sha256').update(String(account?.jwt || '')).digest('hex')}`
  return createHash('sha256').update(`${region}:${subject}`).digest('hex')
}

/** 只保留可验证的记录，清掉过期 / 格式错误的条目。 */
export function normalizeZcodeLedger(raw, now = new Date()) {
  if (!raw || typeof raw !== 'object' || raw.version !== ZCODE_LEDGER_VERSION || !Array.isArray(raw.claims)) {
    return emptyZcodeLedger()
  }
  const nowTs = nowSeconds(now)
  const cutoff = nowTs - ZCODE_LEDGER_RETENTION_SECONDS
  const claims = []
  const seen = new Set()
  for (const item of raw.claims) {
    if (!item || typeof item !== 'object') continue
    const account = safeIdentifier(item.account, 64)
    const region = safeIdentifier(item.region, 16)
    const planId = safeIdentifier(item.plan_id)
    const claimedAt = epochSeconds(item.claimed_at)
    const expiry = epochSeconds(item.expiry)
    const startsAt = epochSeconds(item.starts_at)
    if (!/^[0-9a-f]{64}$/.test(account) || !['cn', 'intl'].includes(region) || !planId) continue
    if (claimedAt === null || claimedAt < cutoff || claimedAt > nowTs + 24 * 60 * 60) continue
    const key = [account, region, planId, claimedAt, expiry ?? '', startsAt ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    claims.push({
      account,
      region,
      plan_id: planId,
      claimed_at: claimedAt,
      expiry,
      ...(startsAt !== null ? { starts_at: startsAt } : {}),
    })
  }
  claims.sort((a, b) => a.claimed_at - b.claimed_at)
  return { version: ZCODE_LEDGER_VERSION, claims }
}

export async function loadZcodeLedger(env = process.env, now = new Date()) {
  let text
  try {
    text = await readFile(zcodeLedgerPath(env), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyZcodeLedger()
    return emptyZcodeLedger()
  }
  try {
    return normalizeZcodeLedger(JSON.parse(text), now)
  } catch {
    return emptyZcodeLedger()
  }
}

export async function saveZcodeLedger(ledger, env = process.env, now = new Date()) {
  const normalized = normalizeZcodeLedger(ledger, now)
  const file = zcodeLedgerPath(env)
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  await chmod(file, 0o600).catch(() => {})
  return normalized
}

/** 台账里已确认的领取是否覆盖当前这个套餐活动期。 */
export function claimMatchesPlan(claim, plan, now = new Date()) {
  if (!claim || claim.plan_id !== plan?.plan_id) return false
  const nowTs = nowSeconds(now)
  const claimExpiry = epochSeconds(claim.expiry)
  const claimedAt = epochSeconds(claim.claimed_at)
  const planExpiry = epochSeconds(plan.ends_at)
  const planStart = epochSeconds(plan.starts_at)

  if (claimExpiry !== null && claimExpiry <= nowTs) return false
  if (claimExpiry !== null && planStart !== null) {
    if (planStart >= claimExpiry) return false
    if (planExpiry !== null && claimedAt !== null && planExpiry <= claimedAt) return false
    return true
  }
  if (claimExpiry !== null && planExpiry !== null && claimExpiry === planExpiry) return true
  return sameBeijingDay(claim.claimed_at, now)
}

export function findZcodeClaim(ledger, accountHash, region, plan, now = new Date()) {
  for (const claim of ledger?.claims || []) {
    if (claim.account === accountHash && claim.region === region && claimMatchesPlan(claim, plan, now)) {
      return claim
    }
  }
  return null
}

/** 两来源都查不到时的兜底：当天或仍在有效期内的已确认领取。 */
export function latestZcodeClaim(ledger, accountHash, region, now = new Date(), planId = '') {
  const candidates = (ledger?.claims || []).filter((claim) =>
    claim.account === accountHash
    && claim.region === region
    && (!planId || claim.plan_id === planId))
  const today = candidates.filter((claim) => sameBeijingDay(claim.claimed_at, now))
  if (today.length) return today.reduce((a, b) => (a.claimed_at > b.claimed_at ? a : b))
  const nowTs = nowSeconds(now)
  const active = candidates.filter((claim) => (epochSeconds(claim.expiry) ?? 0) > nowTs)
  if (active.length) return active.reduce((a, b) => (a.claimed_at > b.claimed_at ? a : b))
  return null
}

/**
 * 记录一条服务端已确认的领取，并返回不可变的新台账。
 * 结果对象里的 ends_at / starts_at（claim 响应）优先于来源预览。
 */
export function appendZcodeClaim(ledger, { account, region, plan, result = {}, now = new Date() }) {
  const claimedAt = nowSeconds(now)
  const expiry = epochSeconds(result.ends_at ?? result.endsAt) ?? epochSeconds(plan?.ends_at)
  const startsAt = epochSeconds(result.starts_at ?? result.startsAt) ?? epochSeconds(plan?.starts_at)
  const claim = {
    account,
    region,
    plan_id: plan.plan_id,
    claimed_at: claimedAt,
    expiry,
    ...(startsAt !== null ? { starts_at: startsAt } : {}),
  }
  const claims = []
  for (const existing of ledger?.claims || []) {
    const samePeriod = existing.account === account
      && existing.region === region
      && existing.plan_id === claim.plan_id
      && (
        epochSeconds(existing.expiry) === expiry
        || (epochSeconds(existing.expiry) === null && expiry === null && sameBeijingDay(existing.claimed_at, now))
      )
    if (!samePeriod) claims.push(existing)
  }
  claims.push(claim)
  return normalizeZcodeLedger({ version: ZCODE_LEDGER_VERSION, claims }, now)
}
