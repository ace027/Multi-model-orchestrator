// Runs the tester (tester.ts): starts the app from the current code, has the
// tester agent use it in a browser, computes the verdict, routes failures to a
// coder and tests again, up to MAX_ROUNDS; and /triad:missed on the same parts.
import { commit, dirtyFiles, revert, runVerification, type Agents } from './build.ts'
import { loadPhase, loadProject, today, type Io } from './io.ts'
import { pad2, updateState, verificationCommands } from './planning.ts'
import { BY_ID } from './registry.ts'
import { classifyFailure } from './resilience.ts'
import { detectTestCommand } from './ship.ts'
import { specPath } from './spec.ts'
import { parseReply } from '../policy.ts'
import {
  ENV_FILE, MAX_ROUNDS, MISSED_FILE, RULES_FILE, TEST_DIR, addMissed, addRule, allowedHosts, checkConfig, configOf, fixFailuresBrief, gaps, isTestFile, jsonIn, judge, mergeRules, missedFixBrief,
  missedLine, parseMissed, parseReport, parseRepro, parseResults, parseRules, regressionBrief, renderTest, reproBrief, ruleProblem, testerBrief, whyBrief,
  type BriefContext, type Failure, type Recorded, type Repro, type Spec, type TesterConfig, type TesterReport,
} from './tester.ts'

export type TestCtx = {
  io: Io
  agents: Agents
  harness: string // absolute path of tester/browse.cjs
  sharedRules: string[] // the plugin's tester/RULES.md and the approved rules of the session's other repos
  repo?: (name: string) => Io | undefined // another repo of the session
  approved?: (rule: string) => boolean // the user picked "Add" on a question quoting the rule
  log?: (line: string) => void
}

const isCode = (f: string) => !f.startsWith('.triad/') && !f.startsWith('.planning/')
const QA = () => BY_ID.get('testing-qa-verification-specialist')!
const DEV = () => BY_ID.get('engineering-senior-developer')!
const APP = `${TEST_DIR}/app`
const say = (ctx: TestCtx, s: string) => (ctx.log ?? (() => {}))(s)
const tail = (s: string, n = 12) => s.trimEnd().split('\n').slice(-n).join('\n')
const withEnv = (cmd: string) => `set -a; [ -f ${ENV_FILE} ] && . ./${ENV_FILE}; set +a\n${cmd}`
const headOf = async (io: Io) => { const r = await io.run(['git', 'rev-parse', 'HEAD']); return r.exitCode === 0 ? r.stdout.trim() : '' }

// --- the app ---

// Kills what an earlier start left (this session's or a cut-off one's).
async function stopOne(io: Io, cfg: TesterConfig): Promise<void> {
  await io.run(['bash', '-c', 'p=$(cat "$1/pid" 2>/dev/null); if [ -n "$p" ] && grep -qs "$1" "/proc/$p/cmdline"; then kill -TERM -- "-$p" 2>/dev/null; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$p" 2>/dev/null || break; sleep 0.5; done; kill -KILL -- "-$p" 2>/dev/null; fi; rm -f "$1/pid"', 'stop', `${io.root}/${APP}`]).catch(() => undefined)
  if (cfg.stop) await io.run(['bash', '-c', withEnv(cfg.stop)], { timeoutMs: 180_000 }).catch(() => undefined)
}

const PROBE = 'c=$(curl -sk --noproxy localhost,.localhost,127.0.0.1 -o /dev/null -w "%{http_code}" --max-time 5 "$1"); [ "$c" != 000 ] && echo "BUSY $c" || echo FREE'
const WAIT = 'end=$((SECONDS + $2)); while [ $SECONDS -lt $end ]; do c=$(curl -sk --noproxy localhost,.localhost,127.0.0.1 -o /dev/null -w "%{http_code}" --max-time 5 "$1"); case "$c" in 2*|3*) echo READY; exit 0;; esac; e=$(cat "$3/exit" 2>/dev/null); if [ -n "$e" ] && [ "$e" != 0 ]; then echo "EXITED $e"; exit 0; fi; sleep 1; done; echo "TIMEOUT last answer $c"'

type Started = { error: string } | { proof: string; log: string }

