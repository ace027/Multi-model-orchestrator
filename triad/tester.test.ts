import { describe, expect, mock, test } from 'claude-code/testing'
import { memIo } from './testkit.ts'
import { DEFAULTS, roleOfType } from './hooks/policy.ts'
import { loadSettings } from './hooks/legion/settings.ts'
import { testGate } from './hooks/legion/testgate.ts'
import { changedCode } from './hooks/legion/testnudge.ts'
import { missedRun, ruleAdd, testRun, testerSetup, type TestCtx } from './hooks/legion/testrun.ts'
import { MAX_RULES, addMissed, addRule, checkConfig, isTestFile, judge, mergeRules, parseMissed, parseReport, parseResults, parseRules, renderTest, ruleProblem, sameRule, testerBrief, testerDenies, verdictIn, type Recorded } from './hooks/legion/tester.ts'

const CONFIG = { start: 'npm start', url: 'http://localhost:4000', ready: '/healthz' }
const HEAD = 'a'.repeat(40)
const rec = (o: Partial<Recorded> = {}): Recorded => ({ name: 'add', criterion: 'C1', kind: 'main', ok: true, checks: [{ name: 'listed', ok: true }], shots: ['s.png'], steps: ['click Add'], ...o })
const OTHERS = ['empty', 'bad-input', 'mobile', 'permissions', 'refresh-back'].map(kind => ({ name: kind, kind, result: 'skipped', note: `no ${kind} here` }))
const pass = (extra: object = {}) => '```json\n' + JSON.stringify({ verdict: 'PASS', scenarios: [{ name: 'add', criterion: 'C1', kind: 'main', result: 'pass' }, ...OTHERS], failures: [], needs_eyes: [], ...extra }) + '\n```'
const FAILURE = { title: 'Add does nothing', criterion: 'C1', severity: 'major', steps: ['open /', 'click Add'], expected: 'listed', actual: 'nothing', evidence: ['s.png'] }
const fail = () => JSON.stringify({ verdict: 'FAIL', scenarios: [{ name: 'add', criterion: 'C1', kind: 'main', result: 'fail' }], failures: [FAILURE] })

describe('tester settings', () => {
  test('a good block gets its defaults; unset and off are told apart from broken', () => {
    expect(checkConfig(undefined)).toEqual({ state: 'unset' })
    expect(checkConfig(false)).toEqual({ state: 'off' })
    const c: any = checkConfig(CONFIG)
    expect(c.state).toBe('ok')
    expect(c.config).toMatchObject({ kind: 'web', ready: 'http://localhost:4000/healthz', readyMinutes: 3 })
  })
  const errors = (raw: any) => ((checkConfig(raw) as any).errors ?? []).join('\n')
  test('secrets written in the settings are refused; variable names are not', () => {
    const login = (v: string) => ({ ...CONFIG, logins: { tech: { steps: [{ fill: ['label:Password', v] }] } } })
    expect(errors(login('hunter22'))).toMatch(/logins\.tech: fill "label:Password" with a \$NAME/)
    expect(errors(login('$TECH_PASSWORD'))).toBe('')
    expect(errors({ ...CONFIG, setup: 'API_KEY=abcdef123456 npm run seed' })).toMatch(/tester\.setup has a secret/)
    expect(errors({ ...CONFIG, setup: 'API_KEY=$API_KEY npm run seed' })).toBe('')
    expect(errors({ ...CONFIG, url: 'http://me:pw@localhost:4000' })).toMatch(/password in its URL/)
  })
  test('another host must be named as a test host, and a deployed build must say its commit', () => {
    expect(errors({ ...CONFIG, url: 'https://app.example.com' })).toMatch(/never production/)
    expect(errors({ ...CONFIG, url: 'https://dev.example.com', allowHosts: ['*.example.com'] })).toMatch(/no wildcards/)
    expect(errors({ url: 'http://localhost:1', deploy: './deploy' })).toMatch(/needs tester\.version/)
    expect(errors({ ...CONFIG, deploy: 'x', version: 'y' })).toMatch(/exactly one of/)
    expect(errors({ ...CONFIG, sart: 'x' })).toMatch(/tester\.sart is not a tester setting/)
  })
  test('the tester block raises no warning from the project settings check', async () => {
    const quiet = await loadSettings(memIo({ 'settings.json': JSON.stringify({ control_mode: 'guarded', tester: CONFIG }) }))
    expect(JSON.stringify(quiet.errors ?? [])).not.toContain('tester')
  })
})

