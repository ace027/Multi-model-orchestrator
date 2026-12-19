import { describe, expect, mock, test } from 'claude-code/testing'
import { memIo } from './testkit.ts'
import { parseRepos, pickRepo, relIn, repoArg, repoOf, reposGuide } from './hooks/repos.ts'
import { planWrite, projectInit } from './hooks/legion/handlers.ts'
import { mapBuild } from './hooks/legion/map.ts'
import { refreshIfStale } from './hooks/legion/automap.ts'
import { askedToPush, commandDir, onlyUnpushed, pushCommand, wipRef } from './hooks/push.ts'

describe('repos option', () => {
  test('the start directory is always the first repo; entries are name=path or bare paths', () => {
    expect(parseRepos('', '/work/psa').repos).toEqual([{ name: 'psa', root: '/work/psa' }])
    expect(parseRepos('rmm=../RMM, ../Shared-Lib/', '/work/psa').repos).toEqual([
      { name: 'psa', root: '/work/psa' }, { name: 'rmm', root: '/work/RMM' }, { name: 'shared-lib', root: '/work/Shared-Lib' },
    ])
    // Naming the start directory renames it; an absolute path works too.
    expect(parseRepos('portal=., rmm=/srv/rmm', '/work/psa').repos).toEqual([{ name: 'portal', root: '/work/psa' }, { name: 'rmm', root: '/srv/rmm' }])
    expect(parseRepos('auto', '/work/psa', ['/work/rmm', '/work/docs']).repos.map(r => r.name)).toEqual(['psa', 'rmm', 'docs'])
    const dup = parseRepos('a=../x, a=../y', '/work/psa')
    expect(dup.repos.map(r => r.root)).toEqual(['/work/psa', '/work/x'])
    expect(dup.errors[0]).toMatch(/two repos are named "a"/)
  })

  test('picking a repo: by name, by --repo in flags, or the default', () => {
    const repos = parseRepos('rmm=../rmm', '/work/psa').repos
    expect(pickRepo(repos, { phase: 1 })).toEqual({ repo: repos[0]!, input: { phase: 1 } })
    expect(pickRepo(repos, { repo: 'RMM', phase: 2 })).toEqual({ repo: repos[1]!, input: { phase: 2 } })
    expect(pickRepo(repos, { flags: '--two-wave --repo rmm --auto' })).toEqual({ repo: repos[1]!, input: { flags: '--two-wave --auto' } })
    expect((pickRepo(repos, { repo: 'nope' }) as any).error).toMatch(/no repo named "nope". Repos in this session: psa \(\/work\/psa\), rmm \(\/work\/rmm\)/)
    expect(repoArg('status --repo=rmm --dry-run')).toEqual({ name: 'rmm', rest: 'status --dry-run' })
    expect(repoArg('validate --ci')).toEqual({ rest: 'validate --ci' })
  })

  test('a file belongs to the deepest repo holding it', () => {
    const repos = parseRepos('rmm=../rmm, sub=./packages/sub', '/work/psa').repos
    expect(repoOf(repos, '/work/rmm/src/a.ts', '/work/psa')?.name).toBe('rmm')
    expect(repoOf(repos, 'packages/sub/x.ts', '/work/psa')?.name).toBe('sub')
    expect(repoOf(repos, '/work/psa/src/a.ts', '/work/psa')?.name).toBe('psa')
    expect(repoOf(repos, '/work/rmm2/a.ts', '/work/psa')).toBeUndefined()
    expect(relIn('/work/rmm', '/work/rmm/src/a.ts')).toBe('src/a.ts')
    expect(reposGuide(repos)).toContain('- rmm: /work/rmm\n')
  })
})

