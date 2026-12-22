#!/usr/bin/env node
// Triad's tester harness: runs scenarios against a running app in Chromium and records what
// happened, so the verdict rests on what was seen. Usage:
//   node browse.cjs --run RUN.json scenarios.cjs [--only NAME]
//   node browse.cjs --run RUN.json --peek /path [--as ROLE] [--width 1280]
// RUN.json (written by Triad): { root, dir, url, kind, hosts, logins, logs, env }. Each scenario adds a
// line to <dir>/results.jsonl; screenshots go to <dir>/shots/. Exit 0: it ran (read the results);
// 2: it could not run.
'use strict'
const fs = require('fs')
const path = require('path')
const { loadPlaywright, launch } = require('../skills/ui-debug/pw.cjs')

const argv = process.argv.slice(2)
const args = { _: [] }
for (let i = 0; i < argv.length; i++) argv[i].startsWith('--') ? args[argv[i].slice(2)] = argv[++i] : args._.push(argv[i])
const die = m => { console.error(`tester: could not run: ${m}`); process.exit(2) }
if (!args.run) die('--run RUN.json is missing')
let run
try { run = JSON.parse(fs.readFileSync(args.run, 'utf8')) } catch (e) { die(`${args.run}: ${e.message}`) }
const shots = path.join(run.dir, 'shots')
fs.mkdirSync(shots, { recursive: true })
const rel = p => path.relative(run.root, p)
const line = e => String((e && e.message) || e).replace(/\u001b\[[0-9;]*m/g, '').split('\n').slice(0, 2).join(' ').trim()

// Test login values: the environment first, then the ignored env file.
const env = {}
try {
  for (const l of fs.readFileSync(run.env, 'utf8').split('\n')) {
    const m = l.match(/^\s*(?:export\s+)?(\w+)=(.*)$/)
    if (m) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2')
  }
} catch { /* no env file */ }
Object.assign(env, process.env)
const used = new Set()
function value(v) {
  const m = String(v).match(/^\$(\w+)$/)
  if (!m) return String(v)
  if (env[m[1]] === undefined) throw new Error(`$${m[1]} is not set (environment or .triad/tester.env)`)
  if (env[m[1]].length > 3) used.add(env[m[1]])
  return env[m[1]]
}
const hide = s => { for (const v of used) s = s.split(v).join('***'); return s }

const hosts = new Set(run.hosts)
const hostOf = u => { try { return new URL(u).hostname.toLowerCase() } catch { return '' } }
const mayReach = u => hosts.has(hostOf(u))
const STATIC = new Set(['font', 'stylesheet', 'image', 'script', 'media'])

function target(page, t) {
  const m = String(t).match(/^(button|link|label|text|testid|tab|checkbox|menuitem|option|heading):(.+)$/s)
  if (!m) return page.locator(t).first()
  const [, kind, name] = m
  if (kind === 'label') return page.getByLabel(name).first()
  if (kind === 'text') return page.getByText(name).first()
  if (kind === 'testid') return page.getByTestId(name).first()
  // An exact name wins over a longer one that contains it.
  return page.getByRole(kind, { name, exact: true }).or(page.getByRole(kind, { name })).first()
}

// For see and gone: a named target or a #id, .class or [attr] selector; anything else is text on the page.
const seen = x => (/^(button|link|label|text|testid|tab|checkbox|menuitem|option|heading):|^[#.[]/.test(x) ? x : `text:${x}`)

const LOG_ERROR = /\b(ERROR|CRITICAL|FATAL|panic(ked)?|Traceback|Unhandled\w*|Uncaught)\b|\b\w+(Error|Exception):/
const sizes = () => Object.fromEntries((run.logs || []).map(f => { try { return [f, fs.statSync(f).size] } catch { return [f, 0] } }))
function newLogErrors(before) {
  const out = []
  for (const f of run.logs || []) {
    try {
      const all = fs.readFileSync(f)
      const at = all.length < before[f] ? 0 : before[f]
      out.push(...all.subarray(at).toString('utf8').split('\n').filter(l => LOG_ERROR.test(l)).map(l => l.trim().slice(0, 300)))
    } catch { /* not written yet */ }
  }
  return [...new Set(out)].slice(0, 20)
}

async function open(browser, width, rec) {
  const ctx = await browser.newContext({
    viewport: { width, height: width < 800 ? 844 : 800 }, ...(width < 800 ? { isMobile: true, hasTouch: true } : {}),
    ignoreHTTPSErrors: true, serviceWorkers: 'block', baseURL: run.url,
  })
  // Only the app's own hosts can be reached; other sites may serve fonts, images and scripts.
  await ctx.route('**/*', r => {
    const q = r.request(), u = q.url()
    if (mayReach(u) || (q.method() === 'GET' && STATIC.has(q.resourceType()))) return r.continue()
    rec.blockedHosts.push(`${q.method()} ${hostOf(u)}`)
    return r.abort('blockedbyclient')
  })
  if (ctx.routeWebSocket) await ctx.routeWebSocket(u => !mayReach(u.href), ws => { rec.blockedHosts.push(`WS ${hostOf(ws.url())}`); ws.close() })
  const page = await ctx.newPage()
  const watch = p => {
    p.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text().slice(0, 300)) })
    p.on('pageerror', e => rec.pageErrors.push(line(e).slice(0, 300)))
    p.on('requestfailed', q => { if (mayReach(q.url()) && !/ERR_ABORTED/.test(q.failure()?.errorText ?? '')) rec.failedRequests.push(`${q.method()} ${q.url()} ${q.failure()?.errorText ?? ''}`.trim()) })
    p.on('response', r => { if (r.status() >= 400 && mayReach(r.url())) rec.failedRequests.push(`${r.status()} ${r.request().method()} ${r.url()}`) })
  }
  watch(page)
  ctx.on('page', p => { if (p !== page) watch(p) })
  return { ctx, page }
}