async function startOne(ctx: TestCtx, io: Io, cfg: TesterConfig): Promise<Started> {
  await stopOne(io, cfg)
  // Whatever already answers there is not this build.
  if (cfg.start) {
    for (const u of new Set([cfg.url, cfg.ready])) {
      const p = await io.run(['bash', '-c', PROBE, 'probe', u])
      if (p.stdout.includes('BUSY')) return { error: `something else already answers at ${u}, so the test could hit a stale build. Stop it, or give the tester its own port.` }
    }
  }
  const head = await headOf(io)
  const dirty = [...await dirtyFiles(io)].filter(isCode)
  const log = `${io.root}/${APP}/server.log`
  const before = [cfg.setup, cfg.deploy].filter((x): x is string => !!x)
  if (before.length) {
    say(ctx, `preparing the app: ${before.join(' ; ')}`)
    const rs = await runVerification(io, before.map(c => withEnv(`export TRIAD_COMMIT=${head}\n${c}`)), undefined, 'prepare the app under test')
    const bad = rs.findIndex(r => !r.passed)
    if (bad >= 0) return { error: `\`${before[bad]}\` failed (exit ${rs[bad]!.exitCode}):\n${tail(rs[bad]!.output ?? '')}` }
  }
  if (cfg.start) {
    await io.write(`${APP}/cmd.sh`, `${withEnv(`export TRIAD_COMMIT=${head}\n${cfg.start}`)}\n`)
    await io.write(`${APP}/run.sh`, ['#!/usr/bin/env bash', 'cd "$(dirname "$0")/../../.." || exit 1', `D=${APP}`, 'rm -f "$D/exit"; echo $$ > "$D/pid"', 'bash "$D/cmd.sh" > "$D/server.log" 2>&1 < /dev/null', 'echo $? > "$D/exit"', ''].join('\n'))
    await io.run(['rm', '-f', `${io.root}/${APP}/exit`])
    say(ctx, `starting the app: ${cfg.start}`)
    await io.run(['bash', '-c', 'setsid nohup bash "$1" > /dev/null 2>&1 < /dev/null &', 'start', `${io.root}/${APP}/run.sh`], { timeoutMs: 30_000 })
  }
  const w = await io.run(['bash', '-c', WAIT, 'wait', cfg.ready, String(Math.round(cfg.readyMinutes * 60)), `${io.root}/${APP}`], { timeoutMs: Math.round(cfg.readyMinutes * 60_000) + 20_000 })
  if (!w.stdout.includes('READY')) {
    const out = tail((await io.read(`${APP}/server.log`)) ?? '')
    return { error: `the app did not come up at ${cfg.ready} (${w.stdout.trim() || 'no answer'})${out ? `. Its last output:\n${out}` : ''}` }
  }
  let version = ''
  if (cfg.version) {
    const v = await io.run(['bash', '-c', withEnv(cfg.version)], { timeoutMs: 60_000 })
    const got = v.stdout.match(/\b[0-9a-f]{7,64}\b/g) ?? []
    if (v.exitCode !== 0 || !head || !got.some(g => head.startsWith(g))) return { error: `stale build: the app at ${cfg.url} reports ${got[0] ?? 'no commit'}, but the code is at ${head.slice(0, 10)}` }
    if (cfg.deploy && dirty.length) return { error: `the deployed build cannot hold uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit them first` }
    version = '; it reports that commit itself'
  }
  return { log, proof: `${cfg.start ? 'started by Triad' : 'deployed by Triad'} from ${head.slice(0, 10) || 'this checkout'}${dirty.length ? ` plus ${dirty.length} uncommitted file(s)` : ''}${cfg.start ? ', with nothing answering at the address before' : ''}${version}` }
}

export type Running = { proof: string; log: string; logs: string[]; others: string[]; hosts: string[] }

// Starts the app (after the repos it runs with), runs fn, and always stops them.
async function withApp<T>(ctx: TestCtx, cfg: TesterConfig, fn: (r: Running) => Promise<T>): Promise<T | { error: string }> {
  const up: [Io, TesterConfig][] = []
  const others: string[] = []
  const hosts = new Set(allowedHosts(cfg))
  const logs: string[] = []
  const seen = new Set([ctx.io.root])
  const start = async (io: Io, c: TesterConfig): Promise<Started> => {
    for (const name of c.with) {
      const dep = ctx.repo?.(name)
      if (!dep) return { error: `the app needs the repo "${name}", which is not in this session (option repos)` }
      if (seen.has(dep.root)) continue
      seen.add(dep.root)
      const s = configOf(await dep.read('settings.json'))
      if (s.state !== 'ok') return { error: `the app needs the repo "${name}", whose tester is ${s.state === 'bad' ? `misconfigured (${s.errors.join('; ')})` : 'not set up; run /triad:test --setup there'}` }
      const r = await start(dep, s.config)
      if ('error' in r) return { error: `${name}: ${r.error}` }
      others.push(`${name} at ${s.config.url} (${r.proof}; log ${r.log})`)
      for (const h of allowedHosts(s.config)) hosts.add(h)
    }
    up.push([io, c])
    const r = await startOne(ctx, io, c)
    if (!('error' in r)) logs.push(r.log, ...c.logs.map(l => (l.startsWith('/') ? l : `${io.root}/${l}`)))
    return r
  }
  try {
    const r = await start(ctx.io, cfg)
    return 'error' in r ? r : await fn({ proof: r.proof, log: r.log, logs, others, hosts: [...hosts] })
  } finally {
    for (const [io, c] of up.reverse()) await stopOne(io, c)
  }
}

