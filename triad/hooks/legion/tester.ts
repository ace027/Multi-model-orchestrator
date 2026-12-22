// The tester, pure parts: an app's `tester` settings, the briefs, the verdict
// computed from the tester's report and the browser harness's own records, the
// test report, and the missed-bug log and rules. testrun.ts runs it all.

export type Login = { user?: string; steps: Step[] }
export type Step = Record<string, unknown>
export type TesterConfig = {
  kind: 'web' | 'api'
  setup?: string // run before every start: install, build, migrate, seed
  start?: string // serves the app from this checkout; Triad starts and stops it
  deploy?: string // instead of start: puts this checkout on a dev server
  stop?: string // extra cleanup after a run (docker compose down)
  url: string
  ready: string // URL that answers 2xx/3xx once the app is up
  readyMinutes: number
  version?: string // command that prints the commit the running app was built from
  allowHosts: string[]
  logs: string[]
  logins: Record<string, Login>
  with: string[] // other repos of the session to start first
  regression?: string // how to run one regression test, for /triad:missed
  devUrl?: string // the shared dev server, shown in the report
  notes?: string
}

const KEYS = new Set(['kind', 'setup', 'start', 'deploy', 'stop', 'url', 'ready', 'readyMinutes', 'version', 'allowHosts', 'logs', 'logins', 'with', 'regression', 'devUrl', 'notes'])
export const ENV_FILE = '.triad/tester.env'
export const TEST_DIR = '.triad/test'
export const MAX_ROUNDS = 3
export const RULES_FILE = '.planning/TESTER-RULES.md'
export const MISSED_FILE = '.planning/MISSED.md'
export const MAX_RULES = 20

export const hostOf = (url: string): string | undefined => url.match(/^(?:https?|wss?):\/\/(?:[^/@\s]*@)?(\[[^\]]+\]|[^/:?#\s]+)/i)?.[1]?.toLowerCase()
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])
export const isLocal = (host: string) => LOCAL.has(host) || host.endsWith('.localhost')
export const allowedHosts = (c: TesterConfig): string[] => [...new Set(['localhost', '127.0.0.1', '[::1]', hostOf(c.url)!, ...c.allowHosts.map(h => h.toLowerCase())])]

