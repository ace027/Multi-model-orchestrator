#!/usr/bin/env node
// Triad's bridge to OpenAI Codex on the user's own ChatGPT subscription: runs the official
// `codex` CLI (which holds the login) non-interactively and read-only.
// Named agents (a Codex session the orchestrator keeps talking to):
//   node codex.cjs start <name> --role review|design [--model M] [--message-file F | message...]
//   node codex.cjs send <name> [--message-file F | message...]
//   node codex.cjs list | end <name>
// One-shot runs: node codex.cjs review [--base B | --uncommitted | --commit SHA] [--focus "..."]
//                node codex.cjs design "question" [--file path ...]
// Also: node codex.cjs status. Options: --timeout MINUTES (default 20).
// Answers go to stdout and .triad/codex/; agents live in .triad/codex/agents.json and each run
// is logged in .triad/codex/runs.jsonl. Exit 0: Codex answered. Exit 2: it could not (reason printed).
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const BIN = process.env.TRIAD_CODEX_BIN || 'codex'
const cwd = process.cwd()
const dir = path.join(cwd, '.triad', 'codex')
const REGISTRY = path.join(dir, 'agents.json')
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/i
// Every run is read-only; exec-level flags apply to resumed sessions too.
const BASE = ['exec', '--sandbox', 'read-only']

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

const agents = () => { try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')) } catch { return {} } }
const saveAgents = a => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(REGISTRY, JSON.stringify(a, null, 2) + '\n') }

// Installed, and logged in (a ChatGPT sign-in or an API key; `codex login status` says which).
function status() {
  const v = spawnSync(BIN, ['--version'], { encoding: 'utf8', timeout: 20_000 })
  if (v.error || v.status !== 0) return { ok: false, reason: 'the codex CLI is not installed (npm install -g @openai/codex, then codex login and choose Sign in with ChatGPT)' }
  const s = spawnSync(BIN, ['login', 'status'], { encoding: 'utf8', timeout: 20_000 })
  const text = `${s.stdout || ''}${s.stderr || ''}`.split('\n').filter(l => l.trim() && !/^WARNING/.test(l)).join(' ').trim()
  if (s.status !== 0) return { ok: false, reason: `codex is not logged in (run codex login and choose Sign in with ChatGPT)${text ? `: ${text}` : ''}` }
  return { ok: true, version: v.stdout.trim(), login: text }
}

