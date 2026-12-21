#!/usr/bin/env node
import { runTrioWebCli } from '../lib/trio-web.js'

runTrioWebCli(process.argv.slice(2)).catch((error) => {
  console.error(`启动失败：${error.message}`)
  process.exitCode = 1
})