// A secret written out where only a variable's name belongs.
const INLINE_SECRET = /\b[\w-]*(?:password|passwd|secret|token|api_?key)[\w-]*\s*[=:]\s*["']?(?!\$)[^\s"'$]{6,}/i
const PASSWORD_FIELD = /pass(word|wd|code)?|secret|token|otp|pin\b/i

export function secretProblems(raw: any): string[] {
  const out: string[] = []
  for (const k of ['setup', 'start', 'deploy', 'stop', 'version', 'regression', 'notes', 'url', 'ready', 'devUrl']) {
    const v = raw?.[k]
    if (typeof v !== 'string') continue
    if (INLINE_SECRET.test(v)) out.push(`tester.${k} has a secret written in it; use a $NAME from the environment or ${ENV_FILE}`)
    if (/^\w+:\/\/[^/\s:@]+:[^/\s@]+@/.test(v)) out.push(`tester.${k} has a password in its URL`)
  }
  for (const [name, l] of Object.entries((raw?.logins ?? {}) as Record<string, any>)) {
    for (const s of Array.isArray(l?.steps) ? l.steps : []) {
      const f = s?.fill
      if (Array.isArray(f) && PASSWORD_FIELD.test(String(f[0])) && !/^\$\w+$/.test(String(f[1]))) out.push(`tester.logins.${name}: fill "${f[0]}" with a $NAME from the environment or ${ENV_FILE}, not the value itself`)
    }
  }
  return out
}

export type ConfigState = { state: 'unset' } | { state: 'off' } | { state: 'bad'; errors: string[] } | { state: 'ok'; config: TesterConfig }

export function checkConfig(raw: any): ConfigState {
  if (raw === undefined || raw === null) return { state: 'unset' }
  if (raw === false || raw?.enabled === false) return { state: 'off' }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { state: 'bad', errors: ['tester must be an object, or false for an app with nothing to test'] }
  const errors = secretProblems(raw)
  for (const k of Object.keys(raw)) if (!KEYS.has(k) && k !== 'enabled') errors.push(`tester.${k} is not a tester setting`)
  for (const k of ['setup', 'start', 'deploy', 'stop', 'url', 'ready', 'version', 'regression', 'devUrl', 'notes']) if (raw[k] !== undefined && typeof raw[k] !== 'string') errors.push(`tester.${k} must be text`)
  for (const k of ['allowHosts', 'logs', 'with']) if (raw[k] !== undefined && !(Array.isArray(raw[k]) && raw[k].every((x: unknown) => typeof x === 'string'))) errors.push(`tester.${k} must be a list of text`)
  if (raw.kind !== undefined && raw.kind !== 'web' && raw.kind !== 'api') errors.push('tester.kind must be web or api')
  if (raw.readyMinutes !== undefined && !(Number(raw.readyMinutes) > 0 && Number(raw.readyMinutes) <= 9)) errors.push('tester.readyMinutes must be over 0 and at most 9 (put slow builds in setup)')
  const host = typeof raw.url === 'string' ? hostOf(raw.url) : undefined
  if (!host) errors.push('tester.url must be the http(s) address the app answers at')
  if (!raw.start === !raw.deploy) errors.push('give exactly one of tester.start (serve this checkout here) and tester.deploy (put it on a dev server)')
  if (raw.deploy && !raw.version) errors.push('tester.deploy needs tester.version, a command that prints the commit the server runs; without it a stale build cannot be told apart')
  const listed = Array.isArray(raw.allowHosts) ? raw.allowHosts.map((h: unknown) => String(h).toLowerCase()) : []
  if (host && !isLocal(host) && !listed.includes(host)) errors.push(`tester.url is on ${host}: add it to tester.allowHosts to confirm it is a test server, never production`)
  if (listed.some((h: string) => /[*/:]/.test(h.replace(/^\[.*\]$/, '')))) errors.push('tester.allowHosts takes bare host names, no wildcards, ports or paths')
  const ready = raw.ready === undefined ? raw.url : /^https?:/i.test(String(raw.ready)) ? raw.ready : `${String(raw.url).replace(/\/+$/, '')}/${String(raw.ready).replace(/^\/+/, '')}`
  const rh = typeof ready === 'string' ? hostOf(ready) : undefined
  if (rh && rh !== host && !isLocal(rh) && !listed.includes(rh)) errors.push(`tester.ready is on ${rh}, which is not in tester.allowHosts`)
  if (raw.logins !== undefined && (typeof raw.logins !== 'object' || Array.isArray(raw.logins) || Object.values(raw.logins).some((l: any) => !Array.isArray(l?.steps) || !l.steps.length))) errors.push('tester.logins must map a role to { "steps": [...] }')
  if (errors.length) return { state: 'bad', errors }
  return {
    state: 'ok',
    config: {
      kind: raw.kind ?? 'web', setup: raw.setup, start: raw.start, deploy: raw.deploy, stop: raw.stop, url: raw.url, ready, readyMinutes: Number(raw.readyMinutes ?? 3), version: raw.version,
      allowHosts: raw.allowHosts ?? [], logs: raw.logs ?? [], logins: raw.logins ?? {}, with: raw.with ?? [], regression: raw.regression, devUrl: raw.devUrl, notes: raw.notes,
    },
  }
}

export function configOf(settingsText: string | undefined): ConfigState {
  if (settingsText === undefined) return { state: 'unset' }
  try { return checkConfig(JSON.parse(settingsText)?.tester) } catch { return { state: 'bad', errors: ['settings.json is not valid JSON'] } }
}

// --- what the tester may run ---

// The tester judges the app from the spec, so the code history and the coder's
// and reviewers' reports are closed to it, and so is every host but the app's.
const GIT_CLOSED = /\bgit\s+(?:-[Cc]\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*(?:diff|show|log|blame|commit|add|checkout|switch|restore|reset|stash|apply|am|merge|rebase|cherry-pick|revert|clean|rm|mv|push|tag|branch)\b/
const REPORTS = /-(?:SUMMARY|REVIEW)\.md\b|\bFIXES\.md\b|\.triad\/legion\//

export function testerDenies(tool: string, input: any, hosts: string[]): string | undefined {
  const text = tool === 'Bash' ? String(input?.command ?? '') : String(input?.file_path ?? input?.path ?? '')
  if (REPORTS.test(text)) return 'the tester works from the spec, not from the coder\'s or reviewers\' reports.'
  if (tool !== 'Bash') return undefined
  if (GIT_CLOSED.test(text)) return 'the tester works from the spec, not from diffs or history, and never changes the repository.'
  for (const m of text.matchAll(/(?:https?|wss?):\/\/[^\s"'`)]+/gi)) {
    const h = hostOf(m[0])
    if (h && !hosts.includes(h) && !isLocal(h)) return `${h} is not a host this app's tests may reach (tester.allowHosts in settings.json).`
  }
  return undefined
}

// --- the spec under test ---

export type Spec = { title: string; goal: string; criteria: string[]; docs: string[] }
export const criterionId = (i: number) => `C${i + 1}`
export const KINDS = ['main', 'empty', 'bad-input', 'mobile', 'permissions', 'refresh-back'] as const
const KIND_HELP: Record<string, string> = {
  main: 'the main flow, start to finish', empty: 'empty states (no data yet, no results)', 'bad-input': 'missing, wrong and oversized input',
  mobile: 'the same flow at 390 px wide', permissions: 'a user without the right role, and signed out', 'refresh-back': 'refresh and the back button part-way through',
}

export type BriefContext = { config: TesterConfig; harness: string; run: string; scenarios: string; log: string; missed: string[]; rules: string[]; others: string[] }

function harnessGuide(c: BriefContext): string[] {
  const roles = Object.keys(c.config.logins)
  return [
    '## How to test',
    `The app is running at ${c.config.url}. Triad started it from the current code; do not start, stop or rebuild it. Server log: ${c.log}.`,
    ...(c.others.length ? [`Running with it: ${c.others.join('; ')}.`] : []),
    ...(c.config.notes ? [`Notes on this app: ${c.config.notes}`] : []),
    `Drive it with Triad's browser harness, which records every check, console error, failed request, server log error and screenshot. Only recorded scenarios count.`,
    `- Look at a page: \`node ${c.harness} --run ${c.run} --peek /path${roles.length ? ` --as ${roles[0]}` : ''} --width 1280\` prints its roles, names and text and saves a screenshot.`,
    `- Run scenarios: write a .cjs file in ${c.scenarios}/ and run \`node ${c.harness} --run ${c.run} FILE.cjs\` (\`--only NAME\` for one; give the Bash call a timeout of 600000). Running a scenario again replaces its result, so fix a scenario that was itself wrong and run it again.`,
    '```js',
    'module.exports = [{',
    `  name: 'create a ticket', criterion: 'C1', kind: 'main', ${roles.length ? `as: '${roles[0]}', ` : ''}width: 1280,`,
    '  run: async t => {',
    "    await t.goto('/tickets')",
    "    await t.click('button:New ticket')",
    "    await t.fill('label:Subject', 'Test 1')",
    "    await t.click('button:Create')",
    "    await t.expect('the new ticket is listed', await t.see('Test 1'))",
    '  },',
    '}]',
    '```',
    `\`t\` has goto, click, dblclick, fill, select, check, press, hover, upload, reload, back, see(text), gone(text), count(target), value(target), expect(name, ok, detail), shot(name), login(role), request(method, path, {data, headers}) and \`page\` (Playwright). Targets: \`button:Name\`, \`link:Name\`, \`label:Label\`, \`text:Text\`, \`testid:ID\`, or a CSS selector.${roles.length ? ` Roles to sign in as: ${roles.join(', ')}.` : ' The app has no test logins set up.'}`,
    `- Look at the screenshots you take (Read the PNG) before you call a screen right. The harness only sees what a script can see.`,
    '- Act as a user would: click what is on the screen; do not call the API or set state behind it to get past a broken control. Use only test accounts and data you create, with names that say they are tests.',
    '- You only report. Do not edit, create or delete any file of the app, and do not look for the cause in the code. Writes outside the scenarios folder are refused.',
    '- A wrong selector is your mistake, not a bug: check with --peek before you report a control as missing.',
  ]
}

function memoryLines(c: BriefContext): string[] {
  return [
    ...(c.rules.length ? ['', '## Rules from bugs missed before', ...c.rules.map(r => `- ${r}`)] : []),
    ...(c.missed.length ? ['', '## Bugs missed before in this app', 'Check the ones this feature could bring back:', ...c.missed.map(m => `- ${m}`)] : []),
  ]
}

const SHAPE = `{"verdict":"PASS|FAIL|BLOCKED","scenarios":[{"name":"as in the harness","criterion":"C1","kind":"main","result":"pass|fail|skipped","note":"why, when skipped"}],"failures":[{"title":"","criterion":"C1","severity":"critical|major|minor","steps":["go to /tickets","click New ticket"],"expected":"","actual":"","evidence":["screenshot path","log line"]}],"needs_eyes":["what a person must still check, and why"],"blocked_reason":""}`

export function testerBrief(spec: Spec, c: BriefContext, retest: Failure[] = []): string {
  return [
    `# Test: ${spec.title}`,
    `Goal: ${spec.goal}`,
    'Acceptance criteria:',
    ...spec.criteria.map((x, i) => `- ${criterionId(i)}: ${x}`),
    ...(spec.docs.length ? [`The spec, for detail: ${spec.docs.join(', ')}`] : []),
    ...(retest.length ? ['', '## Said to be fixed', 'Repeat these steps exactly first, then test everything again:', ...retest.map(f => `- ${f.title}: ${f.steps.join('; ')} (expected: ${f.expected})`)] : []),
    ...memoryLines(c),
    '',
    ...harnessGuide(c),
    '',
    '## Cover',
    'Every criterion, plus each kind below that applies to the feature:',
    ...KINDS.map(k => `- ${k}: ${KIND_HELP[k]}`),
    'Mark a criterion or kind that cannot be tested here (a real email, a third party sign-in) `skipped` with the reason, and add it to needs_eyes. Never report as passed what you did not see work.',
    '',
    '## Reply',
    'Reply with only this JSON in a ```json block. Verdict BLOCKED means the app could not be tested; FAIL means at least one failure. Severity minor is for cosmetic faults only.',
    SHAPE,
  ].join('\n')
}

// --- the verdict ---

export type Failure = { title: string; criterion?: string; severity: 'critical' | 'major' | 'minor'; steps: string[]; expected: string; actual: string; evidence: string[] }
export type Scenario = { name: string; criterion?: string; kind: string; result: 'pass' | 'fail' | 'skipped'; note?: string }
export type TesterReport = { verdict: 'PASS' | 'FAIL' | 'BLOCKED'; scenarios: Scenario[]; failures: Failure[]; needsEyes: string[]; blockedReason?: string }
// One line of the harness's results.jsonl.
export type Recorded = { name: string; criterion?: string; kind?: string; ok: boolean; checks: { name: string; ok: boolean; detail?: string }[]; error?: string; pageErrors?: string[]; consoleErrors?: string[]; failedRequests?: string[]; serverErrors?: string[]; blockedHosts?: string[]; shots?: string[]; steps?: string[] }

const texts = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]).map(String).map(s => s.trim()).filter(Boolean)

export function jsonIn(answer: string): any {
  const blocks = [...answer.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(m => m[1]!).reverse()
  for (const t of [...blocks, answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)]) {
    try { const v = JSON.parse(t); if (v && typeof v === 'object') return v } catch { /* the next candidate */ }
  }
  return undefined
}

export function parseReport(answer: string): TesterReport | undefined {
  const j = jsonIn(answer)
  const verdict = String(j?.verdict ?? '').toUpperCase()
  if (verdict !== 'PASS' && verdict !== 'FAIL' && verdict !== 'BLOCKED') return undefined
  return {
    verdict,
    scenarios: (Array.isArray(j.scenarios) ? j.scenarios : []).filter((s: any) => s?.name).map((s: any) => ({ name: String(s.name), criterion: s.criterion ? String(s.criterion) : undefined, kind: String(s.kind ?? 'other'), result: s.result === 'pass' || s.result === 'fail' ? s.result : 'skipped', note: s.note ? String(s.note) : undefined })),
    failures: (Array.isArray(j.failures) ? j.failures : []).filter((f: any) => f?.title).map((f: any) => ({ title: String(f.title), criterion: f.criterion ? String(f.criterion) : undefined, severity: ['critical', 'major', 'minor'].includes(f.severity) ? f.severity : 'major', steps: texts(f.steps), expected: String(f.expected ?? ''), actual: String(f.actual ?? ''), evidence: texts(f.evidence) })),
    needsEyes: texts(j.needs_eyes),
    blockedReason: j.blocked_reason ? String(j.blocked_reason) : undefined,
  }
}

export function parseResults(jsonl: string | undefined): Recorded[] {
  const last = new Map<string, Recorded>()
  for (const line of (jsonl ?? '').split('\n')) {
    if (!line.trim()) continue
    try { const r = JSON.parse(line); if (r?.name) last.set(r.name, { ...r, checks: Array.isArray(r.checks) ? r.checks : [] }) } catch { /* a cut line */ }
  }
  return [...last.values()]
}

const recordedPass = (r: Recorded) => r.ok && r.checks.length > 0 && r.checks.every(c => c.ok)

// What the report leaves open, to send back to the tester once.
export function gaps(report: TesterReport, recorded: Recorded[], criteria: number): string[] {
  if (report.verdict !== 'PASS') return []
  const out: string[] = []
  const byName = new Map(recorded.map(r => [r.name, r]))
  const passedFor = (id: string) => report.scenarios.some(s => s.criterion === id && s.result === 'pass' && byName.has(s.name) && recordedPass(byName.get(s.name)!))
  for (let i = 0; i < criteria; i++) {
    const id = criterionId(i)
    if (!passedFor(id) && !report.scenarios.some(s => s.criterion === id && s.result === 'skipped' && s.note)) out.push(`${id} has no recorded passing scenario and no reason for skipping it`)
  }
  for (const k of KINDS) if (!report.scenarios.some(s => s.kind === k && (s.result !== 'skipped' || s.note))) out.push(`no ${k} scenario (${KIND_HELP[k]}), nor a reason for skipping it`)
  return out
}

// The verdict is computed: the tester's word counts only where the harness
// recorded the same thing, and what was not tested is never a pass.
export function judge(report: TesterReport | undefined, recorded: Recorded[], criteria: number): TesterReport {
  const blocked = (blockedReason: string, r?: TesterReport): TesterReport => ({ verdict: 'BLOCKED', scenarios: r?.scenarios ?? [], failures: r?.failures ?? [], needsEyes: r?.needsEyes ?? [], blockedReason })
  if (!report) return blocked('the tester returned no readable report')
  const byName = new Map(recorded.map(r => [r.name, r]))
  const failures = [...report.failures]
  const scenarios = report.scenarios.map(s => {
    const r = byName.get(s.name)
    if (s.result !== 'pass' || !r || recordedPass(r)) return s
    const bad = r.checks.filter(c => !c.ok).map(c => `not so: ${c.name}${c.detail !== undefined ? ` (saw: ${c.detail || 'nothing'})` : ''}`)
    failures.push({ title: `${s.name}: ${bad[0] ?? r.error ?? 'nothing was checked'}`.slice(0, 160), criterion: s.criterion, severity: 'major', steps: r.steps ?? [], expected: bad.length ? r.checks.find(c => !c.ok)!.name : 'the scenario completes', actual: [...bad, ...(r.error ? [r.error] : [])].join('; ') || 'nothing was checked', evidence: r.shots ?? [] })
    return { ...s, result: 'fail' as const, note: 'the harness recorded a failure' }
  })
  // A script crash or a server error is a fault whatever the screen showed.
  for (const r of recorded) {
    const hard = [...new Set([...(r.pageErrors ?? []), ...(r.failedRequests ?? []).filter(f => /^5\d\d /.test(f))])]
    if (hard.length && !failures.some(f => hard.some(h => [f.title, f.actual, ...f.evidence].join(' ').includes(h.slice(0, 60))))) {
      failures.push({ title: `${r.name}: ${hard[0]!.slice(0, 120)}`, criterion: r.criterion, severity: 'major', steps: r.steps ?? [], expected: 'no uncaught script errors and no 5xx answers', actual: hard.slice(0, 5).join('; '), evidence: [...(r.shots ?? []).slice(-1), ...(r.serverErrors ?? []).slice(0, 5)] })
    }
  }
  const server = [...new Set(recorded.flatMap(r => r.serverErrors ?? []))]
  const needsEyes = [...report.needsEyes]
  if (server.length && !failures.length) needsEyes.push(`The server logged errors during passing scenarios: ${server.slice(0, 3).join(' / ')}`)
  const next = { ...report, scenarios, failures, needsEyes }
  if (report.verdict === 'BLOCKED') return blocked(report.blockedReason ?? 'the tester gave no reason', next)
  if (failures.length || report.verdict === 'FAIL') return failures.length ? { ...next, verdict: 'FAIL' } : blocked('the tester reported FAIL without a failure', next)
  const open = gaps(next, recorded, criteria).filter(g => /^C\d/.test(g))
  if (open.length) return blocked(`not everything was tested: ${open.join('; ')}`, next)
  if (!recorded.some(recordedPass)) return blocked('nothing was tested: the harness recorded no passing scenario', next)
  for (const s of scenarios) if (s.result === 'skipped' && s.note) needsEyes.push(`${s.criterion ?? s.kind} was not tested: ${s.note}`)
  return next
}

// --- fixing ---

export function fixFailuresBrief(spec: Spec, failures: Failure[], round: number, past: string[]): string {
  return [
    `# Fix what the tester found: ${spec.title} (round ${round} of ${MAX_ROUNDS})`,
    `Goal of the feature: ${spec.goal}`,
    ...spec.criteria.map((x, i) => `- ${criterionId(i)}: ${x}`),
    '',
    'A tester used the running app as a user would and saw these failures. Find the cause of each in the code and fix it there; do not hide the symptom. Fix nothing else.',
    ...failures.map((f, i) => [`\n## ${i + 1}. [${f.severity}] ${f.title}`, 'Steps:', ...f.steps.map((s, j) => `${j + 1}. ${s}`), `Expected: ${f.expected}`, `Actual: ${f.actual}`, ...(f.evidence.length ? [`Evidence: ${f.evidence.join(' ; ')}`] : [])].join('\n')),
    ...(past.length ? ['', '## Tried in earlier rounds', ...past.map(p => `- ${p}`)] : []),
    '',
    'Never weaken, skip or delete a test, and do not commit. Run the narrowest check that covers your change. Triad runs the full checks and the tester again.',
    'If a failure needs a change in another repository, or a decision that is not yours, return blocked and say which.',
    'Reply with only: status, summary, changes, verify, issues (one line per failure you did not fix, with why).',
  ].join('\n')
}

// --- the report ---

export type RunFacts = { title: string; url: string; devUrl?: string; local: boolean; commit: string; proof: string; rounds: string[]; dir: string; shots: string[]; date: string }

export function renderTest(r: TesterReport, f: RunFacts, notes: string[] = []): string {
  const link = f.local ? `none: the app ran inside this session${f.devUrl ? `. ${f.devUrl} shows this change after it is merged and deployed` : ''}` : f.url
  return [
    `# Test Report: ${f.title}`, '',
    `**Verdict**: ${r.verdict}`, `**Commit**: ${f.commit || 'unknown'}`, `**Date**: ${f.date}`, `**Dev link**: ${link}`, `**Build**: ${f.proof}`, '',
    ...(r.blockedReason ? [`Blocked: ${r.blockedReason}`, ''] : []),
    ...(r.failures.length ? ['## Still failing', ...r.failures.flatMap(x => [`- **[${x.severity}] ${x.title}**`, ...(x.steps.length ? [`  - Steps: ${x.steps.join(' > ')}`] : []), `  - Expected: ${x.expected}`, `  - Actual: ${x.actual}`, ...(x.evidence.length ? [`  - Evidence: ${x.evidence.join(' ; ')}`] : [])]), ''] : []),
    '## Tested', ...(r.scenarios.length ? ['| Scenario | Covers | Result | Note |', '|----------|--------|--------|------|', ...r.scenarios.map(s => `| ${cell(s.name)} | ${cell([s.criterion, s.kind].filter(Boolean).join(', '))} | ${s.result} | ${cell(s.note ?? '')} |`)] : ['_nothing_']), '',
    '## Needs your eyes', ...(r.needsEyes.length ? r.needsEyes.map(n => `- ${n}`) : ['_nothing_']), '',
    ...(f.rounds.length ? ['## Rounds', ...f.rounds.map(x => `- ${x}`), ''] : []),
    '## Screenshots', ...(f.shots.length ? [`In \`${f.dir}\` (not committed):`, ...f.shots.map(s => `- ${s}`)] : ['_none_']), '',
    ...(notes.length ? ['## Notes', ...notes.map(n => `- ${n}`), ''] : []),
  ].join('\n')
}
const cell = (s: string) => s.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ').trim()

export const verdictIn = (doc: string | undefined) => ({ verdict: doc?.match(/^\*\*Verdict\*\*: (PASS|FAIL|BLOCKED)$/m)?.[1], commit: doc?.match(/^\*\*Commit\*\*: ([0-9a-f]{7,64})$/m)?.[1] })

// --- missed bugs and rules ---

export type Missed = { id: string; date: string; bug: string; why: string; test: string; command: string; steps: string[] }

export function parseMissed(text: string | undefined): Missed[] {
  return (text ?? '').split(/^## (?=M-\d+)/m).slice(1).map(b => {
    const at = (k: string) => b.match(new RegExp(`^- \\*\\*${k}\\*\\*: (.*)$`, 'm'))?.[1]?.trim() ?? ''
    const h = b.split('\n')[0]!
    return { id: h.match(/^M-\d+/)![0], bug: h.replace(/^M-\d+:?\s*/, ''), date: at('Date'), why: at('Why it was missed'), test: at('Regression test').replace(/`/g, ''), command: at('Run it').replace(/`/g, ''), steps: at('Steps').split(' > ').filter(Boolean) }
  })
}

export const missedLine = (m: Missed) => `${m.id}: ${m.bug} (missed because: ${m.why || 'unknown'}; steps: ${m.steps.join(' > ') || 'see the log'})`

export function addMissed(text: string | undefined, m: Omit<Missed, 'id'>): { text: string; id: string } {
  const max = Math.max(0, ...parseMissed(text).map(x => Number(x.id.slice(2))))
  const id = `M-${String(max + 1).padStart(3, '0')}`
  const one = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim()
  const head = text?.trimEnd() || '# Missed Bugs\n\nBugs that reached a person after Triad called the work done, with the test that now catches each. Written by /triad:missed; the tester reads it on every run.'
  return { id, text: `${head}\n\n## ${id}: ${one(m.bug)}\n\n- **Date**: ${m.date}\n- **Why it was missed**: ${one(m.why)}\n- **Steps**: ${m.steps.map(one).join(' > ')}\n- **Regression test**: \`${m.test}\`\n- **Run it**: \`${one(m.command)}\`\n` }
}

export const parseRules = (text: string | undefined): string[] => (text ?? '').split('\n').filter(l => /^- \S/.test(l)).map(l => l.slice(2).trim())

const STOP = new Set('a an the and or of to in on at for with after before when is are be it its as by every each any that this check test'.split(' '))
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !STOP.has(w)).map(w => w.replace(/(ing|ed|es|s)$/, '')))
export function sameRule(a: string, b: string): boolean {
  const x = words(a), y = words(b)
  const both = [...x].filter(w => y.has(w)).length
  return both > 0 && both / Math.min(x.size, y.size) >= 0.75
}
export const mergeRules = (lists: string[][]): string[] => {
  const out: string[] = []
  for (const r of lists.flat()) if (!out.some(o => sameRule(o, r))) out.push(r)
  return out
}