// Two repos on disk: /work/psa (the start directory) and /work/rmm.
function world(on: any, files: Record<string, string>, log: { writes: Record<string, string>; spawns: any[]; tools: any[]; runs: { argv: string[]; cwd: string }[] }, run?: (argv: string[], cwd?: string) => string | void) {
  mock.store(on)
  on('session.start', () => ({ cwd: '/work/psa' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('tool.register', (_$: any, e: any) => { log.tools.push(e); return { value: { tool: 'mcp__triad__' + e.name } } })
  on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
  on('fs.write', (_$: any, e: any) => { log.writes[e.path] = e.text; files[e.path] = e.text; return { value: undefined } })
  on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
  on('fs.stat', (_$: any, e: any) => {
    if (e.path in files || Object.keys(files).some(k => k.startsWith(e.path + '/'))) return { value: { mtimeMs: 1, size: 1, kind: 'file' } }
    throw new Error('ENOENT')
  })
  on('fs.list', (_$: any, e: any) => {
    const pre = e.path.replace(/\/$/, '') + '/'
    const out = new Map<string, boolean>()
    for (const k of Object.keys(files)) if (k.startsWith(pre)) { const rest = k.slice(pre.length); const i = rest.indexOf('/'); out.set(i < 0 ? rest : rest.slice(0, i), i >= 0) }
    if (!out.size) throw new Error('ENOENT')
    return { value: [...out].map(([name, dir]) => ({ name, kind: dir ? 'dir' : 'file' })) }
  })
  on('process.run', (_$: any, e: any) => {
    log.runs.push({ argv: e.argv, cwd: e.init?.cwd })
    const out = run?.(e.argv, e.init?.cwd)
    return { value: { exitCode: e.argv[1] === 'diff' ? 1 : 0, stdout: typeof out === 'string' ? out : '', stderr: '' } }
  })
  on('ui.log', (_$: any, e: any) => { (log as any).shown?.push(e.text); return { value: undefined } })
  on('ui.status', () => ({ value: undefined }))
  on('prompt.section', (_$: any, e: any) => ({ text: e.text }))
  let n = 0
  on('agent.spawn', (_$: any, e: any) => { log.spawns.push(e); return { model: e.model, agentId: `agent${++n}` } })
}
const newLog = () => ({ writes: {} as Record<string, string>, spawns: [] as any[], tools: [] as any[], runs: [] as { argv: string[]; cwd: string }[], shown: [] as string[] })
const start = ($: any) => $.session.start({ cwd: '/work/psa', surface: null, isInteractive: false })

// A Legion project's files at a root, from projectInit on an in-memory repo.
async function project(name: string, root: string): Promise<Record<string, string>> {
  const io = memIo()
  await projectInit(io, { name, description: `${name} app.`, phases: [{ name: 'Core', goal: `Build the ${name} core`, plans: 1 }] } as any)
  return Object.fromEntries([...io.files].map(([k, v]) => [`${root}/${k}`, v]))
}

describe('a session with two repos', () => {
  test('one repo: no repo parameter, no repos guidance', async ($, on) => {
    const log = newLog()
    world(on, {}, log)
    await start($)
    expect(log.tools.find(t => t.name === 'planning_status').inputSchema.properties?.repo).toBeUndefined()
    const s: any = await $.prompt.section({ name: 'communication', text: '' } as any)
    expect(s.text).not.toContain('## Repos')
  })

  test('every Legion tool takes the repo; the guidance names both; /triad repos lists them', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const files = { ...(await project('PSA', '/work/psa')), ...(await project('RMM', '/work/rmm')) }
    world(on, files, log)
    await start($)
    const legion = log.tools.filter(t => t.name !== 'delegate_menial')
    expect(legion.length).toBeGreaterThan(10)
    expect(legion.every(t => t.inputSchema.properties.repo?.enum?.join() === (t.name === 'map' ? 'psa,rmm,all' : 'psa,rmm'))).toBe(true)
    expect(log.writes['/work/rmm/.triad/.gitignore']).toBe('*\n')
    expect(log.writes['/work/psa/.triad/.gitignore']).toBe('*\n')
    const s: any = await $.prompt.section({ name: 'communication', text: '' } as any)
    expect(s.text).toContain('- psa: /work/psa (start directory, the default)\n- rmm: /work/rmm')
    const out: any = await $.command.run({ command: 'triad', args: 'repos' } as any)
    expect(out.text).toMatch(/- psa \(default\): \/work\/psa, phase 0 of 1 \(Initialized/)
    expect(out.text).toMatch(/- rmm: \/work\/rmm, phase 0 of 1 \(Initialized[^\n]*; validate: 4 passed/)
  })

  test('/triad status and planning_status read the named repo\'s project', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const files = { ...(await project('PSA', '/work/psa')), ...(await project('RMM', '/work/rmm')) }
    world(on, files, log)
    await start($)
    expect(((await $.command.run({ command: 'triad', args: 'status' } as any)) as any).text).toMatch(/^Repo psa \(\/work\/psa\)\n[\s\S]*PSA/)
    const rmm: any = await $.command.run({ command: 'triad', args: 'status --repo rmm' } as any)
    expect(rmm.text).toMatch(/^Repo rmm \(\/work\/rmm\)\n[\s\S]*RMM/)
    expect(rmm.text).not.toContain('PSA')
    const st: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's', repo: 'rmm' } as any)
    expect(st.result).toMatch(/^Repo rmm \(\/work\/rmm\)\n[\s\S]*RMM/)
    const bad: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's2', repo: 'crm' } as any)
    expect(bad.result).toMatch(/no repo named "crm"/)
    expect(((await $.command.run({ command: 'triad', args: 'status --repo crm' } as any)) as any).text).toMatch(/no repo named "crm"/)
  })

  test('a write is checked against the rules of the repo it lands in', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {
      '/work/rmm/.planning/config/directory-mappings.yaml': 'mappings:\n  tests:\n    paths: ["tests"]\nenforcement:\n  strictness: strict\n',
    }
    world(on, files, log)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    const no: any = await $.tool.call({ tool: 'Write', file_path: '/work/rmm/src/a.test.ts', content: 'x', agentId: c.agentId } as any)
    expect(String(no.deny)).toContain('suggested location: tests/a.test.ts')
    expect(Object.keys(log.writes).some(k => k.startsWith('/work/rmm/.planning/logs/authority-decisions-'))).toBe(true)
    // The start repo has no mappings: the same file there is fine.
    expect(((await $.tool.call({ tool: 'Write', file_path: '/work/psa/src/a.test.ts', content: 'x', agentId: c.agentId } as any)) as any).deny).toBeUndefined()
    expect(((await $.tool.call({ tool: 'Write', file_path: '/work/rmm/tests/a.test.ts', content: 'x', agentId: c.agentId } as any)) as any).deny).toBeUndefined()
  })

  test('each repo has its own project budget, from its own SPEND.json', { options: { repos: 'rmm=../rmm', maxProjectSpend: 0.5 } }, async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {
      ...(await project('PSA', '/work/psa')), ...(await project('RMM', '/work/rmm')),
      '/work/rmm/.planning/SPEND.json': JSON.stringify({ sessions: { old: { usd: 1, at: '2026-10-01T00:00:00Z' } } }),
    }
    world(on, files, log)
    await start($)
    const psa: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 'a' } as any)
    expect(psa.result).toMatch(/\$0\.00 of \$0\.50 spent on the project/)
    const rmm: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 'b', repo: 'rmm' } as any)
    expect(rmm.result).toMatch(/\$1\.00 of \$0\.50 spent on the project \(maxProjectSpend\): maxProjectSpend reached, stop/)
    // This session's line goes into each project it worked on.
    await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 'c', repo: 'rmm' } as any)
    expect(Object.keys(JSON.parse(log.writes['/work/psa/.planning/SPEND.json']!).sessions)).toEqual(['sess-1'])
    expect(Object.keys(JSON.parse(log.writes['/work/rmm/.planning/SPEND.json']!).sessions).sort()).toEqual(['old', 'sess-1'])
    const again: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 'd' } as any)
    expect(again.result).toMatch(/\$0\.00 of \$0\.50 spent on the project/)
  })

  test('a persona run in another repo starts its agent there, its brief naming the repo', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const files = { ...(await project('PSA', '/work/psa')), ...(await project('RMM', '/work/rmm')) }
    world(on, files, log)
    await start($)
    await $.tool.call({ tool: 'mcp__triad__persona_run', tool_use_id: 'p', repo: 'rmm', runs: [{ agent: 'engineering-senior-developer', brief: 'Review the device API' }] } as any)
    expect(log.spawns.length).toBeGreaterThan(0)
    expect(log.spawns[0].cwd).toBe('/work/rmm')
    expect(log.spawns[0].prompt).toContain('Repo: /work/rmm. Plan paths are relative to it')
  })

  test('a build in another repo verifies and commits there', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const io = memIo()
    await projectInit(io, { name: 'RMM', description: 'RMM API.', phases: [{ name: 'Core', goal: 'Build the device API', plans: 1 }] } as any)
    await planWrite(io, { phase: 1, context: { goal: 'core' }, plans: [{
      plan: 1, title: 'Plan 1', wave: 1, agents: ['engineering-backend-architect'], depends_on: [], files_modified: ['src/a.ts'], files_forbidden: [],
      verification_commands: ['test -f src/a.ts'], expected_artifacts: [{ path: 'src/a.ts', provides: 'code', required: true }], truths: ['it works'],
      objective: 'Write src/a.ts.', tasks: [{ name: 'write', files: ['src/a.ts'], action: 'Create src/a.ts.', verification: ['test -f src/a.ts'], done: 'src/a.ts exists' }], success_criteria: ['src/a.ts exists'],
    }] } as any)
    await io.write('src/a.ts', '// written\n')
    await io.write('.triad/legion/answers/01-01-01.json', JSON.stringify({ answer: 'status: done\nsummary: wrote a\nchanges:\n- src/a.ts | added | a\nverify: ok', files: ['src/a.ts'], at: '2026-10-09T06:44:25Z' }))
    const files: Record<string, string> = Object.fromEntries([...io.files].map(([k, v]) => [`/work/rmm/${k}`, v]))
    // The verification job finishes as soon as it starts.
    world(on, files, log, argv => {
      if (argv[0] === 'rm') delete files[argv[2]!]
      if (argv[0] === 'bash' && /setsid nohup/.test(argv[2] ?? '')) {
        const dir = argv[4]!.replace(/\/run\.sh$/, '')
        files[`${dir}/out/1.exit`] = '0\n'
        files[`${dir}/out/1.log`] = 'ran\n'
        files[`${dir}/done`] = ''
      }
    })
    await start($)
    const r: any = await $.tool.call({ tool: 'mcp__triad__build_phase', tool_use_id: 'b', phase: 1, repo: 'rmm' } as any)
    expect(r.result).toMatch(/01-01 .*: Complete/)
    const commit = log.runs.find(x => x.argv[0] === 'git' && x.argv[1] === 'commit')
    expect(commit?.cwd).toBe('/work/rmm')
    expect(log.runs.filter(x => x.argv[0] === 'git').every(x => x.cwd === '/work/rmm')).toBe(true)
    expect(files['/work/rmm/.planning/STATE.md']).toBeDefined()
  })

  test('map: a search over both repos, and the integration report from PSA to RMM', { options: { repos: 'rmm=../rmm' } }, async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {
      '/work/psa/package.json': '{"name":"psa"}',
      '/work/psa/src/rmm.ts': 'export const devices = () => fetch(`${RMM}/api/devices`)\nexport const alerts = () => fetch(`${RMM}/api/alerts`)\n',
      '/work/rmm/package.json': '{"name":"rmm","dependencies":{"express":"4"}}',
      '/work/rmm/src/routes.ts': "app.get('/api/devices', list)\napp.get('/api/scripts', scripts)\n",
    }
    // git ls-files lists the files under the command's directory.
    world(on, files, log, (argv, cwd) => {
      if (argv[0] === 'bash' && /git ls-files -co/.test(argv[2] ?? '') && cwd) return Object.keys(files).filter(k => k.startsWith(cwd + '/')).map(k => k.slice(cwd.length + 1)).join('\n')
    })
    await start($)
    await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'm1', action: 'build' } as any)
    await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'm2', action: 'build', repo: 'rmm' } as any)
    expect(files['/work/rmm/.planning/codebase/index.jsonl']).toBeDefined()
    const q: any = await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'q', action: 'query', query: 'routes', repo: 'all' } as any)
    expect(q.result).toContain('## Map Search Results (psa, rmm)')
    expect(q.result).toContain('`/work/rmm/src/routes.ts`')
    const b: any = await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'b', action: 'bridge', server: 'rmm' } as any)
    expect(b.result).toContain('Integration report written to .planning/codebase/integration-rmm.md in psa (/work/psa).')
    expect(b.result).toContain('1 endpoint(s) matched, 1 missing on rmm, 0 with a method mismatch, 1 rmm endpoint(s) psa does not call')
    expect(files['/work/psa/.planning/codebase/integration-rmm.md']).toMatch(/\| GET \| `\/api\/alerts` \| `src\/rmm.ts:2` \|/)
    const bad: any = await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'b2', action: 'bridge', server: 'crm' } as any)
    expect(bad.result).toMatch(/no repo named "crm"/)
  })
})

