import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startTrioWeb, TRIO_WEB_IDS } from '../lib/trio-web.js'

const bin = fileURLToPath(new URL('../bin/dsh-checkin-all.js', import.meta.url))
const webBin = fileURLToPath(new URL('../bin/trio-web.js', import.meta.url))
const SAFE_POST_HEADERS = { 'content-type': 'application/json', 'x-dsh-checkin-all': '1' }

function jwt(payload) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`
}

function rawStatus(port, path, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
}

test('独立 Web 控制台：页面/静态资源/只展示三件套/Host 防护', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-web-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '', ZCODE_ACTIVATION: '0' }
  const web = await startTrioWeb({ env, port: 0, open: false })
  try {
    const page = await fetch(`${web.url}/`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /text\/html/)
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    const html = await page.text()
    assert.match(html, /签到三件套/)
    assert.match(html, /href="\/trio.css"/)
    assert.match(html, /src="\/trio.js"/)
    assert.match(html, /id="providers"/)
    assert.match(html, /id="account-dialog"/)
    assert.match(html, /id="login-dialog"/)

    for (const path of ['/trio.js', '/trio.css', '/favicon.svg', '/api/icons/zcode.svg', '/api/icons/buddy.png']) {
      const res = await fetch(`${web.url}${path}`)
      assert.equal(res.status, 200, path)
      assert.ok((await res.text()).length > 20, path)
    }

    const statusRes = await fetch(`${web.url}/api/status`)
    assert.equal(statusRes.status, 200)
    const status = await statusRes.json()
    assert.ok(status.version)
    assert.equal(status.providers.length, TRIO_WEB_IDS.length)
    assert.deepEqual(new Set(status.providers.map((p) => p.id)), new Set(TRIO_WEB_IDS))
    assert.equal(status.providers.some((p) => p.id === 'minimax' || p.id === 'epic'), false)
    for (const p of status.providers) {
      assert.equal(p.state.claimedToday, false)
      assert.equal(p.timeZone, 'Asia/Shanghai')
    }

    // DNS 重绑定 / 伪造 Host：只接受本机 Host
    assert.equal(await rawStatus(web.port, '/', { host: 'evil.example' }), 403)
    assert.equal(await rawStatus(web.port, '/api/status', { host: 'evil.example' }), 403)
    assert.equal(await rawStatus(web.port, '/', { host: `127.0.0.1:${web.port}` }), 200)
  } finally {
    await web.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Web API：CSRF、ZCode/WorkBuddy 脱敏账号管理、干跑与 onlyIds 限制', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-web-api-'))
  const env = { ...process.env, CHECKIN_TRIO_HOME: join(dir, 'data'), DSH_CHECKIN_ALL_HOME: '', ZCODE_ACTIVATION: '0' }
  const web = await startTrioWeb({ env, port: 0, open: false })
  const post = (path, body, headers = SAFE_POST_HEADERS) => fetch(`${web.url}/api${path}`, {
    method: 'POST', headers, body: JSON.stringify(body ?? {}),
  })
  try {
    // CSRF：没有自定义头 / 不是 JSON 的写请求拒绝
    let res = await post('/checkin', { id: 'zcode', dryRun: true }, { 'content-type': 'application/json' })
    assert.equal(res.status, 403)
    res = await post('/zcode', { jwt: 'x'.repeat(20) }, { 'content-type': 'text/plain', 'x-dsh-checkin-all': '1' })
    assert.equal(res.status, 403)
    res = await post('/checkin', { id: 'minimax', dryRun: true })
    assert.equal(res.status, 404)
    res = await fetch(`${web.url}/api/signin?id=minimax`)
    assert.equal(res.status, 404)

    const zToken = jwt({ sub: 'web-zcode-user', exp: Math.floor(Date.now() / 1000) + 3600 })
    res = await post('/zcode', { jwt: `${zToken}|web-mid|captcha-value`, name: '网页主号', region: 'cn' })
    assert.equal(res.status, 200)
    const created = await res.json()
    assert.equal(created.ok, true)

    let list = await (await fetch(`${web.url}/api/zcode?region=cn`)).json()
    assert.equal(list.ok, true)
    assert.equal(list.accounts.length, 1)
    const zAccount = list.accounts[0]
    assert.equal(zAccount.name, '网页主号')
    assert.equal(zAccount.region, 'cn')
    assert.equal(zAccount.userId, 'web-zcode-user'.slice(-10))
    assert.equal(zAccount.hasCaptcha, true)
    assert.equal('jwt' in zAccount, false)
    assert.equal('captcha' in zAccount, false)
    assert.equal(JSON.stringify(list).includes('captcha-value'), false)
    assert.equal(JSON.stringify(list).includes(zToken), false)
    const otherRegion = await (await fetch(`${web.url}/api/zcode?region=intl`)).json()
    assert.equal(otherRegion.accounts.length, 0)

    const wToken = 'workbuddy-test-access-token-1234567890'
    res = await post('/buddy', { token: wToken, name: 'WorkBuddy 主号', region: 'cn' })
    assert.equal((await res.json()).ok, true)
    const buddyList = await (await fetch(`${web.url}/api/buddy?region=cn`)).json()
    assert.equal(buddyList.accounts.length, 1)
    assert.equal(buddyList.accounts[0].name, 'WorkBuddy 主号')
    assert.equal('access_token' in buddyList.accounts[0], false)
    assert.equal(JSON.stringify(buddyList).includes(wToken), false)

    // 状态只包含五个入口，且不回显任何原始 token
    let statusRes = await fetch(`${web.url}/api/status`)
    let status = await statusRes.json()
    assert.equal(status.providers.length, TRIO_WEB_IDS.length)
    const zStatus = status.providers.find((p) => p.id === 'zcode')
    const wStatus = status.providers.find((p) => p.id === 'buddy')
    assert.equal(zStatus.account.loggedIn, true)
    assert.equal(wStatus.account.loggedIn, true)
    assert.equal(JSON.stringify(status).includes(zToken), false)
    assert.equal(JSON.stringify(status).includes(wToken), false)

    // 干跑 ZCode：不请求套餐接口，直接返回 dry-run；响应同时返回刷新后的状态
    res = await post('/checkin', { id: 'zcode', dryRun: true })
    assert.equal(res.status, 200)
    const dry = await res.json()
    assert.equal(dry.ok, true)
    assert.equal(dry.result.outcome, 'dry-run')
    assert.equal(dry.status.providers.length, TRIO_WEB_IDS.length)
    assert.equal(dry.status.providers.find((p) => p.id === 'zcode').account.loggedIn, true)

    // 按 id / region 删除 ZCode，不会误删国际版（这里只有国内版）
    res = await fetch(`${web.url}/api/zcode?id=${encodeURIComponent(created.id)}&region=cn`, {
      method: 'DELETE', headers: SAFE_POST_HEADERS, body: '{}',
    })
    assert.equal((await res.json()).ok, true)
    list = await (await fetch(`${web.url}/api/zcode?region=cn`)).json()
    assert.equal(list.accounts.length, 0)
    status = await (await fetch(`${web.url}/api/status`)).json()
    assert.equal(status.providers.find((p) => p.id === 'zcode').account.loggedIn, false)
  } finally {
    await web.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('web CLI 帮助：主命令 web 与独立 trio-web 入口都能启动/提示', () => {
  const env = { ...process.env }
  for (const args of [[bin, 'web', '--help'], [webBin, '--help']]) {
    const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /本地可视化控制台|--no-open/)
    assert.match(r.stdout, /--port/)
  }
})