export function ruleProblem(rule: string, existing: string[]): string | undefined {
  if (!rule) return 'the rule is empty'
  if (/\n/.test(rule) || rule.length > 200) return 'a rule is one line of at most 200 characters'
  const dup = existing.find(r => sameRule(r, rule))
  if (dup) return `an existing rule already covers it: "${dup}"`
  if (existing.length >= MAX_RULES) return `there are already ${existing.length} rules (limit ${MAX_RULES}); drop or merge one first`
  return undefined
}

export const RULES_HEADER = '# Tester Rules\n\nOne line each, approved by the user, at most 20 in all. The tester follows them on every run.\n'
export const addRule = (text: string | undefined, rule: string) => `${(text?.trimEnd() || RULES_HEADER.trimEnd())}\n${/^- /m.test(text ?? '') ? '' : '\n'}- ${rule}\n`

// A path that is a test, so a regression-test step cannot change the app.
export const isTestFile = (f: string) => /(^|\/)(tests?|e2e|spec|specs|__tests__|cypress)\//.test(f) || /(^|\/)test_[^/]+$|[._-](test|spec)\.[^/]+$|_test\.[^/]+$/.test(f)

export type Repro = { reproduced: boolean; steps: string[]; expected: string; actual: string; evidence: string[]; blockedReason?: string }
export function parseRepro(answer: string): Repro | undefined {
  const j = jsonIn(answer)
  if (typeof j?.reproduced !== 'boolean') return undefined
  return { reproduced: j.reproduced, steps: texts(j.steps), expected: String(j.expected ?? ''), actual: String(j.actual ?? ''), evidence: texts(j.evidence), blockedReason: j.blocked_reason ? String(j.blocked_reason) : undefined }
}