describe('option autoMap', () => {
  // A PSA repo whose map was built, then the source changed.
  async function staleMap(files: Record<string, string>) {
    const io = Object.assign(memIo({ 'package.json': '{"name":"psa"}', 'src/a.ts': 'export const a = 1\n' }), { root: '/work/psa' })
    await mapBuild(io)
    io.files.set('src/b.ts', 'export const b = 2\n')
    for (const [k, v] of io.files) files[`/work/psa/${k}`] = v
    Object.assign(files, await project('PSA', '/work/psa'))
  }
  const lsFiles = (files: Record<string, string>) => (argv: string[], cwd?: string) => {
    if (argv[0] === 'bash' && /git ls-files -co/.test(argv[2] ?? '') && cwd) return Object.keys(files).filter(k => k.startsWith(cwd + '/')).map(k => k.slice(cwd.length + 1)).join('\n')
    if (argv[0] === 'git' && argv[1] === 'ls-files') return '.planning/CODEBASE.md\n' // the map is kept in git
  }

  test('a planning command rebuilds a stale map once, before its first planning tool, and commits it', async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {}
    await staleMap(files)
    world(on, files, log, lsFiles(files))
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text, context: e.context }))
    await start($)
    // Not a planning command: nothing is checked.
    const before: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's0' } as any)
    expect(before.result).not.toContain('Codebase map was')
    await $.prompt.submit({ text: '/triad:plan 1' } as any)
    const first: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's1' } as any)
    expect(first.result).toMatch(/^Codebase map was stale \([^)]*source changed since the map\): its data sections were rebuilt in code before this step \(option autoMap\), narrative sections kept; committed\./)
    expect(files['/work/psa/.planning/CODEBASE.md']).toContain('src/b.ts')
    expect(log.runs.some(r => r.argv[0] === 'git' && r.argv[1] === 'commit' && /docs\(triad\): refresh codebase map/.test(r.argv.join(' ')))).toBe(true)
    const second: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's2' } as any)
    expect(second.result).not.toContain('Codebase map was')
  })

  test('a dry run, the map command itself and autoMap off leave the map alone', { options: { autoMap: false } }, async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {}
    await staleMap(files)
    const old = files['/work/psa/.planning/CODEBASE.md']
    world(on, files, log, lsFiles(files))
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text, context: e.context }))
    await start($)
    await $.prompt.submit({ text: '/triad:plan 1' } as any)
    const r: any = await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's' } as any)
    expect(r.result).not.toContain('Codebase map was')
    expect(files['/work/psa/.planning/CODEBASE.md']).toBe(old)
  })

  test('autoMap on: a dry run and a map check do not rebuild', async ($, on) => {
    const log = newLog()
    const files: Record<string, string> = {}
    await staleMap(files)
    const old = files['/work/psa/.planning/CODEBASE.md']
    world(on, files, log, lsFiles(files))
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text, context: e.context }))
    await start($)
    await $.prompt.submit({ text: '/triad:plan 1 --dry-run' } as any)
    expect(((await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 'a' } as any)) as any).result).not.toContain('Codebase map was')
    await $.prompt.submit({ text: '/triad:plan 1' } as any)
    const check: any = await $.tool.call({ tool: 'mcp__triad__map', tool_use_id: 'c', action: 'check' } as any)
    expect(check.result).toMatch(/status: stale/)
    expect(files['/work/psa/.planning/CODEBASE.md']).toBe(old)
  })
})