const settle = p => p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})

function api(state, name, r) {
  const T = 8000
  const step = (text, fn) => async (...a) => { r.steps.push(hide(text(...a))); const v = await fn(...a); return v }
  const abs = u => { const x = new URL(u, run.url).href; if (!mayReach(x)) throw new Error(`${hostOf(x)} is not a host these tests may reach`); return x }
  const t = {
    get page() { return state.page },
    goto: step(u => `go to ${u}`, async u => { await state.page.goto(abs(u), { waitUntil: 'load', timeout: 30000 }); await settle(state.page) }),
    click: step(x => `click ${x}`, async x => { await target(state.page, x).click({ timeout: T }); await settle(state.page) }),
    dblclick: step(x => `double-click ${x}`, async x => { await target(state.page, x).dblclick({ timeout: T }); await settle(state.page) }),
    fill: step((x, v) => `type "${v}" into ${x}`, async (x, v) => target(state.page, x).fill(value(v), { timeout: T })),
    select: step((x, v) => `choose ${v} in ${x}`, async (x, v) => target(state.page, x).selectOption(v, { timeout: T })),
    check: step(x => `tick ${x}`, async x => target(state.page, x).check({ timeout: T })),
    press: step(k => `press ${k}`, async k => { await state.page.keyboard.press(k); await settle(state.page) }),
    hover: step(x => `hover ${x}`, async x => target(state.page, x).hover({ timeout: T })),
    upload: step((x, f) => `upload to ${x}`, async (x, f) => target(state.page, x).setInputFiles(f, { timeout: T })),
    reload: step(() => 'refresh the page', async () => { await state.page.reload({ timeout: 30000 }); await settle(state.page) }),
    back: step(() => 'press the back button', async () => { await state.page.goBack({ timeout: 30000 }); await settle(state.page) }),
    wait: ms => state.page.waitForTimeout(Number(ms)),
    see: (x, ms = 5000) => target(state.page, seen(x)).waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false),
    gone: (x, ms = 5000) => target(state.page, seen(x)).waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false),
    count: x => state.page.locator(x).count(),
    value: x => target(state.page, x).inputValue({ timeout: T }),
    async expect(what, ok, detail) {
      const c = { name: String(what), ok: !!(await ok) }
      if (detail !== undefined) c.detail = hide(String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500))
      r.checks.push(c)
      if (!c.ok) await t.shot('failed')
      return c.ok
    },
    async shot(label) {
      const f = path.join(shots, `${name}-${r.shots.length + 1}-${String(label ?? 'shot').replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.png`)
      await state.page.screenshot({ path: f, fullPage: true }).then(() => r.shots.push(rel(f)), () => {})
      return rel(f)
    },
    async request(method, u, o = {}) {
      r.steps.push(`${method} ${u}`)
      const res = await state.ctx.request.fetch(abs(u), { method, data: o.data, headers: o.headers, maxRedirects: 0, failOnStatusCode: false, timeout: 30000 })
      const text = await res.text()
      let json
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      if (res.status() >= 500) r.failedRequests.push(`${res.status()} ${method} ${abs(u)}`)
      return { status: res.status(), headers: res.headers(), text, json }
    },
    async login(role) {
      const l = run.logins[role]
      if (!l) throw new Error(`no login "${role}" in the tester settings`)
      r.steps.push(`sign in as ${role}`)
      for (const s of l.steps) {
        const [k, v] = Object.entries(s)[0]
        const p = state.page
        if (k === 'goto') { await p.goto(abs(v), { timeout: 30000 }); await settle(p) }
        else if (k === 'fill') await target(p, v[0]).fill(value(v[1]), { timeout: T })
        else if (k === 'click') { await target(p, v).click({ timeout: T }); await settle(p) }
        else if (k === 'press') { await p.keyboard.press(v); await settle(p) }
        else if (k === 'wait') await p.waitForTimeout(Number(v))
        else if (k === 'see') { if (!(await t.see(v, 15000))) throw new Error(`login ${role}: "${v}" did not appear`) }
        else throw new Error(`login ${role}: unknown step ${k}`)
      }
    },
  }
  return t
}