const ROLE = {
  review: 'You are a code reviewer working with Triad\'s orchestrator (another AI model) on this repository. You may read files and run read-only commands; never modify files. When asked to review, report only real problems (bugs, security issues, data loss, broken edge cases, missing error handling, tests that do not test what they claim), each with file:line, severity (high, medium, low), what goes wrong, a concrete failing case and the fix; if nothing is worth fixing, say so. The orchestrator may come back with follow-up questions or a revised change: answer those directly.',
  design: 'You are a design consultant working with Triad\'s orchestrator (another AI model) on this repository. You may read files and run read-only commands; never modify files. Give your recommendation, the alternatives you considered and why not, the risks, and concrete steps; keep answers under 600 words. The orchestrator may push back or ask follow-ups: engage with its reasoning and change your view only for a reason.',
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

// Runs codex with `args` after the read-only exec flags; the prompt goes on stdin. With --json
// the event stream is read for the session id (the thread.started event).
function run(label, args, stdinText, minutes) {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const last = path.join(dir, `${stamp}-${label}.md`)
  const full = [...BASE, '--json', '-o', last, ...args]
  return new Promise(resolve => {
    const child = spawn(BIN, full, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    const timer = setTimeout(() => { child.kill('SIGTERM'); err += `\n(timed out after ${minutes} min)` }, minutes * 60_000)
    child.on('error', e => { clearTimeout(timer); resolve({ code: 1, out, err: String(e.message), last }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err, last }) })
    child.stdin.end(stdinText ?? '')
  })
}

function sessionId(jsonl) {
  for (const line of jsonl.split('\n')) {
    try {
      const e = JSON.parse(line)
      if (e && e.type === 'thread.started' && e.thread_id) return String(e.thread_id)
    } catch {}
  }
  return undefined
}

function answerOf(r, mode) {
  const answer = fs.existsSync(r.last) ? fs.readFileSync(r.last, 'utf8').trim() : ''
  if (r.code !== 0 || !answer) {
    const tail = `${r.err}\n${r.out}`.split('\n').filter(l => l.trim() && !/^WARNING/.test(l) && !/^\{/.test(l)).slice(-5).join(' | ')
    fail(mode, `codex exited ${r.code}${tail ? `: ${tail}` : ''}`)
  }
  return answer
}

const messageOf = o => (o['message-file'] ? fs.readFileSync(path.resolve(cwd, o['message-file']), 'utf8') : o._.slice(2).join(' ')).trim()

async function main() {
  const o = parse(process.argv.slice(2))
  const mode = o._[0]
  const minutes = Number(o.timeout) > 0 ? Number(o.timeout) : 20
  const model = o.model ? ['--model', o.model] : []
  if (mode === 'status') {
    const s = status()
    console.log(s.ok ? `codex: ready (${s.version}; ${s.login})` : `codex: not available: ${s.reason}`)
    process.exit(s.ok ? 0 : 2)
  }
  if (mode === 'list') {
    const a = agents()
    const names = Object.keys(a)
    console.log(names.length ? names.map(n => `${n}: ${a[n].role}, ${a[n].turns} turn(s), session ${a[n].id}`).join('\n') : 'no Codex agents')
    return
  }
  if (mode === 'end') {
    const a = agents(), name = o._[1]
    if (!a[name]) fail(mode, `no Codex agent named ${name}`)
    delete a[name]; saveAgents(a)
    log({ mode, status: 'ended', agent: name })
    console.log(`codex agent ${name} ended`)
    return
  }
  if (!['review', 'design', 'start', 'send'].includes(mode)) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 13).join('\n'))
    process.exit(mode ? 2 : 0)
  }
  const s = status()
  if (!s.ok) fail(mode, s.reason)

  if (mode === 'start' || mode === 'send') {
    const name = o._[1] || ''
    const message = messageOf(o)
    if (!NAME.test(name)) fail(mode, 'give the agent a name of letters, digits and dashes (at most 32)')
    if (!message) fail(mode, 'give a message (text after the name, or --message-file)')
    const a = agents()
    if (mode === 'start') {
      const role = o.role || 'review'
      if (!ROLE[role]) fail(mode, 'the role is review or design')
      if (a[name]) fail(mode, `a Codex agent named ${name} exists; send to it, or end it first`)
      const r = await run(`${name}-1`, [...model, '-'], `${ROLE[role]}\n\n${message}`, minutes)
      const answer = answerOf(r, mode)
      const id = sessionId(r.out)
      if (!id) fail(mode, 'codex answered but reported no session id, so the agent cannot be resumed')
      a[name] = { id, role, model: o.model, createdAt: Date.now(), turns: 1 }
      saveAgents(a)
      log({ mode, status: 'answered', agent: name, session: id, answer: path.relative(cwd, r.last) })
      console.log(`codex agent ${name} (${role}, session ${id}) answered; saved to ${path.relative(cwd, r.last)}\n\n${answer}`)
      return
    }
    const agent = a[name]
    if (!agent) fail(mode, `no Codex agent named ${name}; start it first`)
    const r = await run(`${name}-${agent.turns + 1}`, [...(o.model || agent.model ? ['--model', o.model || agent.model] : []), 'resume', agent.id, '-'], message, minutes)
    const answer = answerOf(r, mode)
    agent.turns++
    saveAgents(a)
    log({ mode, status: 'answered', agent: name, session: agent.id, answer: path.relative(cwd, r.last) })
    console.log(`codex agent ${name} (turn ${agent.turns}) answered; saved to ${path.relative(cwd, r.last)}\n\n${answer}`)
    return
  }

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
  const r = await run(mode, ['--ephemeral', ...args], stdinText, minutes)
  const answer = answerOf(r, mode)
  log({ mode, status: 'answered', target, answer: path.relative(cwd, r.last), chars: answer.length })
  console.log(`codex ${mode} (${target}); saved to ${path.relative(cwd, r.last)}\n\n${answer}`)
}

main().catch(e => fail('error', String(e.message || e)))