// --- one tester agent ---

type Snapshot = { head: string; text: Map<string, string | undefined> }
async function snapshot(io: Io): Promise<Snapshot> {
  return { head: await headOf(io), text: new Map(await Promise.all([...await dirtyFiles(io)].filter(isCode).map(async f => [f, await io.read(f)] as const))) }
}
async function changedSince(io: Io, before: Snapshot): Promise<string[]> {
  const now = await snapshot(io)
  const out: string[] = []
  for (const [f, t] of now.text) if (!before.text.has(f) || before.text.get(f) !== t) out.push(f)
  return [...out, ...[...before.text.keys()].filter(f => !now.text.has(f))]
}
// Puts the code back as it was at the snapshot; returns what could not be put back.
async function restore(io: Io, before: Snapshot, files: string[]): Promise<string[]> {
  const stuck = await revert(io, files.filter(f => !before.text.has(f)))
  for (const f of files.filter(x => before.text.has(x))) {
    const t = before.text.get(f)
    // Read as text: writing a binary file back would damage it.
    if (t !== undefined && /[\0\uFFFD]/.test(t)) stuck.push(f)
    else if (t === undefined) await io.run(['rm', '-f', f])
    else await io.write(f, t)
  }
  return stuck
}

let runs = 0
const stamp = (io: Io) => `${io.now().toISOString().slice(0, 19).replace(/[^\d]+/g, '-')}-${++runs}`

async function briefContext(ctx: TestCtx, cfg: TesterConfig, run: Running, dir: string): Promise<BriefContext> {
  const { io } = ctx
  await io.write(`${dir}/run.json`, JSON.stringify({ root: io.root, dir: `${io.root}/${dir}`, url: cfg.url, kind: cfg.kind, hosts: run.hosts, logins: cfg.logins, logs: run.logs, env: `${io.root}/${ENV_FILE}` }, null, 2) + '\n')
  await io.write(`${dir}/scenarios/.keep`, '')
  return {
    config: cfg, harness: ctx.harness, run: `${io.root}/${dir}/run.json`, scenarios: `${io.root}/${dir}/scenarios`, log: run.log, others: run.others,
    missed: parseMissed(await io.read(MISSED_FILE)).slice(-30).map(missedLine), rules: await allRules(ctx),
  }
}

const allRules = async (ctx: TestCtx) => mergeRules([ctx.sharedRules, parseRules(await ctx.io.read(RULES_FILE))])

type Tested = { answer?: string; agentId?: string; recorded: Recorded[]; void?: string; notes: string[] }