const blank = () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], blockedHosts: [] })

async function scenario(browser, s) {
  const slug = String(s.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'scenario'
  const r = { name: s.name, criterion: s.criterion, kind: s.kind, as: s.as, width: s.width || (s.kind === 'mobile' ? 390 : 1280), ok: false, checks: [], shots: [], steps: [], ...blank() }
  const logs = sizes()
  const state = await open(browser, r.width, r)
  const t = api(state, slug, r)
  let timer
  try {
    const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('the scenario took over 2 minutes')), 120000) })
    await Promise.race([limit, (async () => { if (s.as) await t.login(s.as); await s.run(t) })()])
  } catch (e) { r.error = hide(line(e)) } finally { clearTimeout(timer) }
  if (run.kind !== 'api') await t.shot(r.error ? 'error' : 'end')
  await state.ctx.close().catch(() => {})
  await new Promise(x => setTimeout(x, 200))
  r.serverErrors = newLogErrors(logs)
  for (const k of ['consoleErrors', 'pageErrors', 'failedRequests', 'blockedHosts']) r[k] = [...new Set(r[k])].slice(0, 20).map(hide)
  r.ok = !r.error && r.checks.length > 0 && r.checks.every(c => c.ok)
  r.at = Date.now()
  fs.appendFileSync(path.join(run.dir, 'results.jsonl'), JSON.stringify(r) + '\n')
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} (${r.criterion ?? '-'}, ${r.kind ?? '-'}, ${r.width}px${r.as ? `, as ${r.as}` : ''})`)
  for (const c of r.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`)
  if (r.error) console.log(`  error: ${r.error}`)
  if (!r.checks.length && !r.error) console.log('  nothing was checked: use t.expect')
  for (const [k, label] of [['pageErrors', 'uncaught'], ['consoleErrors', 'console'], ['failedRequests', 'request'], ['serverErrors', 'server log'], ['blockedHosts', 'blocked host']]) for (const x of r[k]) console.log(`  ${label}: ${x}`)
  if (r.shots.length) console.log(`  screenshots: ${r.shots.join(' ')}`)
  return r.ok
}

async function peek(browser) {
  const width = Number(args.width || 1280)
  const r = { checks: [], shots: [], steps: [], ...blank() }
  const state = await open(browser, width, r)
  const t = api(state, 'peek', r)
  if (args.as) await t.login(args.as)
  await t.goto(args.peek)
  console.log(`at ${state.page.url()} (title: ${await state.page.title()})`)
  const body = state.page.locator('body')
  const tree = body.ariaSnapshot ? await body.ariaSnapshot().catch(() => undefined) : undefined
  console.log((tree ?? await body.innerText()).slice(0, 12000))
  for (const k of ['pageErrors', 'consoleErrors', 'failedRequests', 'blockedHosts']) for (const x of new Set(r[k])) console.log(`${k}: ${hide(x)}`)
  const f = path.join(shots, `peek-${args.peek.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'home'}${args.as ? `-${args.as}` : ''}-${width}.png`)
  await state.page.screenshot({ path: f, fullPage: true })
  console.log(`screenshot: ${rel(f)}`)
  await state.ctx.close()
}

async function main() {
  const { pw, cache, error } = loadPlaywright(run.root)
  if (!pw) die(`Playwright is not available${error ? ` (${error})` : ''}`)
  let browser
  try { browser = await launch(pw, cache) } catch (e) { die(`Chromium did not start: ${line(e)}`) }
  try {
    if (args.peek) return await peek(browser)
    if (!args._.length) die('name a scenarios file, or --peek /path')
    let list = args._.flatMap(f => { const m = require(path.resolve(f)); return Array.isArray(m) ? m : [m] })
    if (args.only) list = list.filter(s => s.name === args.only)
    if (!list.length) die('no scenario to run')
    let ok = 0
    for (const s of list) {
      if (!s || !s.name || typeof s.run !== 'function') die('each scenario needs a name and run: async t => {...}')
      if (await scenario(browser, s)) ok++
    }
    console.log(`${ok}/${list.length} scenarios passed`)
  } finally { await browser.close().catch(() => {}) }
}
main().catch(e => die(hide(line(e))))