describe('the verdict', () => {
  const say = (t: string) => parseReport(t)
  test('a pass needs the harness record behind every criterion', () => {
    expect(judge(say(pass()), [rec()], 1).verdict).toBe('PASS')
    expect(judge(say(pass()), [], 1)).toMatchObject({ verdict: 'BLOCKED', blockedReason: expect.stringMatching(/C1 has no recorded passing scenario/) })
    expect(judge(say(pass()), [rec()], 2).blockedReason).toMatch(/C2 has no recorded/)
    expect(judge(say(pass()), [rec({ checks: [] })], 1).verdict).toBe('FAIL')
  })
  test('a claimed pass the harness saw fail is a failure, with its steps and screenshot', () => {
    const r = judge(say(pass()), [rec({ ok: false, checks: [{ name: 'listed', ok: false, detail: 'No items' }] })], 1)
    expect(r.verdict).toBe('FAIL')
    expect(r.failures[0]).toMatchObject({ steps: ['click Add'], evidence: ['s.png'], actual: 'not so: listed (saw: No items)' })
  })
  test('uncaught script errors and 5xx answers fail a passing scenario; console noise and 4xx do not', () => {
    expect(judge(say(pass()), [rec({ pageErrors: ['x is null'] })], 1).verdict).toBe('FAIL')
    expect(judge(say(pass()), [rec({ failedRequests: ['500 POST http://localhost/api'] })], 1).verdict).toBe('FAIL')
    expect(judge(say(pass()), [rec({ failedRequests: ['400 POST http://localhost/api'], consoleErrors: ['Failed to load resource'] })], 1).verdict).toBe('PASS')
    expect(judge(say(pass()), [rec({ serverErrors: ['ERROR db'] })], 1).needsEyes.join()).toMatch(/server logged errors/)
  })
  test('no readable report, and FAIL without a failure, are BLOCKED; every skipped kind reaches the user', () => {
    expect(judge(say('all good!'), [rec()], 1).verdict).toBe('BLOCKED')
    expect(judge(say('{"verdict":"FAIL"}'), [rec()], 1).verdict).toBe('BLOCKED')
    expect(judge(say(pass()), [rec()], 1).needsEyes).toHaveLength(5)
  })
  test('a scenario run again replaces its record; a cut line is skipped', () => {
    const r = parseResults(`${JSON.stringify(rec({ ok: false }))}\n${JSON.stringify(rec())}\n{"na`)
    expect(r).toHaveLength(1)
    expect(r[0]!.ok).toBe(true)
  })
})

describe('what the tester may run', () => {
  test('no diffs, history, reports or other hosts', () => {
    const bash = (command: string) => testerDenies('Bash', { command }, ['dev.example.com'])
    for (const c of ['git diff HEAD~1', 'cd x && git -C /repo log -3', 'git commit -am x', 'cat .planning/phases/01-core/01-01-SUMMARY.md', 'curl https://app.example.com/']) expect(bash(c)).toBeDefined()
    for (const c of ['node /p/tester/browse.cjs --run r.json a.cjs', 'curl http://localhost:4000/healthz', 'curl https://dev.example.com/', 'git status']) expect(bash(c)).toBeUndefined()
    expect(testerDenies('Read', { file_path: '/repo/.planning/phases/01-core/01-REVIEW.md' }, [])).toBeDefined()
    expect(testerDenies('Read', { file_path: '/repo/.planning/specs/01-core-spec.md' }, [])).toBeUndefined()
  })
  test('it is capped like a coder', () => expect(roleOfType('triad:triad-tester')).toBe('coder'))
})

