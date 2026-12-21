import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { addAccount, listAccounts } from '../lib/checkin-secrets.js'
import { OUTCOME } from '../lib/providers/base.js'
import { createAutoClawProvider } from '../lib/providers/autoclaw.js'
import { createLoomyProvider } from '../lib/providers/loomy.js'
import { createCodeBuddyIntlProvider } from '../lib/providers/codebuddy-intl.js'
import { parseKukuOutput, mapKukuOutcome } from '../lib/providers/kukuai.js'
import { startTrioWeb, TRIO_WEB_IDS } from '../lib/trio-web.js'

const bin = fileURLToPath(new URL('../bin/dsh-checkin-all.js', import.meta.url))
const kukuScript = fileURLToPath(new URL('../vendor/kukuai/kuku_daily.py', import.meta.url))

function jwt(payload) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload },
    async text() { return JSON.stringify(payload) },
  }
}

function cliRun(env, ...args) {
  return spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 30_000 })
}

test('AutoClaw 适配器：已签到任务映射为 already_claimed，且能读写本机手动账号', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-autoclaw-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '' }
  const originalFetch = globalThis.fetch
  const calls = []
  try {
    const access = jwt({ sub: 'auto-user', exp: Math.floor(Date.now() / 1000) + 3600 })
    await addAccount('autoclaw', {
      access, refresh: '', expires: Date.now() + 3600_000, deviceId: 'auto-device', userId: 'auto-user', name: '自测号',
    }, env)
    globalThis.fetch = async (url, init = {}) => {
      const pathname = new URL(String(url)).pathname
      calls.push({ method: init.method || 'GET', pathname })
      if (pathname.endsWith('/autoclaw-task-list')) {
        return jsonResponse({ code: 0, data: [{ task_id: 'daily_signin', status: 'completed' }] })
      }
      if (pathname.endsWith('/checkin/card')) return jsonResponse({ code: 123, msg: 'card unavailable' })
      if (pathname.endsWith('/ledgers_std')) return jsonResponse({}, 500)
      if (pathname.endsWith('/user-info')) return jsonResponse({}, 500)
      throw new Error(`unexpected AutoClaw request: ${init.method || 'GET'} ${pathname}`)
    }
    const provider = createAutoClawProvider({ env })
    const account = await provider.account()
    assert.equal(account.loggedIn, true)
    assert.match(account.detail, /1 个账号/)
    const dry = await provider.run({ trigger: 'manual', dryRun: true })
    assert.equal(dry.outcome, OUTCOME.DRY)
    assert.equal(calls.length, 0, 'dry-run 不应该请求网络')

    const result = await provider.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(result.outcome, OUTCOME.ALREADY)
    assert.equal(result.perAccount.length, 1)
    assert.equal(result.perAccount[0].outcome, OUTCOME.ALREADY)
    assert.match(result.message, /今天已签到/)
    assert.equal(calls.some((c) => c.pathname.endsWith('/task-complete')), false)
    assert.equal(calls.some((c) => c.pathname.endsWith('/checkin/claim')), false)
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test('Loomy 适配器：每日赠送积分刷新映射为 claimed，session 保存在本机账号', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-loomy-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '' }
  const originalFetch = globalThis.fetch
  try {
    await addAccount('loomy', { access: 'loomy-session-demo', onboardingSettled: true, name: '讯飞号' }, env)
    globalThis.fetch = async (url, init = {}) => {
      const pathname = new URL(String(url)).pathname
      if (pathname.endsWith('/api/v1/points/first-login')) {
        assert.equal(init.method, 'POST')
        assert.equal(init.headers.token, 'loomy-session-demo')
        assert.equal(init.headers.Authorization, 'Bearer loomy-session-demo')
        return jsonResponse({ code: '000000', data: { dailyBalance: 888 } })
      }
      throw new Error(`unexpected Loomy request: ${pathname}`)
    }
    const provider = createLoomyProvider({ env })
    assert.equal((await provider.account()).loggedIn, true)
    const result = await provider.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(result.outcome, OUTCOME.CLAIMED)
    assert.match(result.message, /每日赠送积分已刷新（当前 888）/)
    assert.equal(result.perAccount[0].outcome, OUTCOME.CLAIMED)
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test('CodeBuddy International 每日活跃：提交 web console 会话，401 映射为 needs_login', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-codebuddy-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '' }
  try {
    await addAccount('codebuddy-intl', { access: 'cb-token', userId: 'cb-user', name: 'CB 国际' }, env)
    const calls = []
    const provider = createCodeBuddyIntlProvider({
      env,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) })
        return jsonResponse({ ok: true })
      },
    })
    assert.equal((await provider.account()).loggedIn, true)
    const result = await provider.run({ trigger: 'manual' })
    assert.equal(result.ok, true)
    assert.equal(result.outcome, OUTCOME.CLAIMED)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://www.codebuddy.ai/console/as/conversations/')
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].headers.authorization, 'Bearer cb-token')
    assert.equal(calls[0].headers['x-user-id'], 'cb-user')
    assert.equal(calls[0].body.prompt, 'Hi')

    const expired = createCodeBuddyIntlProvider({
      env,
      fetchImpl: async () => jsonResponse({ message: 'unauthorized' }, 401),
    })
    const fail = await expired.run({ trigger: 'manual' })
    assert.equal(fail.ok, false)
    assert.equal(fail.outcome, OUTCOME.NEEDS_LOGIN)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('KukuAI：Python 脚本语法/版本可用，输出解析与登录失效分类正确', () => {
  const python = process.env.CHECKIN_TRIO_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const r = spawnSync(python, [kukuScript, '--version'], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr || r.stdout)
  assert.match(r.stdout + r.stderr, /kuku|Kuku|1\.4/i)

  const claimed = parseKukuOutput('===== KukuAI 签到汇总 =====\n✅ 主号：库库 AI 签到成功，获得 30 积分\n')
  assert.deepEqual(claimed, { ok: true, message: '库库 AI 签到成功，获得 30 积分' })
  assert.equal(mapKukuOutcome(claimed, null).outcome, OUTCOME.CLAIMED)
  const already = parseKukuOutput('===== KukuAI 签到汇总 =====\n✅ 主号：今日已签到\n')
  assert.equal(mapKukuOutcome(already, null).outcome, OUTCOME.ALREADY)
  const auth = parseKukuOutput('===== KukuAI 签到汇总 =====\n❌ 主号：BDUSS 会话已失效，请重新登录\n')
  assert.equal(mapKukuOutcome(auth, null).outcome, OUTCOME.NEEDS_LOGIN)
  assert.equal(mapKukuOutcome(parseKukuOutput('not json'), new Error('boom')).outcome, OUTCOME.FAILED)
})

