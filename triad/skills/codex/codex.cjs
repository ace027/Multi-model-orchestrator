#!/usr/bin/env node
// Triad's bridge to OpenAI Codex on the user's own ChatGPT subscription: runs the official
// `codex` CLI (which holds the login) non-interactively, read-only, and prints its answer.
//   node codex.cjs status
//   node codex.cjs review [--base BRANCH | --uncommitted | --commit SHA] [--focus "what to look at"]
//   node codex.cjs design "the question" [--file path ...]
// Common: [--model MODEL] [--timeout MINUTES (default 20)]
// The answer goes to stdout and to .triad/codex/<time>-<mode>.md; each run is logged in
// .triad/codex/runs.jsonl. Exit 0: Codex answered. Exit 2: it could not run (the reason is printed).
// Codex never writes files here: every run uses --sandbox read-only.
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const BIN = process.env.TRIAD_CODEX_BIN || 'codex'
const cwd = process.cwd()
const dir = path.join(cwd, '.triad', 'codex')

function parse(argv) {
  const o = { _: [], file: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--uncommitted') o.uncommitted = true
    else if (a === '--file') o.file.push(argv[++i])
    else if (a.startsWith('--')) o[a.slice(2)] = argv[++i]
    else o._.push(a)
  }
  return o
}

function log(entry) {
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(path.join(dir, 'runs.jsonl'), JSON.stringify({ createdAt: Date.now(), ...entry }) + '\n')
}

function fail(mode, reason) {
  log({ mode, status: 'not-run', reason })
  console.log(`codex: not run: ${reason}`)
  process.exit(2)
}

// Installed, and logged in (a ChatGPT sign-in or an API key; `codex login status` says which).
function status() {
  const v = spawnSync(BIN, ['--version'], { encoding: 'utf8', timeout: 20_000 })
  if (v.error || v.status !== 0) return { ok: false, reason: 'the codex CLI is not installed (npm install -g @openai/codex, then codex login and choose Sign in with ChatGPT)' }
  const s = spawnSync(BIN, ['login', 'status'], { encoding: 'utf8', timeout: 20_000 })
  const text = `${s.stdout || ''}${s.stderr || ''}`.split('\n').filter(l => l.trim() && !/^WARNING/.test(l)).join(' ').trim()
  if (s.status !== 0) return { ok: false, reason: `codex is not logged in (run codex login and choose Sign in with ChatGPT)${text ? `: ${text}` : ''}` }
  return { ok: true, version: v.stdout.trim(), login: text }
}

const REVIEW_PROMPT = (target, focus) => [
  'Review the code changes described below as a senior reviewer. Do not modify any files.',
  `Changes: ${target}. Read them with git (git diff, git show) and open the surrounding code as needed.`,
  focus ? `Focus: ${focus}` : '',
  'Report only real problems: bugs, security issues, data loss, broken edge cases, missing error handling, and tests that do not test what they claim.',
  'For each: file:line, severity (high, medium, low), what goes wrong, a concrete failing case, and the fix. If you find nothing worth fixing, say so.',
].filter(Boolean).join('\n')

const DESIGN_PROMPT = (question, files) => [
  'You are consulted for an independent design opinion on this repository. Do not modify any files.',
  `Question: ${question}`,
  files.length ? `Start from these files: ${files.join(', ')}` : '',
  'Read the code you need. Answer with: your recommendation, the alternatives you considered and why not, the risks, and the concrete steps to carry it out. Keep it under 600 words.',
].filter(Boolean).join('\n')

function run(mode, args, stdinText, minutes) {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const last = path.join(dir, `${stamp}-${mode}.md`)
  const full = ['exec', '--sandbox', 'read-only', '--ephemeral', '-o', last, ...args]
  return new Promise(resolve => {
    const child = spawn(BIN, full, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => { child.kill('SIGTERM'); out += `\n(timed out after ${minutes} min)` }, minutes * 60_000)
    child.on('error', e => { clearTimeout(timer); resolve({ code: 1, out: String(e.message), last }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, last }) })
    child.stdin.end(stdinText ?? '')
  })
}

async function main() {
  const o = parse(process.argv.slice(2))
  const mode = o._[0]
  if (mode === 'status') {
    const s = status()
    console.log(s.ok ? `codex: ready (${s.version}; ${s.login})` : `codex: not available: ${s.reason}`)
    process.exit(s.ok ? 0 : 2)
  }
  if (mode !== 'review' && mode !== 'design') {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 11).join('\n'))
    process.exit(mode ? 2 : 0)
  }
  const s = status()
  if (!s.ok) fail(mode, s.reason)
  const model = o.model ? ['--model', o.model] : []
  let args, stdinText, target
  if (mode === 'review') {
    const targets = [o.base && `--base`, o.uncommitted && '--uncommitted', o.commit && '--commit'].filter(Boolean)
    if (targets.length > 1) fail(mode, 'give one of --base, --uncommitted, --commit')
    target = o.base ? `the branch against ${o.base} (git diff ${o.base}...HEAD)` : o.commit ? `commit ${o.commit} (git show ${o.commit})` : 'the uncommitted changes (git diff HEAD, plus untracked files)'
    // codex's own review mode takes a target or custom instructions, not both: with --focus, ask in a prompt.
    if (o.focus) { args = [...model, '-']; stdinText = REVIEW_PROMPT(target, o.focus) }
    else args = [...model, 'review', ...(o.base ? ['--base', o.base] : o.commit ? ['--commit', o.commit] : ['--uncommitted'])]
  } else {
    const question = o._.slice(1).join(' ').trim()
    if (!question) fail(mode, 'design needs a question')
    target = question.slice(0, 120)
    args = [...model, '-']
    stdinText = DESIGN_PROMPT(question, o.file.filter(Boolean))
  }
  const minutes = Number(o.timeout) > 0 ? Number(o.timeout) : 20
  const r = await run(mode, args, stdinText, minutes)
  const answer = fs.existsSync(r.last) ? fs.readFileSync(r.last, 'utf8').trim() : ''
  if (r.code !== 0 || !answer) {
    const tail = r.out.split('\n').filter(l => l.trim() && !/^WARNING/.test(l)).slice(-5).join(' | ')
    fail(mode, `codex exited ${r.code}${tail ? `: ${tail}` : ''}`)
  }
  log({ mode, status: 'answered', target, answer: path.relative(cwd, r.last), chars: answer.length })
  console.log(`codex ${mode} (${target}); saved to ${path.relative(cwd, r.last)}\n\n${answer}`)
}

main().catch(e => fail('error', String(e.message || e)))