describe('missed bugs and rules', () => {
  const m = { date: '2026-01-02', bug: 'Add does\nnothing', why: 'nobody clicked it', test: 'test/add.test.js', command: 'npm test', steps: ['open /', 'click Add'] }
  test('the log numbers its entries and reads back', () => {
    const one = addMissed(undefined, m)
    const two = addMissed(one.text, { ...m, bug: 'Second' })
    expect([one.id, two.id]).toEqual(['M-001', 'M-002'])
    expect(parseMissed(two.text)).toEqual([{ ...m, id: 'M-001', bug: 'Add does nothing' }, { ...m, id: 'M-002', bug: 'Second' }])
  })
  test('rules stay short, few and distinct', () => {
    const a = 'Click every button the feature adds and check what changes.'
    expect(sameRule(a, 'Click each button a feature added; check what changed')).toBe(true)
    expect(sameRule(a, 'Reload the page after saving a form.')).toBe(false)
    expect(ruleProblem(a, [a])).toMatch(/already covers it/)
    expect(ruleProblem('x'.repeat(201), [])).toMatch(/at most 200/)
    expect(ruleProblem(a, Array.from({ length: MAX_RULES }, (_, i) => `topic${i}`))).toMatch(/limit 20/)
    expect(mergeRules([[a], [a, 'Reload the page after saving a form.']])).toHaveLength(2)
    expect(parseRules(addRule(addRule(undefined, a), 'b'))).toEqual([a, 'b'])
  })
  test('the brief carries the app\'s missed bugs, the rules and the steps to repeat', () => {
    const c: any = { config: (checkConfig(CONFIG) as any).config, harness: '/p/b.cjs', run: '/r/run.json', scenarios: '/r/s', log: '/r/log', missed: ['M-001: x'], rules: ['Click it.'], others: [] }
    const b = testerBrief({ title: 'T', goal: 'G', criteria: ['it lists'], docs: ['spec.md'] }, c, [FAILURE as any])
    for (const x of ['- C1: it lists', 'M-001: x', '- Click it.', 'Add does nothing: open /; click Add', 'spec.md']) expect(b).toContain(x)
  })
  test('test files are told from app files', () => {
    for (const f of ['tests/test_a.py', 'src/a.test.ts', 'frontend/e2e/x.spec.ts', 'pkg/a_test.go']) expect(isTestFile(f)).toBe(true)
    for (const f of ['src/latest.ts', 'app/contest.py', 'src/test.config/../a.ts']) expect(isTestFile(f)).toBe(false)
  })
})

// An app in memory: the port probe, the wait and git answer as given; `check` decides each shell command.
function world(o: { files?: Record<string, string>; busy?: boolean; ready?: boolean; version?: string; check?: (cmd: string, io: ReturnType<typeof memIo>) => boolean } = {}) {
  const io = memIo({ 'src/a.ts': 'broken', 'settings.json': JSON.stringify({ tester: { ...CONFIG, ...(o.version ? { version: 'print-version' } : {}) } }), ...o.files })
  const run = io.run
  const cmds: string[] = []
  io.run = async (argv, opts) => {
    if (argv[0] === 'git' && argv[1] === 'rev-parse') return { exitCode: 0, stdout: HEAD, stderr: '' }
    if (argv[0] === 'git' && argv[1] === 'ls-tree') return { exitCode: 0, stdout: argv.slice(argv.indexOf('--') + 1).filter(f => f === 'src/a.ts').join('\0'), stderr: '' }
    if (argv[0] === 'git' && argv[1] === 'checkout') { for (const f of argv.slice(argv.indexOf('--') + 1)) { io.files.set(f, 'broken'); io.dirty.delete(f) } return { exitCode: 0, stdout: '', stderr: '' } }
    if (argv[0] === 'bash' && argv[1] === '-c') {
      cmds.push(argv[2]!)
      if (argv[3] === 'probe') return { exitCode: 0, stdout: o.busy ? 'BUSY 200' : 'FREE', stderr: '' }
      if (argv[3] === 'wait') return { exitCode: 0, stdout: o.ready === false ? 'TIMEOUT' : 'READY', stderr: '' }
      if (argv[2]!.includes('print-version')) return { exitCode: 0, stdout: o.version!, stderr: '' }
      if (o.check) { const ok = o.check(argv[2]!, io); return { exitCode: ok ? 0 : 1, stdout: ok ? '' : 'AssertionError: not listed', stderr: '' } }
    }
    return run(argv, opts)
  }
  return { io, cmds }
}
type Act = (o: any, io: ReturnType<typeof memIo>, n: number) => Promise<string> | string
function ctxOf(io: ReturnType<typeof memIo>, act: Act, extra: Partial<TestCtx> = {}) {
  const labels: string[] = [], briefs: string[] = []
  const agents: any = {
    maxParallel: 4, labels, briefs,
    async run(o: any) {
      labels.push(o.label); briefs.push(o.brief)
      const dir = o.tester?.dir.replace('/repo/', '').replace('/scenarios', '')
      if (dir) io.files.set(`${dir}/results.jsonl`, JSON.stringify(rec(io.files.get('src/a.ts') === 'fixed' ? {} : { ok: false, checks: [{ name: 'listed', ok: false }] })))
      return { agentId: `a${labels.length}`, answer: await act(o, io, labels.length) }
    },
    followUp: async () => undefined, writesOf: () => ({ files: [], warnings: [] }), usageOf: () => '',
  }
  return { ctx: { io, agents, harness: '/p/browse.cjs', sharedRules: [], ...extra } as TestCtx, labels, briefs }
}
const TASK = { task: 'People can add an item' }
const DONE = 'status: done\nsummary: did it\nchanges: src/a.ts\nverify: none'
const fixer: Act = async (o, io) => (o.tester ? (io.files.get('src/a.ts') === 'fixed' ? pass() : fail()) : (await io.write('src/a.ts', 'fixed'), DONE))