export function reproBrief(bug: string, c: BriefContext): string {
  return [
    '# Reproduce a reported bug', `A person found this while using the app: ${bug}`, '',
    'Make it happen in the running app and find the shortest steps that show it every time. Write one scenario whose check fails because of the bug, and run it twice. If you cannot make it happen, say so: never guess.',
    ...memoryLines(c), '', ...harnessGuide(c), '',
    '## Reply', 'Reply with only this JSON in a ```json block. Set blocked_reason only if the app could not be used at all.',
    '{"reproduced":true,"steps":[""],"expected":"","actual":"","evidence":[""],"blocked_reason":""}',
  ].join('\n')
}

export function regressionBrief(bug: string, r: Repro, regression: string | undefined): string {
  return [
    '# Write a regression test', `Bug: ${bug}`, 'Steps:', ...r.steps.map((s, i) => `${i + 1}. ${s}`), `Expected: ${r.expected}`, `Actual: ${r.actual}`, '',
    'Write one test that fails now because of this bug and will pass once it is fixed. Use the test setup the project already has, at the lowest level that really shows the bug (a browser test if only the browser shows it). Do not fix the bug: only test files may change; other changes are undone.',
    ...(regression ? [`This project runs such a test with: ${regression}`] : []),
    'Run it and see it fail on the assertion about the bug, not on a missing import, service or selector. Do not commit.', '',
    'Reply with only this JSON in a ```json block. `command` runs just this test from the repository root and starts what it needs.',
    '{"test":"path/of/the/test","command":"","fails_with":""}',
  ].join('\n')
}

