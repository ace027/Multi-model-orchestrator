// Test helpers shared by the Legion suites.
import type { Io, RunResult } from './hooks/legion/io.ts'
import type { Agents } from './hooks/legion/build.ts'

// An in-memory project with just enough git: dirty files since the last commit,
// and the commit messages.
export function memIo(seed: Record<string, string> = {}) {
  const files = new Map(Object.entries(seed))
  const dirty = new Set<string>()
  const staged = new Set<string>()
  const tracked = new Map<string, string>() // path -> text in HEAD
  const committed: string[][] = []
  const commits: string[] = []
  const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '' })
  const io: Io & { files: typeof files; dirty: typeof dirty; commits: string[]; committed: string[][] } = {
    root: '/repo', files, dirty, commits, committed,
    read: async r => files.get(r),
    write: async (r, t) => { files.set(r, t); dirty.add(r) },
    list: async r => {
      const pre = r.replace(/\/$/, '') + '/'
      const out = new Map<string, boolean>()
      for (const k of files.keys()) if (k.startsWith(pre)) { const rest = k.slice(pre.length); const i = rest.indexOf('/'); out.set(i < 0 ? rest : rest.slice(0, i), i >= 0) }
      return [...out].map(([name, dir]) => ({ name, dir }))
    },
    run: async argv => {
      if (argv[0] === 'rm') { const f = argv[2]!; files.delete(f); if (tracked.has(f)) dirty.add(f); else dirty.delete(f); return ok() }
      if (argv[0] === 'bash' && /git ls-files/.test(argv[2]!)) return ok([...files.keys()].join('\n'))
      if (argv[0] === 'bash') { const m = argv[2]!.match(/^test -f (\S+)$/); return m ? { exitCode: files.has(m[1]!) ? 0 : 1, stdout: '', stderr: '' } : ok() }
      const mv = argv[0] === 'mv' ? argv.slice(1) : argv[0] === 'git' && argv[1] === 'mv' ? argv.slice(2) : undefined
      if (mv) {
        const [from, to] = mv as [string, string]
        let moved = 0
        for (const k of [...files.keys()]) if (k.startsWith(from + '/')) { files.set(to + k.slice(from.length), files.get(k)!); files.delete(k); dirty.add(to + k.slice(from.length)); moved++ }
        return moved ? ok() : { exitCode: 1, stdout: '', stderr: 'no such directory' }
      }
      if (argv[0] !== 'git') return ok()
      if (argv[1] === 'branch') return ok('main\n')
      if (argv[1] === 'status') return ok([...dirty].map(f => `?? ${f}`).join('\n'))
      // Only what was added is committed; the rest stays dirty, as in git.
      if (argv[1] === 'add') {
        const paths = argv.slice(argv.indexOf('--') + 1).map(p => p.replace(/\/$/, ''))
        // As in git, one path that names nothing fails the whole add.
        const known = [...files.keys(), ...tracked.keys()]
        const none = paths.find(p => !known.some(f => f === p || f.startsWith(p + '/')))
        if (none) return { exitCode: 128, stdout: '', stderr: `fatal: pathspec '${none}' did not match any files` }
        for (const f of dirty) if (paths.some(p => f === p || f.startsWith(p + '/'))) staged.add(f)
      }
      const named = argv.slice(argv.indexOf('--') + 1)
      if (argv[1] === 'ls-tree') return ok(named.filter(f => tracked.has(f)).join('\0'))
      if (argv[1] === 'checkout') {
        const none = named.find(f => !tracked.has(f))
        if (none) return { exitCode: 1, stdout: '', stderr: `error: pathspec '${none}' did not match any file(s) known to git` }
        for (const f of named) { files.set(f, tracked.get(f)!); dirty.delete(f) }
      }
      if (argv[1] === 'clean') for (const f of named) if (!tracked.has(f)) { files.delete(f); dirty.delete(f) }
      if (argv[1] === 'diff') return { exitCode: staged.size ? 1 : 0, stdout: '', stderr: '' }
      if (argv[1] === 'commit') { commits.push(argv[argv.indexOf('-m') + 1]!); committed.push([...staged].sort()); for (const f of staged) { dirty.delete(f); if (files.has(f)) tracked.set(f, files.get(f)!); else tracked.delete(f) } staged.clear() }
      return ok()
    },
    now: () => new Date('2026-10-08T12:00:00Z'),
  }
  return io
}

export const REPLY = 'status: done\nsummary: did it\nchanges:\n- src/x | added | x\nverify: ok'

export function fakeAgents(io: ReturnType<typeof memIo>, review: (cycle: number) => string = () => '**Verdict**: PASS') {
  let n = 0
  const cycles: Record<string, number> = {}
  const spawned: string[] = []
  const agents: Agents & { spawned: string[] } = {
    maxParallel: 4, spawned,
    async run({ persona, scope, label }) {
      const id = `a${++n}`
      spawned.push(`${label} @${persona.tier}`)
      if (label.startsWith('review')) { cycles[persona.id] = (cycles[persona.id] ?? 0) + 1; return { agentId: id, answer: review(cycles[persona.id]!) } }
      for (const f of scope.files_modified) await io.write(f, `// ${label}\n`)
      return { agentId: id, answer: REPLY }
    },
    followUp: async () => REPLY,
    writesOf: () => ({ files: [], warnings: [] }),
    usageOf: () => '1 request',
  }
  return agents
}