describe('the test loop', () => {
  test('a broken button is caught, sent back with its steps, fixed, committed and tested again', async () => {
    const { io, cmds } = world()
    const { ctx, labels, briefs } = ctxOf(io, fixer)
    const r = await testRun(ctx, TASK)
    expect(r.verdict).toBe('PASS')
    expect(labels).toEqual(['tester task', 'tester fix 1', 'tester task retest 1'])
    expect(briefs[1]).toContain('2. click Add')
    expect(briefs[2]).toContain('Said to be fixed')
    expect(io.committed.some(c => c.join() === 'src/a.ts')).toBe(true)
    expect(cmds.filter(c => c.startsWith('setsid')).length).toBe(2) // a fresh start each round
  })
  test('it stops after three rounds and says what still fails', async () => {
    const { io } = world()
    let k = 0
    const { ctx, labels } = ctxOf(io, async o => (o.tester ? fail() : (await io.write('src/a.ts', `try ${++k}`), DONE)))
    const r = await testRun(ctx, TASK)
    expect(r.verdict).toBe('FAIL')
    expect(labels.filter(l => l.startsWith('tester fix'))).toHaveLength(3)
    expect(r.text).toContain('## Still failing')
  })
  test('red checks after a fix use up a round and are not committed', async () => {
    const { io } = world({ files: { 'package.json': '{"scripts":{"test":"x"}}' }, check: () => false })
    let k = 0
    const { ctx, labels } = ctxOf(io, async o => (o.tester ? fail() : (await io.write('src/a.ts', `try ${++k}`), DONE)))
    const r = await testRun(ctx, TASK)
    expect(r.verdict).toBe('FAIL')
    expect(labels).toEqual(['tester task', 'tester fix 1', 'tester fix 2', 'tester fix 3'])
    expect(io.committed.flat()).not.toContain('src/a.ts')
  })
  test('fix: false only reports', async () => {
    const { ctx, labels } = ctxOf(world().io, fixer)
    expect((await testRun(ctx, { ...TASK, fix: false })).verdict).toBe('FAIL')
    expect(labels).toHaveLength(1)
  })
  test('BLOCKED, never a pass: not set up, address taken, not ready, wrong build', async () => {
    const run = async (w: ReturnType<typeof world>) => { const { ctx, labels } = ctxOf(w.io, fixer); const r = await testRun(ctx, TASK); expect(labels).toHaveLength(0); return `${r.verdict} ${r.text}` }
    expect(await run(world({ files: { 'settings.json': '{}' } }))).toMatch(/^BLOCKED[\s\S]*not set up/)
    expect(await run(world({ busy: true }))).toMatch(/^BLOCKED[\s\S]*stale build/)
    expect(await run(world({ ready: false }))).toMatch(/^BLOCKED[\s\S]*did not come up/)
    expect(await run(world({ version: 'b'.repeat(40) }))).toMatch(/^BLOCKED[\s\S]*stale build/)
  })
  test('app code changed during the test is put back and voids the result', async () => {
    const { io } = world()
    io.files.set('src/a.ts', 'broken')
    const { ctx } = ctxOf(io, async o => { if (o.tester) await io.write('src/a.ts', 'fixed'); return pass() })
    const r = await testRun(ctx, TASK)
    expect(r.verdict).toBe('BLOCKED')
    expect(r.text).toMatch(/app files changed during the test/)
    expect(io.files.get('src/a.ts')).toBe('broken')
  })
  test('the app\'s own untracked database is left as the app wrote it', async () => {
    const { io } = world({ files: { 'src/a.ts': 'fixed', 'dev.db': 'one' } })
    io.dirty.add('dev.db')
    const { ctx } = ctxOf(io, async o => { if (o.tester) await io.write('dev.db', 'two'); return pass() })
    expect((await testRun(ctx, TASK)).verdict).toBe('PASS')
    expect(io.files.get('dev.db')).toBe('two')
  })
  test('an app that needs a repo outside the session is BLOCKED', async () => {
    const { io } = world({ files: { 'settings.json': JSON.stringify({ tester: { ...CONFIG, with: ['rmm'] } }) } })
    const { ctx } = ctxOf(io, fixer, { repo: () => undefined })
    expect((await testRun(ctx, TASK)).text).toMatch(/needs the repo "rmm", which is not in this session/)
  })
  test('setup saves only settings that work', async () => {
    const bad = world({ files: { 'settings.json': '{"control_mode":"guarded"}' }, ready: false })
    expect(await testerSetup(ctxOf(bad.io, fixer).ctx, CONFIG)).toMatch(/^Not saved: BLOCKED/)
    expect(bad.io.files.get('settings.json')).toBe('{"control_mode":"guarded"}')
    const good = world({ files: { 'settings.json': '{"control_mode":"guarded"}' } })
    expect(await testerSetup(ctxOf(good.io, fixer).ctx, CONFIG)).toMatch(/^Saved/)
    expect(JSON.parse(good.io.files.get('settings.json')!)).toEqual({ control_mode: 'guarded', tester: CONFIG })
  })
})

