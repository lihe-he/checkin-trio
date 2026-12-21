// lib/trio-web.js — standalone local web console for Checkin Trio
//
// 只监听 127.0.0.1，不依赖 DSH。API 复用 lib/server.js 的 createHandler，
// 但通过 onlyIds 限定在 WorkBuddy / 豆包 / ZCode，避免状态页顺带扫描其他 App。

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Runner } from './runner.js'
import { createHandler } from './server.js'
import { pluginHome } from './paths.js'

export const TRIO_WEB_IDS = ['buddy', 'buddy-intl', 'doubao', 'zcode', 'zcode-intl']

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_PORT = 7788
const STATIC = {
  '/': ['web/trio.html', 'text/html; charset=utf-8'],
  '/index.html': ['web/trio.html', 'text/html; charset=utf-8'],
  '/trio.js': ['web/trio.js', 'text/javascript; charset=utf-8'],
  '/trio.css': ['web/trio.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['web/icons/zcode.svg', 'image/svg+xml'],
  '/all': ['web/panel.html', 'text/html; charset=utf-8'],
}
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}
// The original/upstream panel uses inline style attributes and an onerror
// fallback for icons. Only relax CSP for that legacy page; the trio dashboard
// above keeps the strict policy.
const LEGACY_HTML_HEADERS = {
  ...SECURITY_HEADERS,
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}

async function packageVersion() {
  try {
    const pkg = JSON.parse(await readFile(join(PKG_ROOT, 'package.json'), 'utf8'))
    return pkg.version || ''
  } catch {
    return ''
  }
}

function parseWebArgs(args = []) {
  let port = DEFAULT_PORT
  let open = true
  let help = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--no-open') open = false
    else if (arg === '--open') open = true
    else if (arg === '--help' || arg === '-h') help = true
    else if (arg === '--port' || arg === '-p') {
      const value = args[i + 1]
      i += 1
      port = Number(value)
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length))
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!help && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('--port 需要 1-65535 的整数')
  }
  return { port, open, help }
}

/**
 * Start the standalone console. Use port=0 in tests to get an ephemeral port.
 * Resolves { server, runner, url, port, close }.
 */
export async function startTrioWeb({
  env = process.env,
  port = DEFAULT_PORT,
  open = true,
  log = () => {},
  openUrl = null,
} = {}) {
  const runner = new Runner({ log, env })
  const version = await packageVersion()
  const handleApi = createHandler({
    prefix: '/api',
    pkgRoot: PKG_ROOT,
    runner,
    scheduler: null,
    version: () => version,
    log,
    env,
    onlyIds: TRIO_WEB_IDS,
  })
  // Full upstream panel for the other built-in services and the newly added
  // providers. No onlyIds: it sees the complete provider registry.
  const handleLegacyApi = createHandler({
    prefix: '/api-dsh-checkin-all',
    pkgRoot: PKG_ROOT,
    runner,
    scheduler: null,
    version: () => version,
    log,
    env,
  })

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const localPort = req.socket.localPort
        const host = String(req.headers.host || '').toLowerCase()
        const allowedHosts = new Set([
          `127.0.0.1:${localPort}`,
          `localhost:${localPort}`,
          `[::1]:${localPort}`,
        ])
        if (!allowedHosts.has(host)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
          res.end('Forbidden Host')
          return
        }
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          await handleApi(req, res)
          return
        }
        if (url.pathname === '/api-dsh-checkin-all' || url.pathname.startsWith('/api-dsh-checkin-all/')) {
          await handleLegacyApi(req, res)
          return
        }
        const entry = STATIC[url.pathname]
        if (!entry) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
          res.end('Not found')
          return
        }
        const buf = await readFile(join(PKG_ROOT, entry[0]))
        res.writeHead(200, { 'content-type': entry[1], ...(url.pathname === '/all' ? LEGACY_HTML_HEADERS : SECURITY_HEADERS) })
        res.end(buf)
      } catch (error) {
        log(`checkin-trio web: ${error.message}`)
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
        }
        res.end('Internal error')
      }
    })()
  })

  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

  const actualPort = server.address().port
  const url = `http://127.0.0.1:${actualPort}`
  if (open) {
    try {
      const opener = openUrl || (await import('./providers/codearts-login.js')).openBrowser
      opener(url)
    } catch { /* browser launch is best effort */ }
  }

  return {
    server,
    runner,
    url,
    port: actualPort,
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export async function runTrioWebCli(args = []) {
  let options
  try {
    options = parseWebArgs(args)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
    return null
  }
  if (options.help) {
    console.log(`用法：dsh-checkin-all web [--port 7788] [--no-open]

启动 Checkin Trio 本地可视化控制台（只监听 127.0.0.1）：
  --port, -p   端口，默认 7788
  --no-open    不自动打开浏览器
  --help, -h   显示这段帮助

也可以直接运行：node bin/trio-web.js`)
    return null
  }

  let instance
  try {
    instance = await startTrioWeb({
      env: process.env,
      port: options.port,
      open: options.open,
      log: (message) => console.log(message),
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(`端口 ${options.port} 已被占用。换一个端口：node bin/dsh-checkin-all.js web --port 7790`)
      process.exitCode = 1
      return null
    }
    throw error
  }

  console.log(`\nCheckin Trio 控制台已启动：${instance.url}`)
  console.log(`数据目录：${pluginHome(process.env)}`)
  console.log('仅监听 127.0.0.1，不会暴露到局域网；按 Ctrl+C 停止。\n')

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    try { await instance.close() } finally { process.exit(0) }
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return instance
}
