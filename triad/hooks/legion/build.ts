// The wave executor (wave-executor, execution-tracker) in mod code: waves in
// order, the plans of a wave in parallel (except those sharing files), one agent
// per plan at its persona's tier, verification commands run here, a SUMMARY.md
// per plan (failures too), STATE/ROADMAP updated as it goes, one commit per
// successful plan. Resumable: a plan with a successful SUMMARY is not run again.
import { SPEND_FILE } from '../budget.ts'
import { preBuildCheck } from './gates.ts'
import { ghTickPlan } from './github.ts'
import { loadPhase, loadProject, today, type Io, type Project } from './io.ts'
import {
  appendToSection, checkPhase, getSection, handoffOf, pad2, planWaves, progressBar, runGroups, setRoadmapRow, summaryStatus,
  succeeded, updateState, verificationCommands, overlaps, type Plan,
} from './planning.ts'
import { commitPhase, commitPlan, commitWave, renderSummary, type SummaryInput, type VerifyRun } from './render.ts'
import { BY_ID, findPersona, personaBrief, personaTextFor, ROSTER } from './registry.ts'
import type { Persona } from './personas.ts'
import { critique } from './critique.ts'
import { parseReply } from '../policy.ts'
import { profileOf, type Mode, type Scope } from './settings.ts'
import { OUTCOMES, agentScores, storeOutcome, taskTypeOf } from './memory.ts'
import { applyMode, escalationRows, loadProtocol, parseEscalations, type Escalation } from './escalation.ts'
import { blockerType, classifyFailure, detectManualEdits, envRetryBrief, loadLeftovers, recordAgentFiles, saveLeftovers, type Failure } from './resilience.ts'
import { checkSummary, compactedBody, compactedCovers, compactedPath, compactPhase, shouldCompact, COMPACT_TARGET } from './compact.ts'
import { renderDecisionSummary, selectionRationale, type Rationale } from './rationale.ts'
import { addWorktree, inWorktree, mergeWorktree, removeWorktree, worktreeFiles, type Worktree } from './worktree.ts'

export type AgentRun = { agentId?: string; answer?: string; deny?: string }
export interface Agents {
  // Starts an agent on a brief and resolves with its final answer. timeoutMs
  // replaces the default wait; an agent that does not answer in time is denied.
  // tester: runs as triad:triad-tester, held to these hosts and this one folder.
  run(o: { persona: Persona; brief: string; scope: Scope; label: string; timeoutMs?: number; tester?: { hosts: string[]; dir: string } }): Promise<AgentRun>
  // A follow-up message to an agent that already answered; resolves with its new answer.
  followUp(agentId: string, text: string): Promise<string | undefined>
  // Writes the mod saw this agent make (relative paths), and warnings it gave.
  writesOf(agentId: string): { files: string[]; warnings: string[] }
  usageOf(agentId: string): string | undefined
  maxParallel: number
}

// only: run just these plans (intent filters, two-wave stages); the phase is
// finalized only once every plan in it has succeeded.
// An agent's answer is saved before its plan is verified and committed, so a
// build cut off in between (a session restart) verifies and commits the saved
// answer on the next run instead of paying for the agent again. Under .triad/,
// never committed; removed once the plan's SUMMARY is written.
export const ANSWERS_DIR = '.triad/legion/answers'
export const answerPath = (n: number, id: string) => `${ANSWERS_DIR}/${pad2(n)}-${id}.json`
type SavedAnswer = { answer: string; files: string[]; at: string }
function parseSaved(text: string | undefined): SavedAnswer | undefined {
  try {
    const j = JSON.parse(text ?? '')
    if (j && typeof j.answer === 'string' && j.answer.trim()) return { answer: j.answer, files: Array.isArray(j.files) ? j.files.filter((f: unknown) => typeof f === 'string') : [], at: String(j.at ?? '') }
  } catch { /* none, or unreadable: the agent runs */ }
  return undefined
}
// Plans whose agent answered but whose build stopped before the answer was verified.
export async function interruptedPlans(io: Io): Promise<string[]> {
  return (await io.list(ANSWERS_DIR)).filter(e => !e.dir && e.name.endsWith('.json')).map(e => e.name.replace(/\.json$/, '')).sort()
}

export type BuildOptions = { phase?: number; wave?: number; rerun?: boolean; only?: string[]; log?: (s: string) => void }
export type PlanOutcome = { id: string; status: SummaryInput['status']; agent: string; files: string[]; failedChecks: string[]; skipped?: boolean; failure?: Failure; escalations?: Escalation[]; rationale?: Rationale }
export type BuildReport = { ok: boolean; phase?: number; error?: string; warnings: string[]; plans: PlanOutcome[]; stoppedAfterWave?: number; text: string }

const VERIFY_TIMEOUT = 10 * 60_000

export async function runVerification(io: Io, cmds: string[], wt?: Worktree, label = 'verification'): Promise<VerifyRun[]> {
  const out: VerifyRun[] = []
  if (io.long && cmds.length) {
    const rs = await io.long(cmds.map(c => inWorktree(wt, c)), label)
    return cmds.map((command, i) => { const r = rs[i] ?? { exitCode: 124, stdout: '', stderr: 'no result' }; return { command, exitCode: r.exitCode, passed: r.exitCode === 0, output: (r.stdout + r.stderr).slice(-4000) } })
  }
  for (const command of cmds) {
    let r
    try {
      r = await io.run(['bash', '-c', inWorktree(wt, command)], { timeoutMs: VERIFY_TIMEOUT })
    } catch (e) {
      r = { exitCode: 124, stdout: '', stderr: `did not finish: ${(e as Error).message}` }
    }
    out.push({ command, exitCode: r.exitCode, passed: r.exitCode === 0, output: (r.stdout + r.stderr).slice(-4000) })
  }
  return out
}