describe('/triad:missed', () => {
  const REPRO = JSON.stringify({ reproduced: true, steps: ['open /', 'click Add'], expected: 'listed', actual: 'nothing', evidence: [] })
  const RULE = 'Click every button the feature adds and check what changes.'
  const act: Act = async (o, io) => {
    if (o.label.startsWith('reproduce')) return REPRO
    if (o.tester) return pass()
    if (o.label === 'regression test') { await io.write('test/add.test.js', 'real test'); await io.write('src/other.ts', 'stray'); return JSON.stringify({ test: 'test/add.test.js', command: 'node --test test/add.test.js' }) }
    if (o.label === 'why it was missed') return JSON.stringify({ why: 'nobody clicked it', rule: RULE })
    await io.write('src/a.ts', 'fixed'); await io.write('test/add.test.js', 'weakened')
    return DONE
  }
  const passes = (_: string, io: any) => io.files.get('src/a.ts') === 'fixed'
  test('reproduce, a failing test, the fix, a retest, the log and a proposed rule', async () => {
    const { io } = world({ check: passes })
    const { ctx, labels } = ctxOf(io, act)
    const out = await missedRun(ctx, 'Add does nothing')
    expect(out).toMatch(/^FIXED: Add does nothing \(M-001\)/)
    expect(out).toContain(`PROPOSED RULE (not added; the user decides): ${RULE}`)
    expect(labels).toEqual(['reproduce missed bug', 'regression test', 'fix missed bug 1', 'retest missed bug 1', 'why it was missed'])
    expect(io.files.get('test/add.test.js')).toBe('real test') // the fix may not weaken it
    expect(io.files.has('src/other.ts')).toBe(false) // the test step changes tests only
    expect(io.committed.at(-1)).toEqual(['.planning/MISSED.md', 'src/a.ts', 'test/add.test.js'])
    expect(io.files.has('.planning/TESTER-RULES.md')).toBe(false)
  })
  test('a test that passes with the bug there is refused and undone', async () => {
    const { io } = world({ check: () => true })
    const { ctx, labels } = ctxOf(io, act)
    expect(await missedRun(ctx, 'x')).toMatch(/^Stopped: reproduced, but there is no regression test/)
    expect(io.files.has('test/add.test.js')).toBe(false)
    expect(labels.some(l => l.startsWith('fix'))).toBe(false)
  })
  test('not reproduced: nothing is changed', async () => {
    const { io } = world({ files: { 'src/a.ts': 'fixed' } })
    const { ctx, labels } = ctxOf(io, () => JSON.stringify({ reproduced: false, steps: ['open /'], expected: '', actual: 'it worked' }))
    expect(await missedRun(ctx, 'x')).toMatch(/^NOT REPRODUCED/)
    expect(labels).toHaveLength(1)
    expect(io.commits).toHaveLength(0)
  })
  test('a rule is added only once the user approved it', async () => {
    const { io } = world()
    expect(await ruleAdd(ctxOf(io, act).ctx, RULE)).toMatch(/^Not added: the user has not approved/)
    expect(await ruleAdd(ctxOf(io, act, { approved: r => r === RULE }).ctx, RULE)).toMatch(/^Added/)
    expect(parseRules(io.files.get('.planning/TESTER-RULES.md'))).toEqual([RULE])
    expect(await ruleAdd(ctxOf(io, act, { approved: () => true }).ctx, RULE)).toMatch(/already covers it/)
  })
})

