#!/usr/bin/env node
// Triad UI check: loads screens of a web app in Chromium (Playwright) at several widths and
// writes <out>/report.json, screenshots, and a line in .triad/ui/runs.jsonl that Triad's
// hooks read. Usage:
//   node check.cjs [--url URL | --start "CMD" --url URL | --static DIR] [--routes /,/a]
//                  [--widths 1280,390] [--steps steps.json] [--out .triad/ui/NAME] [--no-install]
//   node check.cjs --reason "<why this UI cannot be loaded here>"   (records a not-run)
// steps.json: { "/route": [ {"click": "sel"}, {"fill": ["sel", "text"]}, {"press": "Tab"},
//               {"wait": 300}, {"goto": "/other"} ] }; a screenshot follows every step.
// Exit 0: the check ran (read report.json for issues). Exit 2: it could not run (reason in the report).
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const os = require('os')
const { spawn, execFileSync } = require('child_process')
const { createRequire } = require('module')

const VERSION = 1
const args = parseArgs(process.argv.slice(2))
const cwd = process.cwd()
const runsLog = path.join(cwd, '.triad', 'ui', 'runs.jsonl')
const out = path.resolve(cwd, args.out || path.join('.triad', 'ui', 'check'))
const widths = String(args.widths || '1280,390').split(',').map(Number).filter(Boolean)
const routes = String(args.routes || '/').split(',').map(s => s.trim()).filter(Boolean)
const HEIGHT = { 1280: 800, 390: 844 }

function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    if (k === 'no-install' || k === 'help') o[k] = true
    else o[k] = argv[++i]
  }
  return o
}

function finish(report, code) {
  report.createdAt = Date.now()
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  fs.mkdirSync(path.dirname(runsLog), { recursive: true })
  const line = { createdAt: report.createdAt, report: path.relative(cwd, path.join(out, 'report.json')), status: report.status, issues: report.issues ?? 0, reason: report.reason }
  fs.appendFileSync(runsLog, JSON.stringify(line) + '\n')
  console.log(summary(report))
  process.exit(code)
}

function summary(r) {
  if (r.status !== 'ran') return `ui-check: not run: ${r.reason}\nreport: ${path.relative(cwd, path.join(out, 'report.json'))}`
  const lines = [`ui-check: ${r.pages.length} page loads (${routes.join(', ')} at ${widths.join(', ')} px), ${r.issues} issue(s)`]
  for (const p of r.pages) {
    const bits = []
    for (const [k, v] of Object.entries(p.problems)) if (v.length) bits.push(`${k} ${v.length}: ${v.slice(0, 3).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('; ')}`)
    lines.push(`- ${p.route} @${p.width}: ${bits.length ? bits.join(' | ') : 'ok'} (${p.screenshot})`)
    for (const s of p.steps) lines.push(`  step ${s.step}: ${s.error ? 'FAILED ' + s.error : 'ok'} (${s.screenshot})`)
  }
  lines.push(`screenshots and report.json in ${path.relative(cwd, out)}; open the PNGs and look at them`)
  return lines.join('\n')
}

// Playwright: the project's, then a global one, then Triad's own cache (installed once).
function loadPlaywright() {
  const tries = [() => createRequire(path.join(cwd, 'package.json'))('playwright'), () => require('playwright')]
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'triad', 'ui')
  tries.push(() => createRequire(path.join(cache, 'package.json'))('playwright'))
  for (const t of tries) { try { return { pw: t(), cache } } catch {} }
  if (args['no-install']) return { cache }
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