// `git status --porcelain` paths (renames by their new path).
export async function dirtyFiles(io: Io): Promise<Set<string>> {
  const r = await io.run(['git', 'status', '--porcelain', '--untracked-files=all'])
  const out = new Set<string>()
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    let p = line.slice(3)
    if (p.includes(' -> ')) p = p.split(' -> ')[1]!
    out.add(p.replace(/^"|"$/g, ''))
  }
  return out
}

// Puts files back as they were in HEAD and removes the new ones; returns those
// still changed. Tracked and new files are handled apart: one path git does not
// know makes `git checkout` restore nothing at all.
export async function revert(io: Io, files: string[]): Promise<string[]> {
  if (!files.length) return []
  const staged = await dirtyFiles(io)
  await io.run(['git', 'reset', '-q', '--', ...files])
  // Unstaging a rename shows the file it was moved from.
  const all = [...new Set([...files, ...[...await dirtyFiles(io)].filter(f => !staged.has(f))])]
  const head = await io.run(['git', 'ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...all])
  const tracked = new Set(head.stdout.split('\0').filter(Boolean))
  const old = all.filter(f => tracked.has(f))
  const added = all.filter(f => !tracked.has(f))
  if (old.length) await io.run(['git', 'checkout', 'HEAD', '--', ...old])
  // Without the list of tracked files nothing is known to be new, so nothing is deleted.
  if (added.length && head.exitCode === 0) await io.run(['git', 'clean', '-fdq', '--', ...added])
  const now = await dirtyFiles(io)
  return all.filter(f => now.has(f))
}

export async function commit(io: Io, files: string[], message: string): Promise<string | undefined> {
  if (!files.length) return undefined
  // The project's spend record travels with the plans (maxProjectSpend).
  if (!files.includes(SPEND_FILE) && (await io.read(SPEND_FILE)) !== undefined) files = [...files, SPEND_FILE]
  const add = await io.run(['git', 'add', '-A', '--', ...files])
  if (add.exitCode !== 0) return `git add failed: ${add.stderr.trim()}`
  const staged = await io.run(['git', 'diff', '--cached', '--quiet'])
  if (staged.exitCode === 0) return undefined // nothing to commit
  const c = await io.run(['git', 'commit', '-q', '-m', message])
  return c.exitCode === 0 ? undefined : `git commit failed: ${(c.stderr || c.stdout).trim()}`
}

// Caches and build output for the languages a phase writes, so they never sit
// untracked after a build. Lines already in .gitignore are kept as they are.
const IGNORES: [RegExp, string[]][] = [
  [/\.py$/, ['__pycache__/', '*.pyc', '.pytest_cache/', '.venv/']],
  [/\.(m?[jt]sx?|cjs)$|(^|\/)package\.json$/, ['node_modules/', 'dist/', 'coverage/']],
  [/\.rs$|(^|\/)Cargo\.toml$/, ['target/']],
  [/\.go$/, ['/bin/']],
  [/\.(java|kt)$/, ['build/', '*.class']],
]
export function gitignoreLines(files: string[], current: string): string[] {
  const have = new Set(current.split('\n').map(l => l.trim()))
  const want = IGNORES.filter(([re]) => files.some(f => re.test(f))).flatMap(([, lines]) => lines)
  return [...new Set(want)].filter(l => !have.has(l) && !have.has(l.replace(/\/$/, '')))
}

// Escalation blocks an agent emitted (agent-communication format), checked against Legion's escalation_format.
// What a plan's agent may write: its own files plus the shared sequential files.
const writableOf = (p: Plan) => [...p.fm.files_modified, ...p.fm.sequential_files]

export const escalationsIn = (text: string): Escalation[] => parseEscalations(text)

const listAfter = (text: string, key: string) => {
  const lines = text.split('\n')
  const i = lines.findIndex(l => new RegExp(`^\\s*${key}:`, 'i').test(l))
  if (i < 0) return []
  const first = lines[i]!.replace(new RegExp(`^\\s*${key}:\\s*`, 'i'), '').trim()
  const out = first && !/^none$/i.test(first) ? [first] : []
  for (let j = i + 1; j < lines.length && !/^\s*[a-z_]+:/i.test(lines[j]!) && !/^</.test(lines[j]!) && !/^\s*```/.test(lines[j]!); j++) if (lines[j]!.trim().replace(/^-\s*/, '')) out.push(lines[j]!.trim().replace(/^-\s*/, ''))
  return out
}

const HAIKU_REVIEWER = 'testing-qa-verification-specialist'

export function haikuReviewBrief(reviewer: Persona, author: Persona, brief: string, answer: string): string {
  return `${personaBrief(reviewer)}\n\n---\n\n# Review of a Haiku agent's plan work\nThe ${author.name} (${author.id}) ran the plan below on Haiku and reported the answer at the end. Read the files it changed, check them against the plan's tasks and done criteria, fix errors and omissions in those files only, run the verification commands, and reply in the return schema for the plan as a whole (your fixes included).\n\n## Plan brief\n${brief}\n\n## Haiku answer\n${answer}`
}

export function planBrief(o: { persona: Persona; plan: Plan; planText: string; phase: number; phaseName: string; wave: number; peers: string[]; handoffs: string; mode: Mode; haiku: boolean; personaText?: string; workdir?: string }): string {
  const { plan } = o
  return [
    o.personaText ?? personaBrief(o.persona),
    '',
    `# Plan ${plan.id}: ${plan.title}`,
    `Phase ${o.phase}: ${o.phaseName}. Wave ${o.wave}.${o.peers.length ? ` Running in parallel with ${o.peers.join(', ')}; do not touch their files.` : ''}`,
    `Control mode: ${o.mode}.`,
    '',
    '## Execution Context',
    ...(o.workdir ? [`- Working directory: ${o.workdir} (a git worktree of this project on its own branch). Make every change under it; the paths below are relative to it. Run commands there. Do not touch the main working tree.`] : []),
    `- Files you may write: ${writableOf(plan).join(', ') || '(none)'}${plan.fm.sequential_files.length ? ` (shared with other plans, written one plan at a time: ${plan.fm.sequential_files.join(', ')})` : ''}`,
    `- Files you must not touch: ${(plan.fm.files_forbidden ?? []).join(', ') || '(none listed)'}`,
    '- Triad runs the verification commands after you return, commits your work and writes the SUMMARY.md. Do not commit, and do not write SUMMARY or STATE files.',
    '- Run each task\'s verification commands yourself before returning; on a failure, one focused fix attempt, then report it.',
    '- If the plan leaves a decision open or needs a file outside its list, stop and return status blocked (or emit an <escalation> block) instead of guessing.',
    ...(o.handoffs ? ['', '## Handoff Context from Prior Wave', o.handoffs] : []),
    '',
    '## The plan',
    o.planText.replace(/^---\n[\s\S]*?\n---\n/, `---\n(frontmatter: files_modified ${plan.fm.files_modified.join(', ')}; verification ${verificationCommands(plan).join(' ; ')})\n---\n`),
    '',
    '## Return',
    'Reply with only this block (no transcript, no file contents):',
    'status: done | partial | blocked',
    'summary: one to five lines',
    'tasks: one line per task, "N done|partial|failed|skipped: what"',
    'changes:',
    '- <path> | <added|edited|deleted> | <what>',
    'verify: <command> => <result>, one per line',
    'decisions: key decisions, one per line, or none',
    'issues: problems met, one per line, or none',
    'handoff: what the next wave needs to know (key outputs, conventions), one per line, or none',
    'blocked_reason: <only when blocked>',
    'Plus any <escalation> blocks (severity, type, decision, context).',
    ...(o.haiku ? ['', `Writable files: ${writableOf(plan).join(', ') || 'none'}`] : []),
  ].join('\n')
}

function statusFrom(reply: ReturnType<typeof parseReply>, verify: VerifyRun[], escalations: Escalation[], warnings: string[]): SummaryInput['status'] {
  if (reply.status === 'blocked') return 'BLOCKED'
  if (verify.some(v => !v.passed)) return reply.status === 'done' ? 'Failed' : 'Partial'
  if (reply.status === 'partial' || !reply.status) return 'Partial'
  if (escalations.some(e => e.severity === 'blocker' && !e.problems)) return 'Partial'
  return warnings.length || escalations.some(e => e.severity === 'warning' || e.problems) ? 'Complete with Warnings' : 'Complete'
}

function taskList(plan: Plan, answer: string): SummaryInput['tasks'] {
  const names = [...plan.body.matchAll(/<name>([^<]+)<\/name>/g)].map(m => m[1]!.trim())
  const reported = listAfter(answer, 'tasks')
  return (names.length ? names : reported.map((_, i) => `Task ${i + 1}`)).map((name, i) => {
    const r = reported.find(l => new RegExp(`^(task\\s*)?${i + 1}\\b`, 'i').test(l)) ?? reported[i] ?? ''
    const st = r.match(/\b(done|partial|failed|skipped)\b/i)?.[1]?.toLowerCase() as SummaryInput['tasks'][number]['status'] | undefined
    return { name, status: st ?? (parseReply(answer).status === 'done' ? 'done' : 'partial') }
  })
}

export async function build(io: Io, agents: Agents, opts: BuildOptions = {}): Promise<BuildReport> {
  const log = opts.log ?? (() => {})
  const warnings: string[] = []
  const fail = (error: string): BuildReport => ({ ok: false, error, warnings, plans: [], text: `Build stopped: ${error}` })
  let p = await loadProject(io)
  if (!p.hasPlanning || p.project === undefined) return fail('no Legion project here (.planning/PROJECT.md is missing). Run /triad:start.')
  if (!p.state || !p.roadmap || !p.stateText || !p.roadmapText) return fail('.planning/STATE.md or ROADMAP.md is missing.')
  const malformed = await preBuildCheck(io)
  if (malformed) return fail(malformed)
  const n = opts.phase ?? p.state.phase
  if (!n) return fail('STATE.md names no phase. Run /triad:plan 1 first, or pass --phase N.')
  const note = `${p.state.phaseNote} ${p.state.status}`.toLowerCase()
  if (opts.phase === undefined && /\bcomplete\b|executed|pending review/.test(p.state.phaseNote.toLowerCase()) && !/executing/.test(note)) {
    return fail(`phase ${n} is already executed (${p.state.phaseNote}). Run /triad:review, or /triad:build --phase N to build another phase.`)
  }
  const ph = await loadPhase(io, p, n)
  if (!ph.plans.length || !ph.rel) return fail(`No plans found for Phase ${n}. Run /triad:plan ${n} first.`)
  // Pre-build validation: every plan must pass the plan-frontmatter schema once legacy forms are read.
  const invalid = ph.plans.filter(x => x.normalizedErrors.length)
  if (invalid.length) return fail(`plans in Phase ${n} fail the plan-frontmatter schema:\n${invalid.flatMap(x => x.normalizedErrors.map(e => `- ${x.file}: ${e}`)).join('\n')}\nFix the plans (/triad:plan ${n}) and build again.`)
  const info = p.roadmap.phases.find(x => x.phase === n)
  const phaseName = info?.name ?? p.roadmap.rows.find(r => r.phase === n)?.name ?? ph.dir!.replace(/^\d+-/, '')
  const settings = p.settings
  const mode = settings.control_mode as Mode
  const profile = profileOf(mode, await io.read('.planning/config/control-modes.yaml'))
  const prefix = settings.execution.commit_prefix
  const autoCommit = settings.execution.auto_commit !== false && !profile.read_only
  const esc = await loadProtocol(io)
  const protocol = esc.protocol
  warnings.push(...esc.warnings)
  const personaText = await personaTextFor(io)
  let useWorktrees = settings.execution.use_worktrees === true
  if (useWorktrees && !autoCommit) {
    warnings.push('execution.use_worktrees needs commits (auto_commit on, a writable control mode); plans run in the main tree')
    useWorktrees = false
  }

  // Hard stops (wave-executor plan discovery).
  const waves = planWaves(ph.plans, ROSTER)
  const personaOf = new Map<string, Persona>()
  for (const plan of ph.plans) {
    const name = plan.fm.agents[0] ?? (plan.fm.autonomous ? 'engineering-senior-developer' : undefined)
    if (!name) { waves.errors.push(`${plan.id} names no agent`); continue }
    const f = findPersona(name)
    if (f.persona) personaOf.set(plan.id, f.persona)
    else waves.errors.push(f.ambiguous ? `${plan.id}: agent "${name}" is ambiguous (${f.ambiguous.join(', ')})` : `${plan.id}: agent "${name}" is not in the roster`)
  }
  if (waves.errors.length) return fail(`the plans have problems:\n- ${waves.errors.join('\n- ')}\nFix the plans (/triad:plan ${n}) and build again.`)
  warnings.push(...waves.warnings, ...p.settingsWarnings)
  const crit = critique(ph.plans, settings.planning?.max_tasks_per_plan ?? 3, ROSTER)
  for (const i of crit.issues.filter(i => i.severity === 'BLOCKER' && i.rule !== 'waves')) warnings.push(`critique ${i.plan} ${i.rule}: ${i.message}`)
  // Manual edits to agent-written files since their plan's commit: corrective preferences.
  const manualEdits = await detectManualEdits(io, settings).catch(() => [])
  if (manualEdits.length) log(`manual edits recorded: ${manualEdits.length}`)
  const stamp = io.now().toISOString().replace(/\D/g, '').slice(0, 14)
  const boost = await agentScores(io, settings).catch(() => ({} as Record<string, number>))

  const outcomes: PlanOutcome[] = []
  const summaries = { ...ph.summaries }
  const ok = (id: string) => summaries[id] !== undefined && succeeded(summaryStatus(summaries[id]))
  const date = today(io)
  let state = p.stateText
  let roadmap = p.roadmapText
  const total = p.state.total ?? p.roadmap.rows.length
  const planned = ph.plans.length
  const doneCount = () => ph.plans.filter(x => ok(x.id)).length
  const overall = () => {
    const rows = p.roadmap!.rows.map(r => (r.phase === n ? { ...r, completed: doneCount(), plans: Math.max(r.plans ?? 0, planned) } : r))
    return rows.reduce((t, r) => ({ done: t.done + (r.completed ?? 0), all: t.all + (r.plans ?? 0) }), { done: 0, all: 0 })
  }
  const saveState = async (fields: Parameters<typeof updateState>[1]) => {
    const t = overall()
    state = updateState(state, { ...fields, progress: progressBar(t.done, t.all) })
    await io.write('.planning/STATE.md', state)
  }
  const resultsHeading = `## Phase ${n} Results`
  // The plans go into history before any code: /triad:start and /triad:plan only write them.
  if (autoCommit) {
    const docs = []
    for (const f of ['.planning/PROJECT.md', '.planning/ROADMAP.md', '.planning/STATE.md', '.planning/phases/.gitkeep']) if ((await io.read(f)) !== undefined) docs.push(f)
    const ignore = await io.read('.gitignore')
    const add = gitignoreLines(ph.plans.flatMap(x => x.fm.files_modified), ignore ?? '')
    if (add.length) {
      await io.write('.gitignore', `${ignore ? ignore.replace(/\n*$/, '\n') : ''}${add.join('\n')}\n`)
      docs.push('.gitignore')
    }
    const err = await commit(io, [...docs, ph.rel], `docs(${prefix}): plan phase ${n} — ${phaseName}\n\n${planned} plans across ${waves.waves.length} waves.`)
    if (err) warnings.push(err)
  }
  if (!getSection(state, new RegExp(`^##\\s+Phase ${n} Results`))) state = appendToSection(state, resultsHeading, `(build started ${date})`)
  await saveState({ phase: `${n} of ${total} (executing)`, status: `Phase ${n} executing — ${planned} plans across ${waves.waves.length} waves`, lastActivity: `Phase ${n} build (${date})` })

  let stopped: number | undefined
  for (const w of waves.waves) {
    if (opts.wave !== undefined && w.wave !== opts.wave) continue
    const mine = opts.only ? w.plans.filter(x => opts.only!.includes(x.id)) : w.plans
    const todo = mine.filter(x => opts.rerun || !ok(x.id))
    for (const x of mine.filter(x => !todo.includes(x))) outcomes.push({ id: x.id, status: 'Complete', agent: personaOf.get(x.id)!.id, files: [], failedChecks: [], skipped: true })
    if (!todo.length) continue
    // Dependencies must have succeeded (in this build or before it).
    const unmet = todo.flatMap(x => x.fm.depends_on.filter(d => !ok(d)).map(d => `${x.id} needs ${d}`))
    if (unmet.length) {
      warnings.push(`wave ${w.wave} not run: ${unmet.join('; ')}`)
      stopped = w.wave
      break
    }
    log(`wave ${w.wave}: ${todo.map(x => x.id).join(', ')}`)
    for (const group of runGroups(todo)) {
      for (let i = 0; i < group.length; i += Math.max(1, agents.maxParallel)) {
        const batch = group.slice(i, i + Math.max(1, agents.maxParallel))
        const before = await dirtyFiles(io)
        const leftovers = await loadLeftovers(io)
        // execution.use_worktrees: one worktree per plan; creation failures fall back to the main tree.
        const trees = new Map<string, Worktree>()
        if (useWorktrees) for (const plan of batch) {
          const wt = await addWorktree(io, plan.id, stamp)
          if (typeof wt === 'string') warnings.push(`${plan.id}: ${wt}; running in the main tree`)
          else trees.set(plan.id, wt)
        }
        const compacted = await io.read(compactedPath(ph.rel!, n))
        const runs = await Promise.all(batch.map(async plan => {
          const persona = personaOf.get(plan.id)!
          const wt = trees.get(plan.id)
          const full = plan.fm.depends_on.filter(d => summaries[d]).map(d => {
            const open = escalationRows(summaries[d]!).filter(e => e.status === 'pending' || e.status === 'deferred')
            return `### From Plan ${d}\n${handoffOf(summaries[d]!)}${open.length ? `\nUnresolved escalations: ${open.map(e => `#${e.n} ${e.severity} ${e.type}: ${e.decision} (${e.status})`).join('; ')}` : ''}`
          }).join('\n\n')
          // A COMPACTED.md covering every dependency replaces their longer handoff text.
          const useCompact = compacted !== undefined && plan.fm.depends_on.length > 0 && plan.fm.depends_on.every(d => compactedCovers(compacted).includes(d)) && compactedBody(compacted).length < full.length
          const handoffs = useCompact ? `(from ${pad2(n)}-COMPACTED.md, in place of the dependency summaries)\n${compactedBody(compacted!)}` : full
          const brief = planBrief({
            persona, plan, planText: (await io.read(`${ph.rel}/${plan.file}`)) ?? plan.body, phase: n, phaseName, wave: w.wave,
            peers: batch.filter(x => x !== plan).map(x => x.id), handoffs, mode, haiku: persona.tier === 'haiku',
            personaText: personaText(persona), workdir: wt ? `${io.root}/${wt.path}` : undefined,
          })
          const at = (fs: string[]) => (wt ? fs.map(f => `${wt.path}/${f}`) : fs)
          const scope: Scope = { planId: plan.id, mode, files_modified: at(writableOf(plan)), files_forbidden: at(plan.fm.files_forbidden ?? []) }
          // A plan marked `model: opus` (open-ended work) runs on the Opus coder.
          const runAs = plan.fm.model === 'opus' && persona.tier === 'sonnet' ? { ...persona, tier: 'opus' as const } : persona
          // A worktree build starts from a fresh worktree, so a saved answer only counts in the main tree.
          const saved = opts.rerun || wt ? undefined : parseSaved(await io.read(answerPath(n, plan.id)))
          if (saved) {
            log(`${plan.id}: verifying the answer its agent gave before the build was interrupted (${saved.at}); the agent does not run again`)
            return { plan, persona, r: { answer: saved.answer } as AgentRun, reviewerId: undefined as string | undefined, resumed: saved.files }
          }
          const save = async (run: AgentRun, ids: (string | undefined)[]) => {
            if (!run.answer?.trim()) return
            const files = [...new Set(ids.flatMap(id => (id ? agents.writesOf(id).files : [])))]
            await io.write(answerPath(n, plan.id), JSON.stringify({ answer: run.answer, files, at: io.now().toISOString() }) + '\n').catch(() => undefined)
          }
          const r = await agents.run({ persona: runAs, brief, scope, label: `plan ${plan.id}` })
          // User decision 1: a haiku-tier persona's work gets a Sonnet review that fixes
          // errors and omissions in the same files, then answers in the return schema.
          if (persona.tier !== 'haiku' || r.deny || r.answer === undefined) { await save(r, [r.agentId]); return { plan, persona, r, reviewerId: undefined as string | undefined, resumed: undefined as string[] | undefined } }
          const reviewer = BY_ID.get(HAIKU_REVIEWER)!
          const rb = haikuReviewBrief(reviewer, persona, brief, r.answer)
          const rv = await agents.run({ persona: reviewer, brief: rb, scope, label: `plan ${plan.id} sonnet review` })
          if (rv.deny || !rv.answer?.trim()) { warnings.push(`${plan.id}: sonnet review of the haiku work failed (${rv.deny ?? 'no answer'}); the work is unreviewed`); await save(r, [r.agentId]); return { plan, persona, r, reviewerId: undefined, resumed: undefined } }
          const reviewed = { ...r, answer: rv.answer }
          await save(reviewed, [r.agentId, rv.agentId])
          return { plan, persona, r: reviewed, reviewerId: rv.agentId, resumed: undefined }
        }))
        // Files changed by this batch, attributed to the plan that owns them.
        const after = await dirtyFiles(io)
        const changed = [...after].filter(f => !before.has(f) && !f.startsWith('.triad/') && !f.startsWith('.planning/'))
        const claimed = new Map<string, string[]>()
        const unclaimed: string[] = []
        for (const f of changed) {
          const owner = batch.find(x => writableOf(x).some(m => overlaps(f, m))) ?? batch.find(x => runs.find(r => r.plan === x)?.r.agentId && agents.writesOf(runs.find(r => r.plan === x)!.r.agentId!).files.includes(f))
          if (owner) claimed.set(owner.id, [...(claimed.get(owner.id) ?? []), f])
          else unclaimed.push(f)
        }
        const fileScope = !!protocol.modes[mode]?.fileScope
        let notReverted: string[] = []
        if (unclaimed.length && (mode === 'surgical' || profile.file_scope_restriction)) {
          // Surgical: changes outside every plan's files are reverted.
          notReverted = await revert(io, unclaimed).catch(() => unclaimed)
          const undone = unclaimed.filter(f => !notReverted.includes(f))
          if (undone.length) warnings.push(`reverted changes outside the plans' files (control mode ${mode}): ${undone.join(', ')}`)
          if (notReverted.length) warnings.push(`changes outside the plans' files could not be reverted (control mode ${mode}); check them by hand: ${notReverted.join(', ')}`)
        } else if (unclaimed.length) warnings.push(`changes outside every plan's files_modified (left uncommitted): ${unclaimed.join(', ')}`)

        for (const { plan, persona, r, reviewerId, resumed } of runs) {
          const wt = trees.get(plan.id)
          let answer = r.answer ?? ''
          const cmds = verificationCommands(plan)
          if (!r.deny && cmds.length) log(`${plan.id}: running ${cmds.length} verification command${cmds.length === 1 ? '' : 's'}`)
          let verify = r.deny ? [] : await runVerification(io, cmds, wt, `plan ${plan.id} verification`)
          // BLOCKER/ENVIRONMENT classification of a failed check or a blocked agent
          // (workflow-common Auto-Remediation): ENVIRONMENT gets one automatic retry, BLOCKER escalates.
          const failing = () => {
            if (verify.some(v => !v.passed)) return verify.filter(v => !v.passed).map(v => `$ ${v.command} (exit ${v.exitCode})\n${v.output.slice(-1500)}`).join('\n\n')
            const rp = parseReply(answer)
            return rp.status === 'blocked' ? rp.blockedReason || rp.summary.join(' ') || answer : undefined
          }
          let why = r.answer ? failing() : undefined
          let failure: Failure | undefined = why === undefined ? undefined : classifyFailure(why)
          if (failure?.kind === 'ENVIRONMENT' && r.agentId) {
            log(`${plan.id}: ENVIRONMENT ISSUE: ${failure.reason}. Attempting remediation...`)
            const again = await agents.followUp(r.agentId, envRetryBrief(failure, why!))
            if (again) answer = again
            verify = await runVerification(io, cmds, wt, `plan ${plan.id} verification`)
            const still = failing()
            failure = still === undefined ? { ...failure, retried: true, remediated: true } : { kind: 'BLOCKER', reason: `ENVIRONMENT issue persisted after one automatic retry: ${classifyFailure(still).reason}`, retried: true }
            why = still ?? why
          }
          const reply = parseReply(answer)
          const raised = parseEscalations(answer, protocol)
          const seen = r.agentId ? agents.writesOf(r.agentId) : { files: [], warnings: [] }
          if (reviewerId) { const rw = agents.writesOf(reviewerId); seen.files.push(...rw.files); seen.warnings.push(...rw.warnings) }
          // surgical auto_escalate_file_scope: out-of-scope access is a blocker even without a block.
          for (const wmsg of seen.warnings) raised.push({ severity: fileScope ? 'blocker' : 'warning', type: 'scope', decision: wmsg, status: 'pending' })
          if (fileScope && unclaimed.length) raised.push({ severity: 'blocker', type: 'scope', decision: `Out-of-scope changes were ${notReverted.length ? `not all reverted (left: ${notReverted.join(', ')})` : 'reverted'}: ${unclaimed.join(', ')}`, context: `Control mode ${mode} auto-escalates file access outside files_modified${batch.length > 1 ? ` (batch ${batch.map(x => x.id).join(', ')})` : ''}.`, status: 'pending' })
          if (failure?.kind === 'BLOCKER') raised.push({ severity: 'blocker', type: blockerType(why ?? ''), decision: `Resolve: ${failure.reason}`, context: `${verify.some(v => !v.passed) ? `Verification failed (${verify.filter(v => !v.passed).map(v => v.command).join('; ')})` : 'The agent returned blocked'}; a BLOCKER is not auto-fixed.`, status: 'pending' })
          const escalations = raised.map(e => applyMode(e, mode, protocol))
          let status: SummaryInput['status'] = r.deny ? 'Failed' : !r.answer ? 'Failed' : statusFrom(reply, verify, escalations, [])
          // Only what git still sees as changed: naming a file that was deleted again, or an ignored one, fails the whole `git add`.
          const dirtyNow = wt ? new Set<string>() : await dirtyFiles(io)
          const files = wt
            ? (await worktreeFiles(io, wt)).filter(f => !f.startsWith('.triad/') && !f.startsWith('.planning/')).sort()
            : [...new Set([
              ...(claimed.get(plan.id) ?? []),
              ...[...seen.files, ...(resumed ?? [])].filter(f => writableOf(plan).some(m => overlaps(f, m))),
              // A resumed plan's files were already changed when this build started.
              ...(resumed ? [...before].filter(f => !f.startsWith('.triad/') && !f.startsWith('.planning/') && writableOf(plan).some(m => overlaps(f, m))) : []),
              // Files earlier attempts at this plan left uncommitted.
              ...(leftovers[plan.id] ?? []),
            ])].filter(f => dirtyNow.has(f)).sort()
          const skipped = wt || !autoCommit ? [] : [...dirtyNow].filter(f => before.has(f)).filter(f => !f.startsWith('.triad/') && !f.startsWith('.planning/') && !files.includes(f) && writableOf(plan).some(m => overlaps(f, m)))
          if (skipped.length) warnings.push(`${plan.id}: in its files_modified but already changed before the build (left uncommitted): ${skipped.join(', ')}`)
          let error = r.deny ? `The agent could not start: ${r.deny}` : !r.answer ? 'The agent did not return an answer.' : status === 'Failed' ? `Verification failed: ${verify.filter(v => !v.passed).map(v => v.command).join('; ')}` : undefined
          // Worktree: merged back once verification passed; a conflict is aborted, fails the plan, and keeps the worktree.
          if (wt && succeeded(status)) {
            const m = await mergeWorktree(io, wt, plan.id, prefix)
            if (m.ok) await removeWorktree(io, wt)
            else {
              status = 'Failed'
              error = `Merge conflict: ${wt.branch} could not be merged into the main tree${m.conflicts.length ? ` (${m.conflicts.join(', ')})` : ''}; the merge was aborted and the worktree is kept at ${wt.path} for inspection.${m.error ? ` ${m.error}` : ''}`
              escalations.push(applyMode({ severity: 'blocker', type: 'scope', decision: `Resolve the merge conflict of plan ${plan.id}${m.conflicts.length ? ` in ${m.conflicts.join(', ')}` : ''}`, context: `Worktree ${wt.path} (branch ${wt.branch}) is kept; merge it by hand or remove it and rerun the plan.`, status: 'pending' }, mode, protocol))
              warnings.push(`${plan.id}: merge conflict; worktree kept at ${wt.path}`)
            }
          } else if (wt) warnings.push(`${plan.id}: not merged (${status}); worktree kept at ${wt.path} for inspection`)
          const s: SummaryInput = {
            planId: plan.id, title: plan.title, wave: w.wave, agent: persona.id, status, date,
            tasks: taskList(plan, answer), files, verification: verify,
            decisions: listAfter(answer, 'decisions'),
            issues: [
              ...listAfter(answer, 'issues'), ...(reply.blockedReason ? [`Blocked: ${reply.blockedReason}`] : []),
              ...(failure ? [failure.remediated ? `Auto-remediated: ${failure.reason} → one retry → passed` : `${failure.kind}: ${failure.reason}`] : []),
            ],
            escalations,
            handoff: { keyOutputs: files, decisions: listAfter(answer, 'decisions'), openQuestions: [], conventions: listAfter(answer, 'handoff') },
            requirements: plan.fm.requirements,
            error,
            tokens: r.agentId ? agents.usageOf(r.agentId) : undefined,
            failure,
            // Omitted for autonomous plans, as Legion does.
            selection: plan.fm.autonomous ? undefined : selectionRationale(persona, `${plan.title}\n${plan.body}`, boost),
          }
          const summaryText = renderSummary(s)
          for (const e of checkSummary(summaryText, { verificationDeclared: cmds.length > 0 && !!r.answer, escalations: escalations.length, decisions: s.decisions.length })) warnings.push(`SUMMARY ${plan.id}: ${e}`)
          summaries[plan.id] = summaryText
          await io.write(`${ph.rel}/${plan.id}-SUMMARY.md`, summaryText)
          await io.run(['rm', '-f', answerPath(n, plan.id)]).catch(() => undefined)
          const okNow = succeeded(status)
          state = appendToSection(state, resultsHeading, `- Plan ${plan.id} (Wave ${w.wave}): ${plan.title} — ${okNow ? status : `${status.toUpperCase()}: ${(s.error ?? reply.blockedReason ?? reply.summary[0] ?? '').slice(0, 200)}`}`)
          await saveState({ status: `Phase ${n} executing — Plan ${plan.id} ${okNow ? 'complete' : 'failed'}`, lastActivity: `Plan ${plan.id} execution (${date})` })
          // Memory: one outcome record per plan (memory-manager Store Outcome).
          const rec = await storeOutcome(io, settings, {
            phase: n, plan: plan.id, agent: persona.id, task_type: taskTypeOf(persona), tags: [ph.dir!.replace(/^\d+-/, ''), persona.division.toLowerCase()],
            outcome: status === 'Complete' ? 'success' : status === 'Complete with Warnings' ? 'partial' : 'failed',
            summary: `${plan.title}: ${status}${s.error ? ` — ${s.error.slice(0, 120)}` : ''}`,
          }).catch(() => undefined)
          let committed = false
          if (okNow && autoCommit) {
            const err = await commit(io, [...files, `${ph.rel}/${plan.id}-SUMMARY.md`, ...(rec ? [OUTCOMES] : [])], commitPlan(prefix, plan.id, plan.title, n, phaseName, w.wave, plan.fm.requirements))
            if (err) warnings.push(`${plan.id}: ${err}`)
            else committed = true
          }
          if (!wt) await saveLeftovers(io, plan.id, okNow && (committed || !autoCommit) ? [] : files).catch(() => undefined)
          // Content hashes of what the agent wrote, for manual-edit detection at the next build.
          await recordAgentFiles(io, { files, plan: plan.id, agent: persona.id, phase: n, committed }).catch(() => undefined)
          if (okNow && settings.integrations?.github === 'enabled') {
            const gh = await ghTickPlan(io, n, plan.id).catch(() => undefined)
            if (gh) log(gh)
          }
          outcomes.push({ id: plan.id, status, agent: persona.id, files, failedChecks: verify.filter(v => !v.passed).map(v => v.command), failure, escalations, rationale: s.selection })
          log(`${plan.id}: ${status}${failure ? ` [${failure.kind}]` : ''}`)
        }
      }
    }
    // After the wave: ROADMAP row and a state commit.
    const failedHere = outcomes.filter(o => todo.some(t => t.id === o.id) && !succeeded(o.status))
    const last = w.wave === waves.waves[waves.waves.length - 1]!.wave
    roadmap = setRoadmapRow(roadmap, n, { plans: Math.max(p.roadmap.rows.find(r => r.phase === n)?.plans ?? 0, planned), completed: doneCount(), status: failedHere.length ? 'Partial' : last && ph.plans.every(x => ok(x.id)) ? 'Executed' : 'In Progress' })
    await io.write('.planning/ROADMAP.md', roadmap)
    // Compaction: when the phase is complete, or once the completed handoffs outgrow the budget.
    const compactedFiles: string[] = []
    if (!failedHere.length && shouldCompact(ph.plans, summaries, ph.plans.every(x => ok(x.id)))) {
      const c = compactPhase({ n, dir: ph.dir!, name: phaseName, date, plans: ph.plans, summaries })
      if (c) {
        await io.write(compactedPath(ph.rel!, n), c.text)
        compactedFiles.push(compactedPath(ph.rel!, n))
        log(`compacted ${c.covered.length} summaries (${Math.round(c.ratio * 100)}%)`)
        if (c.ratio > COMPACT_TARGET) warnings.push(`${pad2(n)}-COMPACTED.md is ${Math.round(c.ratio * 100)}% of the summaries it covers (target at most ${COMPACT_TARGET * 100}%)`)
        if (c.missing.length) warnings.push(`compaction: ${c.missing.join(', ')} were missing from the summaries and were added`)
      }
    }
    const t = overall()
    if (autoCommit) {
      const err = await commit(io, ['.planning/STATE.md', '.planning/ROADMAP.md', ...todo.map(x => `${ph.rel}/${x.id}-SUMMARY.md`), ...compactedFiles], commitWave(prefix, w.wave, n, todo.length - failedHere.length, todo.length, t.done, t.all))
      if (err) warnings.push(err)
    }
    if (failedHere.length) { stopped = w.wave; break }
  }

  const allOk = ph.plans.every(x => ok(x.id))
  const failed = ph.plans.filter(x => summaries[x.id] !== undefined && !ok(x.id))
  if ((opts.wave === undefined && !opts.only) || allOk) {
    if (allOk) {
      await saveState({ phase: `${n} of ${total} (executed, pending review)`, status: `Phase ${n} complete — all plans executed successfully`, nextAction: `Run \`/triad:review\` to verify Phase ${n}: ${phaseName}` })
      roadmap = setRoadmapRow(roadmap, n, { status: 'Executed', completed: doneCount() })
    } else {
      await saveState({ phase: `${n} of ${total} (partial — ${failed.length} plan(s) failed)`, status: `Phase ${n} partial — ${failed.map(f => f.id).join(', ')} failed${stopped !== undefined ? `, stopped after wave ${stopped}` : ''}, review needed`, nextAction: `Fix the failed plans and run \`/triad:build\` again (completed plans are kept), or run \`/triad:review\`` })
      roadmap = setRoadmapRow(roadmap, n, { status: 'Partial', completed: doneCount() })
    }
    await io.write('.planning/ROADMAP.md', roadmap)
    if (autoCommit) {
      const err = await commit(io, ['.planning/STATE.md', '.planning/ROADMAP.md'], allOk ? commitPhase(prefix, n, phaseName) : `chore(${prefix}): phase ${n} build stopped — ${phaseName}`)
      if (err) warnings.push(err)
    }
  }
  // With only, success means the selected plans succeeded; the rest of the phase is someone else's run.
  const selectedOk = opts.only ? ph.plans.filter(x => opts.only!.includes(x.id)).every(x => ok(x.id)) && stopped === undefined : allOk
  const held = opts.only ? ph.plans.filter(x => !opts.only!.includes(x.id) && !ok(x.id)).map(x => x.id) : []
  // escalation-protocol routing in the report: warnings highlighted, blockers pending a user decision, invalid blocks flagged.
  const escText = outcomes.flatMap(o => (o.escalations ?? []).map((e, i) => e.problems?.length
    ? `- [INVALID ESCALATION] ${o.id} #${i + 1}: ${e.problems.join('; ')}`
    : e.severity === 'blocker' ? `- [ESCALATION BLOCKER] ${o.id} #${i + 1} ${e.type}: ${e.decision} — pending; ask the user to approve, reject or defer, then record it with the escalation tool`
    : e.severity === 'warning' ? `- [ESCALATION WARNING] ${o.id} #${i + 1} ${e.type}: ${e.decision}` : undefined).filter((x): x is string => !!x))
  const text = [
    `Phase ${n}: ${phaseName} — ${allOk ? 'all plans executed' : selectedOk ? `selected plans executed${held.length ? ` (not run: ${held.join(', ')})` : ''}` : 'build incomplete'}`,
    ...outcomes.map(o => `- ${o.id} ${o.agent}: ${o.status}${o.skipped ? ' (already done, skipped)' : ''}${o.failedChecks.length ? ` — failed: ${o.failedChecks.join('; ')}` : ''}${o.failure ? ` [${o.failure.kind}${o.failure.remediated ? ', auto-remediated' : ''}: ${o.failure.reason}]` : ''}`),
    ...(escText.length ? ['', 'Escalations:', ...escText] : []),
    ...(outcomes.some(o => !o.skipped) ? ['', ...renderDecisionSummary(outcomes.filter(o => !o.skipped).map(o => ({ plan: o.id, agent: o.agent, rationale: o.rationale, escalations: o.escalations?.length ?? 0 })))] : []),
    ...(manualEdits.length ? ['', 'Manual edits since the last build, recorded as corrective preferences (.planning/memory/PREFERENCES.md):', ...manualEdits.map(x => `- ${x}`)] : []),
    ...(warnings.length ? ['', 'Warnings:', ...warnings.map(x => `- ${x}`)] : []),
    '',
    allOk ? `Next: /triad:review` : selectedOk ? 'Next: the plans not run here' : `Next: fix ${failed.map(f => f.id).join(', ') || 'the plans'} and run /triad:build again`,
  ].join('\n')
  return { ok: selectedOk, phase: n, warnings, plans: outcomes, stoppedAfterWave: stopped, text }
}

export { BY_ID, checkPhase, pad2 }
export type { Project }