describe('the ship gate', () => {
  const doc = (verdict: any) => renderTest({ verdict, scenarios: [], failures: [], needsEyes: [] }, { title: 'T', url: '', local: true, commit: HEAD, proof: 'p', rounds: [], dir: 'd', shots: [], date: '2026-01-02' })
  const gate = (files: Record<string, string>, since = '') => { const io = memIo(files); io.run = async () => ({ exitCode: 0, stdout: since, stderr: '' }); return testGate(io, 1, 'p') }
  const settings = JSON.stringify({ tester: CONFIG })
  test('it needs a pass on the code being shipped, and only where a tester is set up', async () => {
    expect(verdictIn(doc('PASS'))).toEqual({ verdict: 'PASS', commit: HEAD })
    expect(await gate({})).toEqual({ state: 'none' })
    expect(await gate({ 'settings.json': settings })).toMatchObject({ state: 'fail', why: expect.stringMatching(/has not run/) })
    expect(await gate({ 'settings.json': settings, 'p/01-TEST.md': doc('BLOCKED') })).toMatchObject({ why: expect.stringMatching(/BLOCKED/) })
    expect(await gate({ 'settings.json': settings, 'p/01-TEST.md': doc('PASS') })).toEqual({ state: 'pass' })
    expect(await gate({ 'settings.json': settings, 'p/01-TEST.md': doc('PASS') }, 'src/a.ts\n')).toMatchObject({ why: expect.stringMatching(/1 file\(s\) changed since/) })
  })
})

