#!/usr/bin/env node
// Tests codex.cjs against a fake `codex` binary (no login, no network): node selftest.cjs
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const script = path.join(__dirname, 'codex.cjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'triad-codex-'))
const fake = path.join(tmp, 'codex')
const calls = path.join(tmp, 'calls.jsonl')
// The fake records its argv and stdin; FAKE says how it behaves.
fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs')
const a = process.argv.slice(2), mode = process.env.FAKE || 'ok'
if (a[0] === '--version') { console.log('codex-cli 0.0.0'); process.exit(0) }
if (a[0] === 'login') { if (mode === 'logged-out') { console.log('Not logged in'); process.exit(1) } console.log('Logged in using ChatGPT'); process.exit(0) }
let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8') } catch {}
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: a, stdin }) + '\\n')
if (mode === 'error') { console.error('Error: usage limit reached'); process.exit(1) }
const o = a.indexOf('-o'); fs.writeFileSync(a[o + 1], 'No problems found.\\n')
`)
fs.chmodSync(fake, 0o755)
const work = path.join(tmp, 'work')
fs.mkdirSync(work)

let failed = 0
const check = (name, cond, detail = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` ${detail}`}`); if (!cond) failed++ }
const run = (args, env = {}) => {
  if (fs.existsSync(calls)) fs.unlinkSync(calls)
  const r = spawnSync(process.execPath, [script, ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, TRIAD_CODEX_BIN: fake, ...env } })
  const call = fs.existsSync(calls) ? JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n').pop()) : undefined
  return { code: r.status, out: r.stdout + r.stderr, call }
}

let r = run(['status'], { TRIAD_CODEX_BIN: path.join(tmp, 'missing') })
check('status: not installed', r.code === 2 && /not installed/.test(r.out), r.out)
r = run(['status'], { FAKE: 'logged-out' })
check('status: not logged in', r.code === 2 && /not logged in/.test(r.out), r.out)
r = run(['status'])
check('status: ready', r.code === 0 && /ready .*ChatGPT/.test(r.out), r.out)

r = run(['review', '--base', 'main'], { FAKE: 'logged-out' })
check('review when logged out does not call codex', r.code === 2 && !r.call, r.out)
r = run(['review', '--base', 'main'])
const a = r.call?.argv ?? []
check('review --base: read-only exec review', r.code === 0 && a.join(' ').startsWith('exec --sandbox read-only --ephemeral -o ') && a.slice(-3).join(' ') === 'review --base main', a.join(' '))
check('review prints the answer', /No problems found/.test(r.out), r.out)
r = run(['review', '--uncommitted', '--focus', 'the retry loop', '--model', 'gpt-x'])
check('review --focus: a prompt on stdin', r.call?.argv.slice(-3).join(' ') === '--model gpt-x -' && /Focus: the retry loop/.test(r.call?.stdin) && /uncommitted/.test(r.call?.stdin), JSON.stringify(r.call))
r = run(['review', '--base', 'main', '--commit', 'abc'])
check('review with two targets is refused', r.code === 2 && !r.call, r.out)
r = run(['design', 'How should the cache be invalidated?', '--file', 'src/cache.ts'])
check('design: question and files on stdin', r.code === 0 && /Question: How should the cache/.test(r.call?.stdin) && /src\/cache\.ts/.test(r.call?.stdin), JSON.stringify(r.call))
r = run(['design'])
check('design without a question is refused', r.code === 2 && /needs a question/.test(r.out), r.out)
r = run(['review', '--base', 'main'], { FAKE: 'error' })
check('a codex error is reported', r.code === 2 && /usage limit reached/.test(r.out), r.out)

const log = fs.readFileSync(path.join(work, '.triad', 'codex', 'runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
check('runs are logged', log.some(l => l.status === 'answered') && log.some(l => l.status === 'not-run'))
check('never bypasses the sandbox', !fs.readFileSync(script, 'utf8').includes("'--dangerously"))

fs.rmSync(tmp, { recursive: true, force: true })
console.log(failed ? `codex selftest: ${failed} failed` : 'codex selftest: OK')
process.exit(failed ? 1 : 0)
