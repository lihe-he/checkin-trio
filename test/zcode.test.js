import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ZcodeAuthError,
  applyZcodeInterstitial,
  chooseZcodePlan,
  createZcodeProvider,
  decodeJwtPayload,
  mergePlanSources,
  parseBillingPlans,
  parseMarketingPlans,
  runZcodeAccount,
} from '../lib/providers/zcode.js'
import {
  ZCODE_LEDGER_VERSION,
  appendZcodeClaim,
  claimMatchesPlan,
  emptyZcodeLedger,
  findZcodeClaim,
  loadZcodeLedger,
  stableZcodeAccountHash,
  zcodeLedgerPath,
} from '../lib/zcode-ledger.js'
import { addAccount, loadManual } from '../lib/checkin-secrets.js'

const NOW = new Date('2026-12-21T10:00:00Z') // 北京时间 18:00
const NOW_SEC = Math.floor(NOW.getTime() / 1000)

function jwt(payload = {}) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`
}

const activePlan = {
  plan_id: 'plan-daily',
  name: 'GLM 体验套餐',
  description: 'test',
  priority: 5,
  starts_at: NOW_SEC - 600,
  ends_at: NOW_SEC + 3600,
  entitlements: [
    { show_name: 'GLM-5', unit_type: 'tokens', grant_units: 300000000, period: 'daily' },
  ],
}

async function tempEnv(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'trio-zcode-'))
  const env = {
    ...process.env,
    CHECKIN_TRIO_HOME: join(dir, 'data'),
    DSH_CHECKIN_ALL_HOME: '',
    ZCODE_ACTIVATION: '0',
    ...extra,
  }
  delete env.ZCODE_PLAN_ID
  delete env.CHECKIN_TRIO_ZCODE_PLAN_ID
  return { dir, env, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

function response(status, payload) {
  return {
    status,
    async text() {
      return typeof payload === 'string' ? payload : JSON.stringify(payload)
    },
  }
}

function mockFetch(handler) {
  const calls = []
  const fn = async (url, init = {}) => {
    const parsed = new URL(url)
    const request = {
      url: parsed,
      path: parsed.pathname,
      search: parsed.search,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    }
    calls.push(request)
    const result = await handler(request)
    if (result && typeof result.then !== 'function' && result.text) return result
    const [status, payload] = Array.isArray(result) ? result : [200, result]
    return response(status, payload)
  }
  fn.calls = calls
  return fn
}

test('ZCode 套餐解析：billing 计划、优先级、时间窗与指定 plan_id', () => {
  const plans = parseBillingPlans({
    code: 0,
    data: {
      plans: [
        activePlan,
        { ...activePlan, plan_id: 'plan-high', name: '更高优先级', priority: 9 },
        { ...activePlan, plan_id: 'plan-future', name: '未来活动', priority: 99, starts_at: NOW_SEC + 1000, ends_at: NOW_SEC + 2000 },
        { ...activePlan, plan_id: 'plan-expired', name: '过期活动', priority: 100, starts_at: NOW_SEC - 3000, ends_at: NOW_SEC - 100 },
      ],
    },
  })
  assert.equal(plans.length, 4)
  assert.equal(plans[0].entitlements[0].name, 'GLM-5')
  assert.equal(plans[0].entitlements[0].grant, 300000000)
  assert.equal(chooseZcodePlan(plans, NOW).plan.plan_id, 'plan-high')
  assert.equal(chooseZcodePlan(plans, NOW, 'plan-daily').plan.plan_id, 'plan-daily')
  const futureOnly = chooseZcodePlan(plans.filter((p) => p.plan_id === 'plan-future'), NOW)
  assert.equal(futureOnly.state, 'future')
  const expiredOnly = chooseZcodePlan(plans.filter((p) => p.plan_id === 'plan-expired'), NOW)
  assert.equal(expiredOnly.state, 'expired')
  assert.equal(chooseZcodePlan(plans, NOW, 'not-exist').state, 'missing')
})

test('ZCode 营销套餐：嵌套按钮里的 zcode_plan 只关联到 action.plan_id', () => {
  const payload = {
    code: 0,
    data: {
      deliveries: [
        {
          campaign_id: 'campaign-1',
          priority: 7,
          banner: {
            buttons: [
              { action: { type: 'close' } },
              { action: { type: 'claim_zcode_plan', args: { plan_id: 'plan-marketing' } } },
            ],
            background: {
              args: {
                zcode_plan: {
                  plan_id: 'plan-marketing',
                  name: 'ZCODE GLOBAL BUILD',
                  priority: 8,
                  starts_at: NOW_SEC,
                  ends_at: NOW_SEC + 3600,
                  entitlements: [{ show_name: 'GLM-5.3-Flash', grant_units: 300000000, period: 'daily' }],
                },
              },
            },
          },
        },
      ],
    },
  }
  const parsed = parseMarketingPlans(payload)
  assert.equal(parsed.error, '')
  assert.equal(parsed.plans.length, 1)
  const plan = parsed.plans[0]
  assert.equal(plan.plan_id, 'plan-marketing')
  assert.equal(plan.priority, 8)
  assert.deepEqual(plan.campaign_ids, ['campaign-1'])
  assert.deepEqual(plan.sources, ['marketing'])

  const billing = [
    { ...activePlan, plan_id: 'plan-marketing', priority: 3, sources: ['billing'], campaign_ids: [] },
  ]
  const merged = mergePlanSources(billing, parsed.plans)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].priority, 8)
  assert.deepEqual(merged[0].sources, ['billing', 'marketing'])
  assert.deepEqual(merged[0].campaign_ids, ['campaign-1'])
})

test('ZCode 台账：活动期匹配、同一账号去重、换 token 但 user_id 相同仍同账', () => {
  const accountHash = stableZcodeAccountHash({ jwt: jwt({ sub: 'user-1' }), user_id: 'user-1' }, 'cn')
  let ledger = appendZcodeClaim(emptyZcodeLedger(), {
    account: accountHash,
    region: 'cn',
    plan: activePlan,
    result: { starts_at: activePlan.starts_at, ends_at: activePlan.ends_at },
    now: NOW,
  })
  assert.equal(ledger.version, ZCODE_LEDGER_VERSION)
  assert.equal(ledger.claims.length, 1)
  assert.equal(findZcodeClaim(ledger, accountHash, 'cn', activePlan, NOW).plan_id, activePlan.plan_id)
  // 同一活动期重复记录不会增加条目
  ledger = appendZcodeClaim(ledger, {
    account: accountHash,
    region: 'cn',
    plan: activePlan,
    result: {},
    now: new Date(NOW.getTime() + 60000),
  })
  assert.equal(ledger.claims.length, 1)
  // 下一期（开始时间 > 上期到期）不匹配
  assert.equal(claimMatchesPlan(ledger.claims[0], { ...activePlan, starts_at: NOW_SEC + 7200 }, NOW), false)
  // 身份用 user_id 的哈希；token 更换不影响
  assert.equal(
    stableZcodeAccountHash({ jwt: jwt({ sub: 'user-1' }), user_id: 'user-1' }, 'cn'),
    stableZcodeAccountHash({ jwt: jwt({ sub: 'user-1', jti: 'new' }), user_id: 'user-1' }, 'cn'),
  )
  assert.notEqual(accountHash, stableZcodeAccountHash({ jwt: jwt({ sub: 'user-2' }), user_id: 'user-2' }, 'cn'))
  // 国内 / 国际隔离
  assert.equal(findZcodeClaim(ledger, accountHash, 'intl', activePlan, NOW), null)
})

test('ZCode 领取完整链路：查询→领取→确认→记账，第二次只读台账不再 POST claim', async () => {
  const { env, cleanup } = await tempEnv()
  try {
    let claimCalls = 0
    const fetchMock = mockFetch(({ path, method, headers, body }) => {
      if (path.endsWith('/billing/preview')) return { code: 0, data: { plans: [activePlan] } }
      if (path.endsWith('/marketing/touch')) return { code: 0, data: { deliveries: [] } }
      if (path.endsWith('/billing/claim')) {
        claimCalls += 1
        assert.equal(method, 'POST')
        assert.equal(headers.Authorization, 'Bearer test-jwt')
        assert.equal(headers['X-Device-Mid'], 'mid-1')
        assert.equal(headers['X-Aliyun-Captcha-Verify-Param'], 'captcha-1')
        assert.deepEqual(body, { plan_id: 'plan-daily' })
        return { code: 0, data: { plan: { plan_id: 'plan-daily', starts_at: NOW_SEC - 600, ends_at: NOW_SEC + 3600 } } }
      }
      throw new Error(`unexpected request ${method} ${path}`)
    })
    const account = {
      region: 'cn',
      label: '主号',
      jwt: 'test-jwt',
      device_mid: 'mid-1',
      captcha: 'captcha-1',
      user_id: 'user-1',
    }
    const first = await runZcodeAccount(account, { env, fetchImpl: fetchMock, now: () => NOW })
    assert.equal(first.outcome, 'claimed')
    assert.equal(first.ok, true)
    assert.equal(claimCalls, 1)
    assert.match(first.message, /领取成功/)

    const ledger = await loadZcodeLedger(env, NOW)
    assert.equal(ledger.claims.length, 1)
    assert.equal(ledger.claims[0].plan_id, 'plan-daily')
    assert.equal(ledger.claims[0].expiry, NOW_SEC + 3600)
    assert.equal((await readFile(zcodeLedgerPath(env), 'utf8')).includes('test-jwt'), false, '台账不保存 JWT')

    const second = await runZcodeAccount(account, { env, fetchImpl: fetchMock, now: () => NOW })
    assert.equal(second.outcome, 'already_claimed')
    assert.equal(claimCalls, 1, '已领取活动期不应重复 POST claim')
  } finally {
    await cleanup()
  }
})

test('ZCode 1003 已领取也记入台账；3007 明确提示验证码且不算成功', async () => {
  const { env, cleanup } = await tempEnv()
  try {
    const account = { region: 'cn', label: '主号', jwt: jwt({ sub: 'u-1003' }), device_mid: 'mid-a', user_id: 'u-1003' }
    let claimCalls = 0
    const fetch1003 = mockFetch(({ path }) => {
      if (path.endsWith('/billing/preview')) return { code: 0, data: { plans: [activePlan] } }
      if (path.endsWith('/marketing/touch')) return { code: 0, data: { deliveries: [] } }
      if (path.endsWith('/billing/claim')) {
        claimCalls += 1
        return { code: 1003, msg: 'already claimed' }
      }
      throw new Error(path)
    })
    const already = await runZcodeAccount(account, { env, fetchImpl: fetch1003, now: () => NOW })
    assert.equal(already.outcome, 'already_claimed')
    assert.equal((await loadZcodeLedger(env, NOW)).claims.length, 1)

    const { env: env2, cleanup: cleanup2 } = await tempEnv()
    try {
      const account2 = { ...account, jwt: jwt({ sub: 'u-3007' }), user_id: 'u-3007' }
      const fetch3007 = mockFetch(({ path, method }) => {
        if (path.endsWith('/billing/preview')) return { code: 0, data: { plans: [activePlan] } }
        if (path.endsWith('/marketing/touch')) return { code: 0, data: { deliveries: [] } }
        if (path.endsWith('/billing/claim')) return { code: 3007, msg: 'captcha required' }
        throw new Error(`${method} ${path}`)
      })
      const captcha = await runZcodeAccount(account2, { env: env2, fetchImpl: fetch3007, now: () => NOW })
      assert.equal(captcha.outcome, 'needs_login')
      assert.equal(captcha.ok, false)
      assert.match(captcha.message, /X-Aliyun-Captcha-Verify-Param/)
      assert.equal((await loadZcodeLedger(env2, NOW)).claims.length, 0)
    } finally {
      await cleanup2()
    }
  } finally {
    await cleanup()
  }
})

test('ZCode 401 转为 needs_login，provider.run 不抛出且逐账号记录', async () => {
  const { env, cleanup } = await tempEnv()
  try {
    const token = jwt({ sub: 'user-auth', exp: NOW_SEC + 86400 })
    await addAccount('zcode', { jwt: token, region: 'cn', device_mid: 'mid-auth', user_id: 'user-auth', name: '失效号' }, env)
    const fetchMock = mockFetch(() => [401, { code: 401, message: 'unauthorized' }])
    const provider = createZcodeProvider({ env, fetchImpl: fetchMock, now: () => NOW, log: () => {} })
    const result = await provider.run({ trigger: 'manual' })
    assert.equal(result.ok, false)
    assert.equal(result.outcome, 'needs_login')
    assert.equal(result.perAccount.length, 1)
    assert.equal(result.perAccount[0].outcome, 'needs_login')
    assert.equal(result.perAccount[0].key.startsWith('z:cn:'), true)
    assert.match(result.message, /登录已过期/)

    await assert.rejects(
      () => runZcodeAccount({ region: 'cn', jwt: token, device_mid: 'mid-auth', user_id: 'user-auth' }, { env, fetchImpl: fetchMock, now: () => NOW }),
      (error) => error instanceof ZcodeAuthError,
    )
  } finally {
    await cleanup()
  }
})

test('ZCode 干跑不发任何网络请求；无账号时报 ZCODE_NOT_CONFIGURED', async () => {
  const { env, cleanup } = await tempEnv()
  try {
    const token = jwt({ sub: 'user-dry', exp: NOW_SEC + 3600 })
    await addAccount('zcode', { jwt: token, region: 'cn', device_mid: 'mid-dry', user_id: 'user-dry' }, env)
    let networkCalls = 0
    const provider = createZcodeProvider({
      env,
      now: () => NOW,
      fetchImpl: async () => { networkCalls += 1; throw new Error('network should not be called') },
    })
    const dry = await provider.run({ trigger: 'manual', dryRun: true })
    assert.equal(dry.outcome, 'dry-run')
    assert.equal(dry.ok, true)
    assert.equal(networkCalls, 0)

    const { env: emptyEnv, cleanup: cleanup2 } = await tempEnv()
    try {
      const empty = createZcodeProvider({ env: emptyEnv, now: () => NOW, log: () => {} })
      await assert.rejects(() => empty.run(), (error) => error.code === 'ZCODE_NOT_CONFIGURED')
    } finally {
      await cleanup2()
    }
  } finally {
    await cleanup()
  }
})

test('ZCode OAuth 国际版：init→poll→save；授权地址补 redirect_uri 并保留 fragment', async () => {
  const { env, cleanup } = await tempEnv()
  try {
    const token = jwt({ sub: 'user-oauth', exp: Math.floor(Date.now() / 1000) + 3600 })
    let pollCount = 0
    let seenPollBearer = ''
    const fetchMock = mockFetch(({ path, method, headers, body }) => {
      if (path === '/api/v1/oauth/cli/init') {
        assert.equal(method, 'POST')
        assert.equal(body.provider, 'zai')
        assert.match(headers.authorization, /^Bearer [0-9a-f]{64}$/)
        return {
          code: 0,
          data: {
            flow_id: 'flow 1',
            authorize_url: 'https://example.test/authorize?redirect_uri=old&x=1#frag',
            poll_interval_sec: 1,
            expires_at: Math.floor(Date.now() / 1000) + 300,
          },
        }
      }
      if (path.startsWith('/api/v1/oauth/cli/poll/')) {
        pollCount += 1
        seenPollBearer = headers.authorization
        if (pollCount === 1) return { code: 0, data: { status: 'pending' } }
        return { code: 0, data: { status: 'ready', token, user: { user_id: 'user-oauth' } } }
      }
      throw new Error(`unexpected ${method} ${path}`)
    })
    let openedUrl = ''
    const provider = createZcodeProvider({
      env,
      region: 'intl',
      now: () => new Date(),
      fetchImpl: fetchMock,
      sleep: async () => {},
      opener: (url) => { openedUrl = url; return true },
      log: () => {},
    })
    const info = await provider.loginStart()
    assert.equal(openedUrl, info.verificationUri)
    const auth = new URL(info.verificationUri)
    assert.equal(auth.hash, '#frag')
    assert.equal(auth.searchParams.get('redirect_uri'), 'https://zcode.z.ai/app/oauth/login?redirect=zcode%3A%2F%2Foauth%2Fcallback&app_version=3.18.0')
    const result = await provider.loginWait({ timeoutMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.account, 'user-oauth')
    assert.equal(pollCount, 2)
    assert.match(seenPollBearer, /^Bearer [0-9a-f]{64}$/)
    const manual = await loadManual(env)
    assert.equal(manual.zcode.accounts.length, 1)
    assert.equal(manual.zcode.accounts[0].region, 'intl')
    assert.equal(manual.zcode.accounts[0].user_id, 'user-oauth')
    assert.match(manual.zcode.accounts[0].device_mid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    assert.equal((await provider.account()).loggedIn, true)
    assert.equal(decodeJwtPayload(token).sub, 'user-oauth')
    assert.match(applyZcodeInterstitial('cn', 'https://example.test/a?redirect=x#h', '3.18.0'), /redirect=https%3A%2F%2Fzcode\.z\.ai/)
  } finally {
    await cleanup()
  }
})

// ── Doubao 解析与回读 ─────────────────────────────────────

test('豆包任务解析：识别 daily_checkin 对象而不是 task_kind 字样；多个签到任务拒绝领取', async () => {
  const { findDailyCheckinTasks } = await import('../lib/providers/doubao.js')
  const onlyKinds = { data: { tasks: [{ task_kind: 'daily_signin', name: '旧字段但无状态对象' }] } }
  assert.equal(findDailyCheckinTasks(onlyKinds).length, 0)
  const payload = {
    data: {
      tasks: [
        { task_kind: 'watch_video', daily_checkin: { checked_in_today: false } },
        { task_kind: 'daily_signin', nested: { rows: [{ task_kind: 'whatever', daily_checkin: { checked_in_today: true, continuous_days: 2 } }] } },
      ],
      other: { daily_checkin: { checked_in_today: false } },
    },
  }
  const found = findDailyCheckinTasks(payload)
  assert.equal(found.length, 3)
  assert.equal(found.some((t) => t.daily_checkin.checked_in_today === true), true)
})