async function runTester(ctx: TestCtx, brief: string, run: Running, dir: string, label: string, again?: (answer: string, recorded: Recorded[]) => string | undefined): Promise<Tested> {
  const { io, agents } = ctx
  const before = await snapshot(io)
  const notes: string[] = []
  const r = await agents.run({ persona: QA(), brief, label, scope: { planId: 'tester', mode: 'surgical', files_modified: [], files_forbidden: [] }, tester: { hosts: run.hosts, dir: `${io.root}/${dir}/scenarios` } })
  const results = async () => parseResults(await io.read(`${dir}/results.jsonl`))
  let answer = r.answer
  if (r.agentId && answer !== undefined && again) {
    const ask = again(answer, await results())
    if (ask) answer = (await agents.followUp(r.agentId, ask)) ?? answer
  }
  // The tester only reports. Its writes are refused; this catches a shell command that got around it.
  let spoiled: string | undefined
  const all = await changedSince(io, before)
  if (all.length) {
    const known = new Set((await io.run(['git', 'ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...all])).stdout.split('\0').filter(Boolean))
    // An untracked file that was already there (a development database) is the app's own data: left alone.
    const changed = all.filter(f => known.has(f) || !before.text.has(f))
    const stuck = await restore(io, before, changed)
    if (changed.length) notes.push(`${changed.length} file(s) changed while the app was tested and were put back: ${changed.slice(0, 8).join(', ')}${stuck.length ? ` (NOT put back: ${stuck.join(', ')})` : ''}`)
    if (changed.some(f => known.has(f))) spoiled = `app files changed during the test (${changed.slice(0, 5).join(', ')}), so its result does not count`
  }
  if ((await headOf(io)) !== before.head) spoiled = 'a commit was made during the test, so its result does not count'
  return { answer: r.deny ? undefined : answer, agentId: r.agentId, recorded: await results(), void: spoiled ?? (r.deny ? `the tester could not run: ${r.deny}` : undefined), notes }
}

type Outcome = { report: TesterReport; proof: string; dir: string; shots: string[]; commit: string; notes: string[] }
const blockedReport = (blockedReason: string): TesterReport => ({ verdict: 'BLOCKED', scenarios: [], failures: [], needsEyes: [], blockedReason })

async function testOnce(ctx: TestCtx, cfg: TesterConfig, spec: Spec, retest: Failure[], label: string): Promise<Outcome> {
  const { io } = ctx
  const dir = `${TEST_DIR}/${stamp(io)}`
  const commitId = await headOf(io)
  const out = await withApp(ctx, cfg, async run => {
    say(ctx, `testing ${spec.title}: ${run.proof}`)
    const brief = testerBrief(spec, await briefContext(ctx, cfg, run, dir), retest)
    const t = await runTester(ctx, brief, run, dir, label, (answer, recorded) => {
      const rep = parseReport(answer)
      if (!rep) return 'Your reply was not the JSON report. Reply again with only the ```json block described in your brief.'
      const g = gaps(rep, recorded, spec.criteria.length)
      return g.length ? `Your report leaves these open:\n${g.map(x => `- ${x}`).join('\n')}\nTest them with the harness (or mark them skipped with the reason), then reply again with the whole JSON report.` : undefined
    })
    const report = t.void ? blockedReport(t.void) : judge(t.answer === undefined ? undefined : parseReport(t.answer), t.recorded, spec.criteria.length)
    return { report, proof: run.proof, dir, shots: t.recorded.flatMap(r => (r.shots ?? []).slice(-1)).slice(0, 15), commit: commitId, notes: t.notes }
  })
  const o = 'error' in out ? { report: blockedReport(out.error), proof: 'the app did not run', dir, shots: [], commit: commitId, notes: [] } : out
  await io.run(['cp', `${io.root}/${APP}/server.log`, `${io.root}/${dir}/server.log`]).catch(() => undefined)
  say(ctx, `tester: ${o.report.verdict}${o.report.failures.length ? `, ${o.report.failures.length} failure(s)` : ''}${o.report.blockedReason ? ` (${o.report.blockedReason.split('\n')[0]})` : ''}`)
  return o
}

// --- the loop ---

export type TestInput = { phase?: number; task?: string; criteria?: string[]; fix?: boolean }
export type TestResult = { verdict: 'PASS' | 'FAIL' | 'BLOCKED' | 'OFF'; text: string }

const NOT_SET_UP = 'the tester is not set up for this app; run /triad:test --setup'

export async function testRun(ctx: TestCtx, input: TestInput = {}): Promise<TestResult> {
  const { io } = ctx
  const p = await loadProject(io)
  const cs = configOf(await io.read('settings.json'))
  if (cs.state === 'off') return { verdict: 'OFF', text: 'Tester: off for this repo (settings.json has "tester": false). Nothing was tested.' }
  // What to test: a phase of the plan, or a task in the user's own words.
  let spec: Spec, rel: string | undefined, n: number | undefined, checks: string[], files: string[] = []
  if (input.task) {
    spec = { title: input.task.split('\n')[0]!.slice(0, 80), goal: input.task, criteria: input.criteria?.length ? input.criteria : [input.task], docs: [] }
    const cmd = await detectTestCommand(io, p.settings)
    checks = cmd ? [cmd] : []
  } else {
    n = input.phase ?? p.state?.phase
    if (!n) return { verdict: 'BLOCKED', text: 'Tester: BLOCKED. Give a phase, or the task to test in the user\'s words.' }
    const ph = await loadPhase(io, p, n)
    if (!ph.rel || !Object.keys(ph.summaries).length) return { verdict: 'BLOCKED', text: `Tester: BLOCKED. Phase ${n} is not built yet; run /triad:build first.` }
    const info = p.roadmap?.phases.find(x => x.phase === n)
    const name = info?.name ?? ph.dir!.replace(/^\d+-/, '')
    const goal = info?.goal || name
    const docs: string[] = []
    for (const d of [specPath(n, name), '.planning/PROJECT.md']) if ((await io.read(d)) !== undefined) docs.push(d)
    spec = { title: `Phase ${n}: ${name}`, goal, criteria: info?.criteria.length ? info.criteria : [goal], docs }
    rel = ph.rel
    checks = [...new Set(ph.plans.flatMap(verificationCommands))]
    files = [...new Set(ph.plans.flatMap(x => x.fm.files_modified))]
  }
  const mode = p.settings.control_mode
  const canFix = input.fix !== false && mode !== 'advisory'
  const autoCommit = p.settings.execution.auto_commit !== false
  const prefix = p.settings.execution.commit_prefix
  const start = await snapshot(io)
  // Someone's uncommitted work is tested as it is, and never committed for them.
  const commitFixes = autoCommit && (!!n || !start.text.size)
  const rounds: string[] = []
  const notes: string[] = []
  const past: string[] = []
  let o: Outcome
  if (cs.state !== 'ok') o = { report: blockedReport(cs.state === 'unset' ? NOT_SET_UP : `tester settings: ${cs.errors.join('; ')}`), proof: 'the app did not run', dir: TEST_DIR, shots: [], commit: await headOf(io), notes: [] }
  else {
    let used = 0
    let retest: Failure[] = []
    for (;;) {
      o = await testOnce(ctx, cs.config, spec, retest, `tester ${n ? `phase ${n}` : 'task'}${used ? ` retest ${used}` : ''}`)
      notes.push(...o.notes)
      rounds.push(`${used ? `Retest ${used}` : 'First test'}: ${o.report.verdict}${o.report.failures.length ? ` (${o.report.failures.map(f => f.title).join('; ')})` : ''}`)
      if (o.report.verdict !== 'FAIL' || !canFix) break
      let failures = o.report.failures, green = false, stop: string | undefined
      while (used < MAX_ROUNDS && !green && !stop) {
        used++
        const before = await snapshot(io)
        const scope = mode === 'surgical' && files.length ? { planId: 'tester-fix', mode: 'surgical' as const, files_modified: files, files_forbidden: [] } : { planId: 'tester-fix', mode: 'guarded' as const, files_modified: ['**'], files_forbidden: [] }
        const r = await ctx.agents.run({ persona: DEV(), brief: fixFailuresBrief(spec, failures, used, past), label: `tester fix ${used}`, scope })
        const reply = parseReply(r.answer ?? '')
        const changed = await changedSince(io, before)
        past.push(`round ${used}: ${reply.summary.join(' ') || r.deny || 'no answer'}`)
        if (!changed.length) { stop = reply.blockedReason ?? r.deny ?? 'the coder changed nothing'; rounds.push(`Fix ${used}: stopped (${stop})`); break }
        const verify = await runVerification(io, checks, undefined, `tester fix ${used} checks`)
        const bad = verify.filter(v => !v.passed)
        rounds.push(`Fix ${used}: ${changed.length} file(s) changed; checks ${verify.length - bad.length}/${verify.length} passed`)
        if (bad.length) {
          failures = [...o.report.failures, ...bad.map(v => ({ title: `a check fails after the last fix: ${v.command}`, severity: 'critical' as const, steps: [`run \`${v.command}\``], expected: 'it passes', actual: tail(v.output ?? '', 20), evidence: [] }))]
          continue
        }
        green = true
        if (commitFixes) {
          const err = await commit(io, await changedSince(io, start), `fix(${prefix}): tester findings, round ${used}\n\n${spec.title}\n${failures.map(f => `- ${f.title}`).join('\n')}`)
          if (err) notes.push(err)
        } else if (used === 1) notes.push('the fixes are not committed')
      }
      if (!green) {
        const left = [...await dirtyFiles(io)].filter(isCode)
        if (left.length) notes.push(`uncommitted changes from the last fix, which did not pass the checks: ${left.slice(0, 10).join(', ')}`)
        break
      }
      retest = o.report.failures
    }
  }
  const facts = { title: spec.title, url: cs.state === 'ok' ? cs.config.url : '', devUrl: cs.state === 'ok' ? cs.config.devUrl : undefined, local: cs.state !== 'ok' || !!cs.config.start, commit: o.commit, proof: o.proof, rounds, dir: o.dir, shots: o.shots, date: today(io) }
  const doc = renderTest(o.report, facts, notes)
  const path = rel ? `${rel}/${pad2(n!)}-TEST.md` : `${o.dir}/report.md`
  await io.write(path, doc)
  if (rel) {
    const own = [path]
    const st = await io.read('.planning/STATE.md')
    if (st !== undefined && p.state?.phase === n) {
      const status = `${p.state!.status.replace(/; tester (PASS|FAIL|BLOCKED).*$/, '')}; tester ${o.report.verdict}`
      await io.write('.planning/STATE.md', updateState(st, { status, lastActivity: `Phase ${n} tested (${today(io)})`, ...(o.report.verdict === 'PASS' ? {} : { nextAction: `Resolve what ${pad2(n!)}-TEST.md lists, then run \`/triad:test ${n}\`` }) }))
      own.push('.planning/STATE.md')
    }
    if (autoCommit) await commit(io, own, `chore(${prefix}): phase ${n} tester ${o.report.verdict}`)
  }
  return { verdict: o.report.verdict, text: `${doc}\nReport: ${path}` }
}

// --- setup ---

// Checks an app's tester settings by starting the app and signing in as each
// role, and saves them to settings.json only when all of that works.
export async function testerSetup(ctx: TestCtx, raw: unknown): Promise<string> {
  const { io } = ctx
  const text = await io.read('settings.json')
  let settings: any = {}
  if (text !== undefined) { try { settings = JSON.parse(text) } catch { return 'Not saved: settings.json is not valid JSON.' } }
  const save = async (tester: unknown) => {
    await io.write('settings.json', JSON.stringify({ ...settings, tester }, null, 2) + '\n')
    const p = await loadProject(io)
    const err = p.settings.execution.auto_commit === false ? undefined : await commit(io, ['settings.json'], `chore(${p.settings.execution.commit_prefix}): tester settings`)
    return err ? ` (${err})` : ''
  }
  if (raw === false) return `Tester off for this repo${await save(false)}.`
  const cs = checkConfig(raw)
  if (cs.state !== 'ok') return `Not saved. ${cs.state === 'bad' ? cs.errors.map(e => `\n- ${e}`).join('') : 'Give the tester settings as config.'}`
  const cfg = cs.config
  const dir = `${TEST_DIR}/setup-${stamp(io)}`
  const r = await withApp(ctx, cfg, async run => {
    const b = await briefContext(ctx, cfg, run, dir)
    const out = [`Started: ${run.proof}.`]
    if (cfg.kind === 'api') return { out, bad: '' }
    for (const role of [undefined, ...Object.keys(cfg.logins)]) {
      const x = await io.run(['node', ctx.harness, '--run', b.run, '--peek', '/', ...(role ? ['--as', role] : [])], { timeoutMs: 300_000 })
      out.push(`\n### ${role ? `Signed in as ${role}` : 'Signed out'}`, (x.stdout + (x.exitCode ? x.stderr : '')).trim().slice(0, 1500))
      if (x.exitCode !== 0) return { out, bad: role ? `signing in as ${role} failed` : 'the page did not load' }
    }
    return { out, bad: '' }
  })
  if ('error' in r) return `Not saved: BLOCKED. ${r.error}`
  if (r.bad) return `Not saved: ${r.bad}.\n${r.out.join('\n')}`
  return `Saved to settings.json${await save(raw)}. The app starts and every login works.\n${r.out.join('\n')}`
}

// --- /triad:missed ---

export async function missedRun(ctx: TestCtx, bug: string): Promise<string> {
  const { io, agents } = ctx
  if (!bug.trim()) return 'Describe the bug: what you did, what happened, what should have happened.'
  const cs = configOf(await io.read('settings.json'))
  if (cs.state !== 'ok') return `BLOCKED: ${cs.state === 'bad' ? `tester settings: ${cs.errors.join('; ')}` : cs.state === 'off' ? 'the tester is off for this repo' : NOT_SET_UP}.`
  const cfg = cs.config
  const dirty = [...await dirtyFiles(io)].filter(isCode)
  if (dirty.length) return `BLOCKED: uncommitted changes (${dirty.slice(0, 8).join(', ')}). Commit or stash them first, so this fix stays apart from them.`
  const p = await loadProject(io)
  if (p.settings.control_mode === 'advisory') return 'BLOCKED: control mode advisory is read-only.'
  const start = await snapshot(io)

  // 1. Reproduce it in the running app.
  const dir = `${TEST_DIR}/${stamp(io)}`
  const rep = await withApp(ctx, cfg, async run => {
    const t = await runTester(ctx, reproBrief(bug, await briefContext(ctx, cfg, run, dir)), run, dir, 'reproduce missed bug', a => (parseRepro(a) ? undefined : 'Your reply was not the JSON asked for. Reply again with only the ```json block.'))
    return { t }
  })
  if ('error' in rep) return `BLOCKED: ${rep.error}`
  if (rep.t.void) return `BLOCKED: ${rep.t.void}`
  const found: Repro | undefined = parseRepro(rep.t.answer ?? '')
  if (!found) return 'BLOCKED: the tester returned no readable report.'
  if (found.blockedReason && !found.reproduced) return `BLOCKED: ${found.blockedReason}`
  if (!found.reproduced || !rep.t.recorded.some(r => !r.ok)) return [`NOT REPRODUCED: ${bug}`, found.reproduced ? 'The tester said it happens, but no recorded check failed.' : found.actual, `Tried: ${found.steps.join(' > ') || 'see the records'}`, `Records: ${dir}. Nothing was changed. Ask the user for the exact steps, the account and the data.`].join('\n')
  say(ctx, `reproduced: ${found.steps.join(' > ')}`)

  // 2. A test that fails because of it.
  const surg = (files: string[]) => ({ planId: 'missed', mode: 'guarded' as const, files_modified: files, files_forbidden: [] })
  let test = '', command = '', problem: string | undefined, tests = new Map<string, string | undefined>()
  const check = async (answer: string | undefined): Promise<string | undefined> => {
    const j = jsonIn(answer ?? '')
    test = String(j?.test ?? '').replace(/^\.\//, ''); command = String(j?.command ?? '').trim()
    const changed = await changedSince(io, start)
    const app = changed.filter(f => !isTestFile(f))
    if (app.length) await restore(io, start, app)
    if (!test || !command) return 'reply with the JSON naming the test file and the command that runs it'
    if (!isTestFile(test) || !changed.includes(test)) return `${test} is not a test file you added or changed`
    const r = (await runVerification(io, [withEnv(command)], undefined, 'regression test before the fix'))[0]!
    if (r.passed) return `\`${command}\` passes although the bug is there${app.length ? ` (your changes outside the tests were undone: ${app.join(', ')})` : ''}; the test must fail because of the bug`
    const why = classifyFailure(r.output ?? '')
    if (why.kind === 'ENVIRONMENT') return `\`${command}\` fails for another reason than the bug: ${why.reason}`
    tests = new Map(await Promise.all(changed.filter(isTestFile).map(async f => [f, await io.read(f)] as const)))
    return undefined
  }
  const w = await agents.run({ persona: DEV(), brief: regressionBrief(bug, found, cfg.regression), label: 'regression test', scope: surg(['**']) })
  problem = w.deny ?? await check(w.answer)
  if (problem && w.agentId && !w.deny) {
    say(ctx, `regression test sent back: ${problem}`)
    problem = await check(await agents.followUp(w.agentId, `Not accepted: ${problem}. Correct it and reply again with only the JSON.`))
  }
  if (problem) {
    const stuck = await restore(io, start, await changedSince(io, start))
    return `Stopped: reproduced, but there is no regression test that fails because of the bug (${problem}). ${stuck.length ? `Could not undo ${stuck.join(', ')}.` : 'Its changes were undone.'}\nSteps: ${found.steps.join(' > ')}`
  }
  say(ctx, `the regression test fails as it should: ${command}`)

  // 3. Fix it; the test must pass unchanged, then the running app must be right.
  const testCmd = await detectTestCommand(io, p.settings)
  const asFailure: Failure = { title: bug, severity: 'major', steps: found.steps, expected: found.expected, actual: found.actual, evidence: found.evidence }
  const past: string[] = []
  let o: Outcome | undefined
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const r = await agents.run({ persona: DEV(), brief: missedFixBrief(bug, found, test, command, past), label: `fix missed bug ${round}`, scope: surg(['**']) })
    for (const [f, t] of tests) if ((await io.read(f)) !== t && t !== undefined) await io.write(f, t)
    const cmds = [command, ...(testCmd && testCmd !== command ? [testCmd] : [])]
    const bad = (await runVerification(io, cmds.map(withEnv), undefined, `missed bug fix ${round} checks`)).map((v, i) => ({ ...v, command: cmds[i]! })).filter(v => !v.passed)
    if (bad.length) { past.push(`round ${round}: ${parseReply(r.answer ?? '').summary.join(' ') || r.deny || 'no answer'}; still failing: ${bad.map(b => `\`${b.command}\`: ${tail(b.output ?? '', 6)}`).join('\n')}`); say(ctx, `fix ${round}: ${bad.length} check(s) fail`); continue }
    o = await testOnce(ctx, cfg, { title: bug.split('\n')[0]!.slice(0, 80), goal: `The reported bug is gone: ${found.expected}`, criteria: [`${found.steps.join('; ')}: ${found.expected}`], docs: [] }, [asFailure], `retest missed bug ${round}`)
    if (o.report.verdict !== 'FAIL') break
    past.push(`round ${round}: the regression test passes, but the tester still saw: ${o.report.failures.map(f => `${f.title} (${f.actual})`).join('; ')}`)
  }
  if (o?.report.verdict !== 'PASS') {
    const left = (await changedSince(io, start)).join(', ')
    return [`${o?.report.verdict === 'BLOCKED' ? `BLOCKED: ${o.report.blockedReason}` : `STILL FAILING after ${MAX_ROUNDS} rounds: ${bug}`}`, ...past.map(x => `- ${x}`), ...(left ? [`Uncommitted, for you to look at: ${left}`] : []), `Regression test: ${test} (\`${command}\`)`].join('\n')
  }

  // 4. Why it was missed, and whether other apps could have it.
  const rules = await allRules(ctx)
  const n = p.state?.phase
  const ph = n ? await loadPhase(io, p, n) : undefined
  const last = ph?.rel ? await io.read(`${ph.rel}/${pad2(n!)}-TEST.md`) : undefined
  const y = jsonIn((await agents.run({ persona: QA(), brief: whyBrief(bug, found, last, rules), label: 'why it was missed', scope: { planId: 'missed-why', mode: 'surgical', files_modified: [], files_forbidden: [] } })).answer ?? '')
  const why = String(y?.why ?? '').trim() || 'not established'
  const rule = String(y?.rule ?? '').replace(/\s+/g, ' ').trim()
  const m = addMissed(await io.read(MISSED_FILE), { date: today(io), bug, why, test, command, steps: found.steps })
  await io.write(MISSED_FILE, m.text)
  const files = [...(await changedSince(io, start)), MISSED_FILE]
  const err = p.settings.execution.auto_commit === false ? 'not committed (execution.auto_commit is off)' : await commit(io, files, `fix(${p.settings.execution.commit_prefix}): ${bug.split('\n')[0]!.slice(0, 60)} (${m.id})\n\nMissed by the tester: ${why}\nRegression test: ${test}`)
  const no = rule ? ruleProblem(rule, rules) : 'it is specific to this app, or a rule already covers it'
  return [
    `FIXED: ${bug} (${m.id})`,
    `- Steps: ${found.steps.join(' > ')}`,
    `- Regression test: ${test}, failed before the fix and passes now: \`${command}\``,
    `- Retested in the running app: PASS (${o.proof})`,
    `- Why it was missed: ${why}`,
    `- Logged in ${MISSED_FILE}; ${err ?? 'committed locally'}`,
    ...(o.shots.length ? [`- Screenshots: ${o.shots.join(' ')}`] : []),
    no ? `No rule proposed: ${no}.` : `PROPOSED RULE (not added; the user decides): ${rule}`,
  ].join('\n')
}

// Adds a rule the user approved to this app's rules.
export async function ruleAdd(ctx: TestCtx, raw: string): Promise<string> {
  const rule = String(raw ?? '').replace(/^\s*-\s*/, '').trim()
  const no = ruleProblem(rule, await allRules(ctx))
  if (no) return `Not added: ${no}.`
  if (!ctx.approved?.(rule)) return 'Not added: the user has not approved this rule. Ask with AskUserQuestion, quoting the rule word for word in the question, with the options "Add the rule" and "Skip".'
  await ctx.io.write(RULES_FILE, addRule(await ctx.io.read(RULES_FILE), rule))
  const p = await loadProject(ctx.io)
  const err = p.settings.execution.auto_commit === false ? undefined : await commit(ctx.io, [RULES_FILE], `chore(${p.settings.execution.commit_prefix}): tester rule`)
  return `Added to ${RULES_FILE}${err ? ` (${err})` : ''}. The tester follows it here, and in the other repos of this session, from now on.\nTo give it to every app, add this line to triad/tester/RULES.md in the Triad plugin repo with a pull request, then update the plugin:\n- ${rule}`
}