test('CLI set 新服务：AutoClaw / Loomy / 库库 AI 的凭据格式正确落盘且重复更新不重复添加', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-new-cli-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '' }
  try {
    const access = jwt({ sub: 'cli-auto-user', exp: Math.floor(Date.now() / 1000) + 3600 })
    let r = cliRun(env, 'set', 'autoclaw', `${access}|refresh-demo|device-demo`, '--name', 'Auto 号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    let accounts = await listAccounts('autoclaw', env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].access, access)
    assert.equal(accounts[0].refresh, 'refresh-demo')
    assert.equal(accounts[0].deviceId, 'device-demo')
    assert.equal(accounts[0].userId, 'cli-auto-user')
    assert.equal(accounts[0].name, 'Auto 号')

    r = cliRun(env, 'set', 'autoclaw-intl', `Bearer ${access}`, '--name', 'Auto 国际')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.equal((await listAccounts('autoclaw-intl', env)).length, 1)

    r = cliRun(env, 'set', 'loomy', 'session-demo', '--name', 'Loomy 号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const loomy = await listAccounts('loomy', env)
    assert.equal(loomy[0].access, 'session-demo')
    assert.equal(loomy[0].name, 'Loomy 号')

    r = cliRun(env, 'set', 'kukuai', 'BDUSS=demo-bduss-value; STOKEN=demo-stoken; BAIDUID=demo-uid', '--name', '库库号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const kuku = await listAccounts('kukuai', env)
    assert.equal(kuku.length, 1)
    assert.match(kuku[0].cookie, /BDUSS=demo-bduss-value/)
    assert.equal(kuku[0].name, '库库号')
    r = cliRun(env, 'set', 'kukuai', 'not-a-cookie')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /BDUSS/)

    r = cliRun(env, 'set', 'codebuddy-intl', `Bearer ${jwt({ sub: 'cb-cli-user', exp: Math.floor(Date.now() / 1000) + 3600 })}`, '--name', 'CB 号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const cb = await listAccounts('codebuddy-intl', env)
    assert.equal(cb.length, 1)
    assert.equal(cb[0].userId, 'cb-cli-user')
    assert.equal(cb[0].name, 'CB 号')
    assert.ok(cb[0].expires > Date.now())

    r = cliRun(env, 'set', 'autoclaw', `${access}|refresh-new|device-new`, '--name', 'Auto 号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    accounts = await listAccounts('autoclaw', env)
    assert.equal(accounts.length, 1, '同一 userId 的 AutoClaw 账号应更新而不是重复新增')
    assert.equal(accounts[0].deviceId, 'device-new')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Web 全量面板：/all 与上游 API 前缀能用，状态包含新增和所有内置入口；主控制台仍只显示三件套', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-web-all-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '', ZCODE_ACTIVATION: '0' }
  const web = await startTrioWeb({ env, port: 0, open: false })
  try {
    const page = await fetch(`${web.url}/all`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /自动签到/)
    const panelJs = await fetch(`${web.url}/api-dsh-checkin-all/panel.js`)
    assert.equal(panelJs.status, 200)
    assert.match(await panelJs.text(), /autoclaw-intl/)

    const filtered = await (await fetch(`${web.url}/api/status`)).json()
    assert.equal(filtered.providers.length, TRIO_WEB_IDS.length)
    const all = await (await fetch(`${web.url}/api-dsh-checkin-all/status`)).json()
    const ids = all.providers.map((p) => p.id)
    for (const id of ['autoclaw', 'autoclaw-intl', 'loomy', 'kukuai', 'codebuddy-intl', 'zcode', 'qoder', 'trae', 'epic']) {
      assert.ok(ids.includes(id), `full panel missing ${id}`)
    }
    assert.ok(ids.length >= 22)
    assert.equal(ids.includes('minimax'), true)
  } finally {
    await web.close()
    await rm(dir, { recursive: true, force: true })
  }
})
