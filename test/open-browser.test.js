import { test } from 'node:test'
import assert from 'node:assert/strict'

import { openBrowser } from '../lib/providers/codearts-login.js'

function fakeSpawn(calls, { throws = false } = {}) {
  return (command, args, options) => {
    calls.push({ command, args, options })
    if (throws) throw new Error('spawn failed')
    return { on() {}, unref() {} }
  }
}

test('Windows 打开授权链接：交给 rundll32，不再经过 cmd /c start', () => {
  const calls = []
  const url = 'https://copilot.tencent.com/login?platform=ide&state=a%20b'
  assert.equal(openBrowser(url, { platform: 'win32', spawnImpl: fakeSpawn(calls), env: {} }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'rundll32.exe')
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', url])
  assert.equal(calls[0].options.detached, true)
  assert.equal(calls[0].options.stdio, 'ignore')
  assert.equal(calls[0].options.windowsHide, true)
  // 回归：旧实现给 cmd 的 URL 带引号，Node 转义后 Windows 会去找 `\https://...`
  assert.equal(calls[0].command.includes('cmd'), false)
  assert.equal(calls[0].args.join(' ').includes('start'), false)
  assert.equal(calls[0].args[1].startsWith('"'), false)
  assert.equal(calls[0].args[1].startsWith('\\'), false)
})

test('openBrowser 只接受 http/https，非法协议或启动失败返回 false', () => {
  for (const url of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'not a url', '', null]) {
    const calls = []
    assert.equal(openBrowser(url, { platform: 'win32', spawnImpl: fakeSpawn(calls), env: {} }), false, String(url))
    assert.equal(calls.length, 0)
  }
  const calls = []
  assert.equal(openBrowser('https://example.test/a', {
    platform: 'win32', spawnImpl: fakeSpawn(calls, { throws: true }), env: {},
  }), false)
})

test('其他平台仍用 open / xdg-open；Linux 无图形环境不假装打开', () => {
  let calls = []
  assert.equal(openBrowser('https://example.test/login', { platform: 'darwin', spawnImpl: fakeSpawn(calls), env: {} }), true)
  assert.equal(calls[0].command, 'open')
  assert.deepEqual(calls[0].args, ['https://example.test/login'])

  calls = []
  assert.equal(openBrowser('https://example.test/login', { platform: 'linux', spawnImpl: fakeSpawn(calls), env: {} }), false)
  assert.equal(calls.length, 0)

  calls = []
  assert.equal(openBrowser('https://example.test/login', { platform: 'linux', spawnImpl: fakeSpawn(calls), env: { DISPLAY: ':0' } }), true)
  assert.equal(calls[0].command, 'xdg-open')
  assert.deepEqual(calls[0].args, ['https://example.test/login'])
})
