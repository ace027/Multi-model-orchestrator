// Finds Playwright and starts Chromium; shared by check.cjs and Triad's tester harness.
'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')
const { createRequire } = require('module')

// Playwright: the project's, then a global one, then Triad's own cache (installed once).
function loadPlaywright(cwd, noInstall) {
  const tries = [() => createRequire(path.join(cwd, 'package.json'))('playwright'), () => require('playwright')]
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'triad', 'ui')
  tries.push(() => createRequire(path.join(cache, 'package.json'))('playwright'))
  for (const t of tries) { try { return { pw: t(), cache } } catch {} }
  if (noInstall) return { cache }
  try {
    fs.mkdirSync(cache, { recursive: true })
    if (!fs.existsSync(path.join(cache, 'package.json'))) fs.writeFileSync(path.join(cache, 'package.json'), '{"private":true}\n')
    console.error(`ui-check: installing Playwright into ${cache} (once; not into the project)`)
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefix', cache, 'playwright'], { stdio: 'inherit' })
    return { pw: createRequire(path.join(cache, 'package.json'))('playwright'), cache, installed: true }
  } catch (e) {
    return { cache, error: String(e.message || e).split('\n')[0] }
  }
}

async function launch(pw, cache, noInstall) {
  try { return await pw.chromium.launch() } catch (e) {
    if (noInstall || !/Executable doesn't exist|browserType.launch/i.test(String(e.message))) throw e
    console.error('ui-check: installing Chromium for Playwright (once)')
    const cli = (() => { try { return createRequire(path.join(cache, 'package.json')).resolve('playwright/cli') } catch { return require.resolve('playwright/cli') } })()
    execFileSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' })
    return pw.chromium.launch()
  }
}

module.exports = { loadPlaywright, launch }
