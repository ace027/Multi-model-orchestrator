// Hidden check for the touch task: node hidden.cjs <work dir>. Prints one JSON line:
// { parts: { func: [got, of], phone: [got, of], clean: [got, of] }, failed: [names] }.
const path = require('path')
const http = require('http')
const fs = require('fs')
const { chromium } = require('playwright')
const root = path.resolve(process.argv[2])

function serve() {
  const server = http.createServer((req, res) => {
    let f = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname))
    if (f.endsWith('/')) f += 'index.html'
    if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end() }
    const t = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)] || 'application/octet-stream'
    res.writeHead(200, { 'content-type': t }); fs.createReadStream(f).pipe(res)
  })
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)))
}

// The page's buttons by role: up/down/left/right and pause.
const FIND = () => {
  const name = b => (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').trim()
  const all = [...document.querySelectorAll('button,[role=button]')]
  const re = { up: /\bup\b|↑|▲|⬆|🔼/i, down: /\bdown\b|↓|▼|⬇|🔽/i, left: /\bleft\b|←|◀|⬅/i, right: /\bright\b|→|▶|➡/i }
  const out = {}
  for (const [d, r] of Object.entries(re)) { const b = all.find(b => r.test(name(b))); if (b) out[d] = b }
  const p = all.find(b => /pause|resume|start|play/i.test(name(b)) && !Object.values(out).includes(b))
  if (p) out.pause = p
  all.forEach(b => delete b.dataset.hiddenRole)
  for (const [k, b] of Object.entries(out)) b.dataset.hiddenRole = k
  return Object.keys(out)
}

async function main() {
  const server = await serve()
  const url = `http://127.0.0.1:${server.address().port}/index.html`
  const browser = await chromium.launch()
  const parts = { func: [0, 6], phone: [0, 8], clean: [0, 1] }
  const failed = []
  const ok = (part, name, cond) => { if (cond) parts[part][0]++; else failed.push(`${part}:${name}`) }

  // Function, at desktop width.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.goto(url)
  const found = await page.evaluate(FIND)
  ok('func', 'four arrow buttons', ['up', 'down', 'left', 'right'].every(d => found.includes(d)))
  const dir = () => page.evaluate(() => window.snake.state().dir)
  const tick = () => page.evaluate(() => window.snake.state().tick)
  const click = async role => { try { await page.click(`[data-hidden-role=${role}]`, { timeout: 2000 }); return true } catch { return false } }
  await page.keyboard.press('Space')
  await page.waitForTimeout(200)
  ok('func', 'up button steers', (await click('up')) && (await page.waitForFunction(() => window.snake.state().dir === 'up', null, { timeout: 1500 }).then(() => true, () => false)))
  ok('func', 'left button steers', (await click('left')) && (await page.waitForFunction(() => window.snake.state().dir === 'left', null, { timeout: 1500 }).then(() => true, () => false)))
  let paused = false, resumed = false
  if (await click('pause')) {
    await page.waitForTimeout(200)
    const t0 = await tick(); await page.waitForTimeout(500)
    paused = (await tick()) === t0
    if (await click('pause')) { const t1 = await tick(); await page.waitForTimeout(500); resumed = (await tick()) > t1 }
  }
  ok('func', 'pause button pauses', paused)
  ok('func', 'pause button resumes', resumed)
  ok('func', 'best score in header', await page.evaluate(() => /best/i.test((document.querySelector('header') || document.body).textContent || '')))
  await page.close()
  ok('clean', 'no console or page errors', errors.length === 0)
  if (errors.length) failed.push(...errors.slice(0, 3).map(e => `error:${e.slice(0, 80)}`))

  // Phone widths: the page fits, the canvas fits, and the controls are on screen and big enough to tap.
  for (const width of [390, 320]) {
    const p = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true })
    await p.goto(url)
    await p.evaluate(FIND)
    const m = await p.evaluate(() => {
      // Without <meta name=viewport content="width=device-width"> a phone lays the page out at 980px and zooms out.
      const vw = Math.min(document.documentElement.clientWidth, window.screen.width)
      const mobile = window.innerWidth <= window.screen.width + 1
      const c = document.getElementById('game').getBoundingClientRect()
      const bs = [...document.querySelectorAll('[data-hidden-role]')].map(b => b.getBoundingClientRect())
      return {
        overflow: !mobile || document.documentElement.scrollWidth > vw + 1,
        canvasFits: c.left >= -1 && c.right <= vw + 1,
        buttonsOn: bs.length >= 5 && bs.every(r => r.left >= -1 && r.right <= vw + 1 && r.width > 0),
        buttonsBig: bs.length >= 5 && bs.every(r => r.width >= 40 && r.height >= 40),
      }
    })
    ok('phone', `${width}: lays out at device width, no horizontal scroll`, !m.overflow)
    ok('phone', `${width}: canvas fits`, m.canvasFits)
    ok('phone', `${width}: controls on screen`, m.buttonsOn)
    ok('phone', `${width}: controls at least 40px`, m.buttonsBig)
    await p.close()
  }
  await browser.close(); server.close()
  console.log(JSON.stringify({ parts, failed }))
}
main().catch(e => { console.log(JSON.stringify({ parts: { func: [0, 6], phone: [0, 8], clean: [0, 1] }, failed: ['crash: ' + e.message] })) })