describe('refreshIfStale', () => {
  test('no map: nothing; a fresh map: nothing; an untracked stale map: rebuilt, not committed', async () => {
    const io = memIo({ 'package.json': '{"name":"x"}', 'src/a.ts': 'export const a = 1\n' })
    expect(await refreshIfStale(io)).toBeUndefined()
    await mapBuild(io)
    expect(await refreshIfStale(io)).toBeUndefined()
    io.files.set('src/b.ts', 'export const b = 2\n')
    const note = await refreshIfStale(io)
    expect(note).toMatch(/^Codebase map was stale \(source changed since the map\): its data sections were rebuilt in code before this step \(option autoMap\), narrative sections kept\. Codebase map refreshed/)
    expect(io.commits).toEqual([])
    expect(await refreshIfStale(io)).toBeUndefined()
  })
})

describe('option pushOnShip', () => {
  test('helpers: push commands, the directory, asks and the stop check', () => {
    expect(pushCommand('git push -u origin feat')).toBe(true)
    expect(pushCommand('cd ../rmm && git -C . push --force-with-lease')).toBe(true)
    expect(pushCommand('gh pr create --fill')).toBe(true)
    expect(pushCommand('git commit -m "push the button"')).toBe(false)
    expect(pushCommand('git status && git log --oneline')).toBe(false)
    expect(commandDir('cd /work/rmm && git push')).toBe('/work/rmm')
    expect(commandDir('git -C ../rmm push')).toBe('../rmm')
    expect(askedToPush('push it and open a PR')).toBe(true)
    expect(askedToPush('continue with phase 2')).toBe(false)
    expect(onlyUnpushed("There are 3 unpushed commit(s) on branch 'feat'. Please push these changes to the remote repository.")).toBe(true)
    expect(onlyUnpushed('There are uncommitted changes in the repository. Please commit and push these changes to the remote branch.')).toBe(false)
    expect(wipRef('feat/x y')).toBe('refs/triad-wip/feat/x-y')
  })

  async function legionWorld(on: any, log: ReturnType<typeof newLog>) {
    const files = await project('PSA', '/work/psa')
    world(on, files, log, argv => {
      if (argv[0] === 'git' && argv[1] === 'branch') return 'feat\n'
      if (argv[0] === 'git' && argv[1] === 'rev-parse') return 'abc123\n'
    })
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text, context: e.context }))
    on('tool.call', () => ({ result: 'ok' }) as any)
  }
  const push = ($: any, command: string, agentId?: string) => $.tool.call({ tool: 'Bash', command, ...(agentId ? { agentId } : {}) } as any) as Promise<any>

  test('in a Legion project a push waits for /triad:ship, unless the person asks for one; agents never push', async ($, on) => {
    const log = newLog()
    await legionWorld(on, log)
    await start($)
    await $.prompt.submit({ text: '/triad:build 2' } as any)
    expect((await push($, 'git push -u origin feat')).deny).toMatch(/commits stay local until \/triad:ship/)
    expect((await push($, 'gh pr create --fill')).deny).toMatch(/pushOnShip/)
    const pr: any = await $.tool.call({ tool: 'mcp__github__create_pull_request', owner: 'o', repo: 'r' } as any)
    expect(pr.deny).toMatch(/pushOnShip/)
    expect((await push($, 'git commit -m "wip"')).deny).toBeUndefined()
    await $.prompt.submit({ text: '/triad:ship 2' } as any)
    expect((await push($, 'git push -u origin feat')).deny).toBeUndefined()
    await $.prompt.submit({ text: 'looks good, push it' } as any)
    expect((await push($, 'git push')).deny).toBeUndefined()
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    expect((await push($, 'git push', c.agentId)).deny).toMatch(/agents never push/)
  })

  test('outside a Legion project, or with pushOnShip off, pushes go through', { options: { pushOnShip: false } }, async ($, on) => {
    const log = newLog()
    await legionWorld(on, log)
    await start($)
    await $.prompt.submit({ text: '/triad:build 2' } as any)
    expect((await push($, 'git push')).deny).toBeUndefined()
  })

  test('a plain repo: no guard', async ($, on) => {
    const log = newLog()
    world(on, {}, log)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    expect((await push($, 'git push')).deny).toBeUndefined()
  })

  test('the stop check asking to push no longer blocks; the commits are backed up off the branch', async ($, on) => {
    const log = newLog()
    await legionWorld(on, log)
    let block = "There are 2 unpushed commit(s) on branch 'feat'. Please push these changes to the remote repository."
    on('classic.Stop', () => ({ block }))
    const shown = log.shown
    await start($)
    await $.prompt.submit({ text: '/triad:build 2' } as any)
    const r: any = await $.classic.Stop({ stop_hook_active: false } as any)
    expect(r.block).toBeUndefined()
    expect(log.runs.some(x => x.argv.join(' ') === 'git push -q --no-verify origin +HEAD:refs/triad-wip/feat')).toBe(true)
    await new Promise(res => setTimeout(res, 20))
    expect(shown.some(l => /commits stay local until \/triad:ship .*backed up at refs\/triad-wip\/feat \(off the branch: no CI run\)/.test(l))).toBe(true)
    // Uncommitted work still blocks; so does a push the person asked for.
    block = 'There are uncommitted changes in the repository. Please commit and push these changes to the remote branch.'
    expect(((await $.classic.Stop({ stop_hook_active: false } as any)) as any).block).toMatch(/uncommitted/)
    block = "There are 2 unpushed commit(s) on branch 'feat'. Please push these changes to the remote repository."
    await $.prompt.submit({ text: '/triad:ship 2' } as any)
    expect(((await $.classic.Stop({ stop_hook_active: false } as any)) as any).block).toMatch(/unpushed/)
  })
})