describe('tester hooks', () => {
  const session = (on: any, files: Record<string, string>, run: (argv: string[]) => string = () => '') => {
    mock.store(on)
    on('session.start', () => ({ cwd: '/repo' }))
    on('session.id', () => ({ value: 's' }))
    on('tool.register', (_$: any, e: any) => ({ value: { tool: 'mcp__triad__' + e.name } }))
    on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
    on('fs.write', (_$: any, e: any) => { files[e.path] = e.text; return { value: undefined } })
    on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
    on('fs.stat', () => { throw new Error('ENOENT') })
    on('fs.list', () => { throw new Error('ENOENT') })
    on('process.run', (_$: any, e: any) => ({ value: { exitCode: 0, stdout: run(e.argv), stderr: '' } }))
    on('ui.log', () => ({ value: undefined }))
    on('ui.status', () => ({ value: undefined }))
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text }))
    on('clock.every', () => ({ value: undefined }))
    on('clock.now', () => ({ value: 1 }))
    const spawns: any[] = []
    on('agent.spawn', (_$: any, e: any) => { spawns.push(e); return { model: e.model, agentId: `t${spawns.length}` } })
    return spawns
  }
  const start = ($: any) => $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  const settings = JSON.stringify({ tester: CONFIG })

  test('the orchestrator cannot start the tester on its own', async ($, on) => {
    session(on, {})
    await start($)
    const r: any = await $.agent.spawn({ subagentType: 'triad:triad-tester', prompt: 'test it', description: 'test' })
    expect(r.deny).toMatch(/started by the test_run tool/)
  })

  test('changed app code brings one reminder per prompt; documents and /triad: commands do not', async ($, on) => {
    let n = 0, changed = 'src/a.ts\n'
    session(on, { '/repo/settings.json': settings }, argv => (/hash-object/.test(argv[2] ?? '') ? `head\ntree${++n}\n` : argv[3] === 'changed' ? changed : ''))
    on('classic.Stop', () => ({}))
    await start($)
    const stop = async () => ((await $.classic.Stop({ stop_hook_active: false } as any)) as any).block
    await $.prompt.submit({ text: 'add a button' } as any)
    expect(await stop()).toMatch(/src\/a\.ts\) and the tester has not used the app/)
    expect(await stop()).toBeUndefined()
    changed = 'README.md\ntest/a.test.js\n'
    await $.prompt.submit({ text: 'document it' } as any)
    expect(await stop()).toBeUndefined()
    changed = 'src/a.ts\n'
    await $.prompt.submit({ text: '/triad:build 1' } as any)
    expect(await stop()).toBeUndefined()
  })

  test('option tester off: no reminder and no run', { options: { tester: false } }, async ($, on) => {
    let n = 0
    session(on, { '/repo/settings.json': settings }, argv => (/hash-object/.test(argv[2] ?? '') ? `head\ntree${++n}\n` : 'src/a.ts\n'))
    on('classic.Stop', () => ({}))
    await start($)
    await $.prompt.submit({ text: 'add a button' } as any)
    expect(((await $.classic.Stop({ stop_hook_active: false } as any)) as any).block).toBeUndefined()
    const r: any = await $.tool.call({ tool: 'mcp__triad__test_run', tool_use_id: 'x', action: 'run', task: 'x' } as any)
    expect(r.result).toMatch(/^Tester: off/)
  })

  test('a rule counts as approved only by the user\'s own answer to a question quoting it', async ($, on) => {
    session(on, { '/repo/settings.json': settings })
    const rule = 'Reload the page after saving a form.'
    let result: any
    on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result }) as any)
    await start($)
    const ask = async (answer: string, extra: object = {}) => { result = { questions: [], answers: { [`Add this tester rule? "${rule}"`]: answer }, ...extra }; await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any) }
    const add = async () => ((await $.tool.call({ tool: 'mcp__triad__missed', tool_use_id: 'x', action: 'rule', rule } as any)) as any).result
    await ask('Skip')
    expect(await add()).toMatch(/not approved/)
    await ask('Add the rule', { afkTimeoutMs: 60000 })
    expect(await add()).toMatch(/not approved/)
    await ask('Add the rule')
    expect(await add()).toMatch(/^Added/)
  })

  const isTester = (s: any) => (s.subagentType ?? s.subagent_type) === 'triad:triad-tester'
  test('the tester runs on testerModel, writes only scenarios and sees no diffs', { options: { testerModel: 'haiku' } }, async ($, on) => {
    const spawns = session(on, { '/repo/settings.json': settings }, argv => (argv[3] === 'probe' ? 'FREE' : argv[3] === 'wait' ? 'READY' : argv[1] === 'rev-parse' ? HEAD : ''))
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    void $.tool.call({ tool: 'mcp__triad__test_run', tool_use_id: 'x', action: 'run', task: 'add an item' } as any)
    for (let i = 0; i < 100 && !spawns.some(s => isTester(s)); i++) await new Promise(r => setTimeout(r, 10))
    await new Promise(r => setTimeout(r, 30))
    const s = spawns.findIndex(isTester)
    expect(spawns[s].model).toBe('haiku')
    const id = `t${s + 1}`
    const dir = String(spawns[s].prompt).match(/write a \.cjs file in (\S+?)\/ and run/)![1]!
    const call = async (e: object) => ((await $.tool.call({ ...e, agentId: id } as any)) as any).deny
    expect(await call({ tool: 'Write', file_path: '/repo/src/a.ts', content: 'x' })).toMatch(/only reports/)
    expect(await call({ tool: 'Write', file_path: `${dir}/../run.json`, content: 'x' })).toMatch(/only reports/)
    expect(await call({ tool: 'Write', file_path: `${dir}/a.cjs`, content: 'x' })).toBeUndefined()
    expect(await call({ tool: 'Bash', command: 'git diff' })).toMatch(/not from diffs/)
  })
})

test('the tester is on by default, on sonnet', () => expect([DEFAULTS.tester, DEFAULTS.testerModel]).toEqual([true, 'sonnet']))
test('files changed since the prompt: none when nothing moved', async () => {
  const io = memIo({ 'settings.json': JSON.stringify({ tester: CONFIG }) })
  io.run = async () => ({ exitCode: 0, stdout: 'h\nt\n', stderr: '' })
  expect(await changedCode(io, { head: 'h', tree: 't' })).toEqual([])
})