async function launch(pw, cache) {
  try { return await pw.chromium.launch() } catch (e) {
    if (args['no-install'] || !/Executable doesn't exist|browserType.launch/i.test(String(e.message))) throw e
    console.error('ui-check: installing Chromium for Playwright (once)')
    const cli = (() => { try { return createRequire(path.join(cache, 'package.json')).resolve('playwright/cli') } catch { return require.resolve('playwright/cli') } })()
    execFileSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' })
    return pw.chromium.launch()
  }
}

function serveStatic(dir) {
  const root = path.resolve(cwd, dir)
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    let f = path.join(root, p)
    if (!f.startsWith(root)) { res.writeHead(403); return res.end() }
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html')
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' })
    fs.createReadStream(f).pipe(res)
  })
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}` })))
}

async function waitFor(url, ms, child) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (child && child.exitCode !== null) return false
    const ok = await new Promise(r => { const q = http.get(url, res => { res.resume(); r(res.statusCode < 500) }); q.on('error', () => r(false)); q.setTimeout(2000, () => { q.destroy(); r(false) }) })
    if (ok) return true
    await new Promise(r => setTimeout(r, 500))
  }
  return false
}

// Runs in the page: layout and accessibility faults, each a short description.
function inspect() {
  const vw = innerWidth, vh = innerHeight
  const visible = el => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity > 0 && r.width > 0 && r.height > 0 }
  const name = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.value || el.getAttribute('alt') || '').trim() ||
    (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.innerText || '').join('').trim() ||
    [...el.querySelectorAll('img[alt],svg title')].map(x => x.getAttribute?.('alt') || x.textContent).join('').trim()
  const desc = el => { const id = el.id ? '#' + el.id : ''; const c = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''; const t = (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 30); return `${el.tagName.toLowerCase()}${id}${c}${t ? ` "${t}"` : ''}` }
  const lum = rgb => { const m = rgb.match(/[\d.]+/g); if (!m || m.length < 3) return null; const [r, g, b] = m.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return { l: 0.2126 * r + 0.7152 * g + 0.0722 * b, a: m.length > 3 ? +m[3] : 1 } }
  const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = lum(getComputedStyle(e).backgroundColor); if (c && c.a > 0.5) return c.l } return 1 }
  const out = { overflowX: [], offscreen: [], overlaps: [], clipped: [], brokenImages: [], unnamed: [], noAlt: [], unlabeled: [], lowContrast: [] }
  if (navigator.maxTouchPoints > 0 && vw > screen.width + 1) out.overflowX.push(`no mobile viewport: the page lays out at ${vw}px on a ${screen.width}px phone and is zoomed out (add <meta name="viewport" content="width=device-width, initial-scale=1">)`)
  if (document.documentElement.scrollWidth > vw + 1) out.overflowX.push(`page is ${document.documentElement.scrollWidth}px wide in a ${vw}px viewport`)
  const controls = [...document.querySelectorAll('a[href],button,input,select,textarea,[role=button],[role=link],[tabindex]:not([tabindex="-1"])')].filter(visible)
  for (const el of controls) {
    const r = el.getBoundingClientRect()
    if (r.right < 0 || r.left > vw || r.right > vw + 1) out.offscreen.push(desc(el))
    if (el.tagName !== 'INPUT' || !['hidden', 'submit', 'button', 'reset', 'image'].includes(el.type)) {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) { if (!(el.labels?.length || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title'))) out.unlabeled.push(desc(el)) }
      else if (!name(el)) out.unnamed.push(desc(el))
    } else if (!name(el)) out.unnamed.push(desc(el))
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2
    if (cx >= 0 && cy >= 0 && cx < vw && cy < vh) { const top = document.elementFromPoint(cx, cy); if (top && top !== el && !el.contains(top) && !top.contains(el)) out.overlaps.push(`${desc(el)} covered by ${desc(top)}`) }
  }
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el) || !el.childNodes.length || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue
    const s = getComputedStyle(el)
    if ((s.overflow + s.overflowX).includes('hidden') && el.scrollWidth > el.clientWidth + 1 && s.textOverflow !== 'ellipsis') out.clipped.push(desc(el))
    const fg = lum(s.color)
    if (fg) { const bg = bgOf(el); const ratio = (Math.max(fg.l, bg) + 0.05) / (Math.min(fg.l, bg) + 0.05); const large = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && +s.fontWeight >= 700); if (ratio < (large ? 3 : 4.5)) out.lowContrast.push(`${desc(el)} ${ratio.toFixed(1)}:1`) }
  }
  for (const img of document.images) {
    if (img.complete && img.naturalWidth === 0 && visible(img)) out.brokenImages.push(img.currentSrc || img.src)
    if (!img.hasAttribute('alt')) out.noAlt.push(img.currentSrc || img.src)
  }
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])].slice(0, 20)
  return out
}

async function main() {
  if (args.help) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 10).join('\n')); return }
  const report = { version: VERSION, status: 'not-run', routes, widths, pages: [] }
  if (args.reason) { report.reason = `not loadable here: ${args.reason}`; return finish(report, 2) }
  const { pw, cache, error, installed } = loadPlaywright()
  if (!pw) { report.reason = `Playwright is not available${error ? ` (${error})` : ''}`; return finish(report, 2) }
  let child, server, base = args.url
  const stop = () => { try { if (child) process.kill(-child.pid, 'SIGTERM') } catch {} ; try { server?.close() } catch {} }
  process.on('exit', stop)
  if (args.static) ({ server, url: base } = await serveStatic(args.static))
  if (args.start) {
    if (!base) { report.reason = '--start needs --url (where the app answers)'; return finish(report, 2) }
    fs.mkdirSync(out, { recursive: true })
    const log = fs.openSync(path.join(out, 'server.log'), 'w')
    child = spawn(args.start, { shell: true, cwd, detached: true, stdio: ['ignore', log, log] })
  }
  if (!base) { report.reason = 'give --url, --start with --url, or --static'; return finish(report, 2) }
  report.url = base
  if (!(await waitFor(base, 90_000, child))) { report.reason = `the app did not answer at ${base}${child ? ` (see ${path.relative(cwd, path.join(out, 'server.log'))})` : ''}`; return finish(report, 2) }
  let browser
  try { browser = await launch(pw, cache) } catch (e) { report.reason = `Chromium could not start: ${String(e.message).split('\n')[0]}`; return finish(report, 2) }
  report.installedPlaywright = !!installed
  const steps = args.steps ? JSON.parse(fs.readFileSync(path.resolve(cwd, args.steps), 'utf8')) : {}
  fs.mkdirSync(out, { recursive: true })
  for (const route of routes) for (const width of widths) {
    // Widths under 800 are a phone: touch, and the mobile viewport (a page without a viewport meta tag lays out at 980px).
    const page = await browser.newPage({ viewport: { width, height: HEIGHT[width] || Math.round(width * 0.75) }, ...(width < 800 ? { isMobile: true, hasTouch: true } : {}) })
    const consoleErrors = [], pageErrors = [], failedRequests = []
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(`${m.type()}: ${m.text().slice(0, 200)}`) })
    page.on('pageerror', e => pageErrors.push(String(e.message).slice(0, 200)))
    page.on('requestfailed', r => failedRequests.push(`${r.url()} ${r.failure()?.errorText ?? ''}`.trim()))
    page.on('response', r => { if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url()}`) })
    const slug = (route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'home') + `-${width}`
    const entry = { route, width, screenshot: '', steps: [], problems: {} }
    try {
      await page.goto(new URL(route, base).href, { waitUntil: 'networkidle', timeout: 30_000 }).catch(e => { pageErrors.push(`load: ${String(e.message).split('\n')[0]}`) })
      entry.screenshot = path.relative(cwd, path.join(out, `${slug}.png`))
      await page.screenshot({ path: path.join(out, `${slug}.png`), fullPage: true })
      const found = await page.evaluate(inspect)
      let n = 0
      for (const step of steps[route] || []) {
        n++
        const shot = path.join(out, `${slug}-step${n}.png`)
        const s = { step: JSON.stringify(step), screenshot: path.relative(cwd, shot) }
        try {
          if (step.click) await page.click(step.click, { timeout: 5000 })
          else if (step.fill) await page.fill(step.fill[0], String(step.fill[1]), { timeout: 5000 })
          else if (step.press) await page.keyboard.press(step.press)
          else if (step.goto) await page.goto(new URL(step.goto, base).href, { waitUntil: 'networkidle', timeout: 30_000 })
          else if (step.wait) await page.waitForTimeout(Number(step.wait))
          await page.waitForTimeout(150)
          if (step.press === 'Tab') s.focused = await page.evaluate(() => { const a = document.activeElement; if (!a || a === document.body) return null; const c = getComputedStyle(a); return { tag: a.tagName.toLowerCase(), text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 30), outline: c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0 || c.boxShadow !== 'none' } })
        } catch (e) { s.error = String(e.message).split('\n')[0] }
        await page.screenshot({ path: shot, fullPage: true })
        entry.steps.push(s)
      }
      const after = n ? await page.evaluate(inspect) : null
      if (after) for (const k of Object.keys(found)) found[k] = [...new Set([...found[k], ...after[k]])]
      entry.problems = { consoleErrors, pageErrors, failedRequests: [...new Set(failedRequests)], ...found, stepErrors: entry.steps.filter(s => s.error).map(s => `${s.step}: ${s.error}`) }
    } catch (e) {
      entry.problems = { consoleErrors, pageErrors: [...pageErrors, String(e.message).split('\n')[0]], failedRequests }
    }
    report.pages.push(entry)
    await page.close()
  }
  await browser.close()
  report.status = 'ran'
  report.issues = report.pages.reduce((n, p) => n + Object.values(p.problems).reduce((m, v) => m + v.length, 0), 0)
  stop()
  finish(report, 0)
}

main().catch(e => { const r = { version: VERSION, status: 'not-run', reason: `ui-check failed: ${String(e.message).split('\n')[0]}`, routes, widths, pages: [] }; finish(r, 2) })
