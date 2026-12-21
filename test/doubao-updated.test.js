import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DoubaoManualActionError,
  DoubaoNoTaskError,
  createDoubaoProvider,
  doubaoCheckin,
  doubaoStatus,
  findDailyCheckinTasks,
} from '../lib/providers/doubao.js'
import { addDoubao } from '../lib/checkin-secrets.js'

const V3_GROUP = 'pc_incentive_task_mvp_v3'

function response(status, payload) {
  return { status, async text() { return JSON.stringify(payload) } }
}

function mockFetch(handler) {
  const calls = []
  const fn = async (url, init = {}) => {
    const parsed = new URL(url)
    const request = {
      url: parsed,
      path: parsed.pathname,
      search: parsed.searchParams,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    }
    calls.push(request)
    const out = await handler(request)
    if (out && out.text) return out
    const [status, payload] = Array.isArray(out) ? out : [200, out]
    return response(status, payload)
  }
  fn.calls = calls
  return fn
}

function launch(group = V3_GROUP) {
  return { code: 0, data: { ug_campaign_info: { campaign_group_code: group } } }
}

function detail(checked, extraTasks = []) {
  return {
    code: 0,
    data: {
      tasks: [
        {
          task_kind: 'whatever_the_ui_calls_it',
          daily_checkin: {
            checked_in_today: checked,
            continuous_days: 3,
            reward: { reward_amount: 200 },
          },
        },
        ...extraTasks,
      ],
    },
  }
}

test('豆包：launch 找活动组，按 daily_checkin 找任务，领取后回读确认才算成功', async () => {
  let claimed = false
  let claimCalls = 0
  const fetchMock = mockFetch((req) => {
    assert.equal(req.method, 'POST')
    if (req.path === '/alice/user/launch') {
      assert.equal(req.search.get('aid'), '1044603')
      assert.equal(req.search.get('client_platform'), 'pc_client')
      assert.equal(req.search.get('samantha_web'), '1')
      assert.match(req.headers['User-Agent'], /SamanthaDoubao\/2\.33\.5/)
      assert.equal(req.headers.Referer, 'https://www.doubao.com/chat/')
      return launch()
    }
    if (req.path === '/alice/ug/campaign/v3/detail/') {
      assert.equal(req.body.campaign_group_code, V3_GROUP)
      return detail(claimed)
    }
    if (req.path === '/alice/ug/campaign/landing/checkin') {
      claimCalls += 1
      assert.deepEqual(req.body, { scene: V3_GROUP })
      claimed = true
      return { code: 0, data: { checked_in: true, reward_amount: 200 } }
    }
    throw new Error(`unexpected ${req.path}`)
  })
  const st = await doubaoStatus('sessionid=x', 'seed', { fetchImpl: fetchMock })
  assert.equal(st.checkedIn, false)
  assert.equal(st.group, V3_GROUP)
  assert.equal(st.continuousDays, 3)
  assert.equal(st.rewardAmount, 200)
  const before = claimCalls
  const result = await doubaoCheckin('sessionid=x', 'seed', {
    fetchImpl: fetchMock,
    sleep: async () => {},
    confirmDelaysMs: [0],
  })
  assert.equal(result.state, 'signed')
  assert.equal(result.credit, 200)
  assert.equal(claimCalls, before + 1)
  const paths = fetchMock.calls.map((c) => c.path)
  assert.equal(paths.filter((p) => p.endsWith('/landing/checkin')).length, 1)
  // 一次显式 doubaoStatus + 领取前状态 + 领取后回读 = 3 轮 launch/detail
  assert.equal(paths.filter((p) => p.endsWith('/user/launch')).length, 3)
  assert.equal(paths.filter((p) => p.endsWith('/v3/detail/')).length, 3)
})

test('豆包领取回执已提交但详情未确认：只返回 pending，不重复 POST claim', async () => {
  let claimCalls = 0
  let detailCalls = 0
  const fetchMock = mockFetch(({ path }) => {
    if (path === '/alice/user/launch') return launch()
    if (path === '/alice/ug/campaign/v3/detail/') {
      detailCalls += 1
      return detail(false)
    }
    if (path === '/alice/ug/campaign/landing/checkin') {
      claimCalls += 1
      return { code: 0, data: { checked_in: true } }
    }
    throw new Error(path)
  })
  const r = await doubaoCheckin('sessionid=x', 'seed', {
    fetchImpl: fetchMock,
    sleep: async () => {},
    confirmDelaysMs: [0, 0],
  })
  assert.equal(r.state, 'pending')
  assert.equal(claimCalls, 1)
  assert.equal(detailCalls, 3)
})

test('豆包要求活动页 SDK：710010702 返回手动处理提示，不伪造成功', async () => {
  const fetchMock = mockFetch(({ path }) => {
    if (path === '/alice/user/launch') return launch()
    if (path === '/alice/ug/campaign/v3/detail/') return detail(false)
    if (path === '/alice/ug/campaign/landing/checkin') return { code: 710010702, msg: 'sdk required' }
    throw new Error(path)
  })
  await assert.rejects(
    () => doubaoCheckin('sessionid=x', 'seed', { fetchImpl: fetchMock, sleep: async () => {} }),
    (error) => error instanceof DoubaoManualActionError
      && error.code === 'DOUBAO_MANUAL_ACTION'
      && /手动打开豆包电脑版/.test(error.message),
  )
})

test('豆包多个 daily_checkin 任务时拒绝猜测；企业账号无任务时是 no_task', async () => {
  const extra = { task_kind: 'daily_checkin', daily_checkin: { checked_in_today: false } }
  const multi = mockFetch(({ path }) => path === '/alice/user/launch' ? launch() : detail(false, [extra]))
  await assert.rejects(
    () => doubaoStatus('sessionid=x', 'seed', { fetchImpl: multi }),
    /多个每日签到任务/,
  )

  const noTask = mockFetch(({ path }) => path === '/alice/user/launch'
    ? launch()
    : { code: 0, data: { tasks: [{ task_kind: 'some_other_task' }] } })
  await assert.rejects(
    () => doubaoStatus('sessionid=x', 'seed', { fetchImpl: noTask }),
    (error) => error instanceof DoubaoNoTaskError && error.code === 'DOUBAO_NO_TASK',
  )
  assert.equal(findDailyCheckinTasks({ task_kind: 'daily_signin' }).length, 0)
})

test('豆包 provider 汇总：SDK 要求手动处理映射为 to_claim，不当成已签到', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-doubao-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '' }
  try {
    await addDoubao({ cookie: 'sessionid=x; uid_tt=u-test', name: '测试号' }, env)
    const fetchMock = mockFetch(({ path }) => {
      if (path === '/alice/user/launch') return launch()
      if (path === '/alice/ug/campaign/v3/detail/') return detail(false)
      if (path === '/alice/ug/campaign/landing/checkin') return { code: 710010702, msg: 'sdk required' }
      throw new Error(path)
    })
    const provider = createDoubaoProvider({
      env,
      fetchImpl: fetchMock,
      sleep: async () => {},
      confirmDelaysMs: [0],
      log: () => {},
    })
    await assert.rejects(
      () => provider.run({ trigger: 'manual' }),
      (error) => error.result?.outcome === 'to_claim'
        && error.result.ok === false
        && error.result.perAccount?.[0]?.outcome === 'to_claim',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