export function missedFixBrief(bug: string, r: Repro, test: string, command: string, past: string[]): string {
  return [
    '# Fix a bug', `Bug: ${bug}`, 'Steps:', ...r.steps.map((s, i) => `${i + 1}. ${s}`), `Expected: ${r.expected}`, `Actual: ${r.actual}`, '',
    `The regression test ${test} fails because of it: \`${command}\`. Find the cause and fix it in the app. Do not change that test (changes to it are undone), fix nothing else, and do not commit.`,
    ...(past.length ? ['', '## Tried already', ...past.map(p => `- ${p}`)] : []), '',
    'Reply with only: status, summary, changes, verify, issues.',
  ].join('\n')
}

export function whyBrief(bug: string, r: Repro, report: string | undefined, rules: string[]): string {
  return [
    '# Why was this bug missed?', `Bug: ${bug}`, `Steps: ${r.steps.join(' > ')}`, `Actual: ${r.actual}`, '',
    report ? `The last test report for this app:\n${report.slice(0, 6000)}` : 'The app had no tester report when the bug was found.', '',
    'Say in one sentence what the testing did not do that would have caught it. Then decide whether other apps could have the same kind of bug; if so, word one general rule for the tester: one line, under 200 characters, about what to check, naming nothing specific to this app. No rule if it is a one-off or an existing rule covers it.',
    ...(rules.length ? ['Existing rules:', ...rules.map(x => `- ${x}`)] : []), '',
    'Change no files. Reply with only this JSON in a ```json block: {"why":"","rule":""}',
  ].join('\n')
}
