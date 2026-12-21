import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/dsh-checkin-all.js', import.meta.url))

function token(payload) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`
}

test('CLI set / unset：豆包 Cookie、ZCode 国内/国际 JWT 与 device_mid / captcha 正确落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-cli-'))
  const home = join(dir, 'data')
  const env = { ...process.env, CHECKIN_TRIO_HOME: home, DSH_CHECKIN_ALL_HOME: '' }
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 30_000 })
  try {
    const cnToken = token({ sub: 'cli-cn-user', exp: Math.floor(Date.now() / 1000) + 3600 })
    let r = run('set', 'zcode', `${cnToken}|mid-cli|captcha-cli`, '--name', '主号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /已添加\/更新 zcode 账号/)
    let secrets = JSON.parse(await readFile(join(home, 'secrets.json'), 'utf8'))
    let cn = secrets.checkin.manual.zcode.accounts[0]
    assert.equal(cn.region, 'cn')
    assert.equal(cn.jwt, cnToken)
    assert.equal(cn.device_mid, 'mid-cli')
    assert.equal(cn.captcha, 'captcha-cli')
    assert.equal(cn.user_id, 'cli-cn-user')
    assert.equal(cn.name, '主号')

    const intlToken = token({ sub: 'cli-intl-user', exp: Math.floor(Date.now() / 1000) + 3600 })
    r = run('set', 'zcode-intl', `${intlToken}|mid-intl`, '--name', '国际号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    secrets = JSON.parse(await readFile(join(home, 'secrets.json'), 'utf8'))
    assert.equal(secrets.checkin.manual.zcode.accounts.length, 2)
    const intl = secrets.checkin.manual.zcode.accounts[1]
    assert.equal(intl.region, 'intl')
    assert.equal(intl.user_id, 'cli-intl-user')
    assert.equal(intl.name, '国际号')

    // 两家 ZCode 都已配置，trio 干跑应当只选择它们，并且不发任何网络请求
    r = run('checkin', 'trio', '--dry')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /本轮目标：.*ZCode/)
    assert.match(r.stdout, /干跑：未请求套餐接口/)

    // 同一区域再次 set 相同 user_id：更新原账号，不重复添加
    const refreshed = token({ sub: 'cli-cn-user', exp: Math.floor(Date.now() / 1000) + 7200, jti: 'new' })
    r = run('set', 'zcode', `${refreshed}|mid-cli-new`, '--name', '主号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    secrets = JSON.parse(await readFile(join(home, 'secrets.json'), 'utf8'))
    assert.equal(secrets.checkin.manual.zcode.accounts.length, 2)
    assert.equal(secrets.checkin.manual.zcode.accounts[0].jwt, refreshed)
    assert.equal(secrets.checkin.manual.zcode.accounts[0].device_mid, 'mid-cli-new')

    r = run('unset', 'zcode-intl')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    secrets = JSON.parse(await readFile(join(home, 'secrets.json'), 'utf8'))
    assert.equal(secrets.checkin.manual.zcode.accounts.length, 1)
    assert.equal(secrets.checkin.manual.zcode.accounts[0].region, 'cn')

    r = run('set', 'doubao', 'Cookie: sessionid=test-session; sessionid_ss=test-ss', '--name', '豆包主号')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    secrets = JSON.parse(await readFile(join(home, 'secrets.json'), 'utf8'))
    assert.equal(secrets.checkin.doubaos.length, 1)
    const doubao = secrets.checkin.doubaos[0]
    assert.equal(doubao.cookie, 'sessionid=test-session; sessionid_ss=test-ss')
    assert.equal(doubao.name, '豆包主号')
    assert.match(doubao.seed, /^[0-9a-f]{32}$/)

    // trio 干跑在选择目标时只看本地凭据，不再发豆包线上状态探测
    r = run('checkin', 'trio', '--dry')
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /本轮目标：.*豆包/)
    assert.match(r.stdout, /干跑，不真签/)

    r = run('set', 'doubao', 'not-a-cookie')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /sessionid/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
