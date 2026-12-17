// Several repositories in one session (option `repos`). Each repo keeps its own
// .planning/ project, spend file and write rules; the session's starting
// directory is always the first repo and the default.

export type Repo = { name: string; root: string }

const clean = (p: string) => {
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

export const baseName = (p: string) => clean(p).split('/').pop() || 'root'
export const absPath = (p: string, cwd: string) => clean(p.startsWith('/') ? p : `${cwd}/${p}`)

// A repo name: letters, digits, dot, dash and underscore, lower case.
const nameOf = (s: string) => s.trim().toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo'

// "psa=., rmm=../RMM" or "../RMM" (named after its folder); commas or newlines
// between entries; paths are relative to the session's directory. `auto` adds
// every sibling folder that has a .planning/ project (passed in as `siblings`).
export function parseRepos(spec: string, cwd: string, siblings: string[] = []): { repos: Repo[]; errors: string[] } {
  const errors: string[] = []
  const home = clean(cwd)
  const entries: { name?: string; path: string }[] = []
  for (const raw of String(spec ?? '').split(/[,\n]/).map(s => s.trim()).filter(Boolean)) {
    if (raw.toLowerCase() === 'auto') { entries.push(...siblings.map(path => ({ path }))); continue }
    const m = raw.match(/^([^=]+)=(.+)$/)
    entries.push(m ? { name: m[1]!.trim(), path: m[2]!.trim() } : { path: raw })
  }
  const repos: Repo[] = []
  const add = (name: string, root: string) => {
    if (repos.some(r => r.root === root)) {
      const r = repos.find(x => x.root === root)!
      if (root === home && name !== r.name && r.name === nameOf(baseName(home))) r.name = name // the start repo named in the list
      return
    }
    if (repos.some(r => r.name === name)) { errors.push(`two repos are named "${name}"; ${root} is left out`); return }
    repos.push({ name, root })
  }
  add(nameOf(baseName(home)), home)
  for (const e of entries) {
    const root = absPath(e.path, home)
    add(nameOf(e.name ?? baseName(root)), root)
  }
  return { repos, errors }
}

// The repo a file belongs to: the deepest root containing it.
export function repoOf(repos: readonly Repo[], path: string, cwd: string): Repo | undefined {
  const p = absPath(path, cwd)
  let best: Repo | undefined
  for (const r of repos) if ((p === r.root || p.startsWith(r.root + '/')) && (!best || r.root.length > best.root.length)) best = r
  return best
}

// A path relative to a repo root (unchanged when it lies outside the root).
export const relIn = (root: string, path: string) => (path.startsWith(root + '/') ? path.slice(root.length + 1) : path)

// The repo a Legion tool call names, or the default. `--repo NAME` in a flags
// string counts too (a /triad:* command's arguments passed on as they were given).
export function pickRepo(repos: readonly Repo[], input: Record<string, unknown>): { repo: Repo; input: Record<string, unknown> } | { error: string } {
  let name = typeof input.repo === 'string' ? input.repo.trim() : ''
  let rest = { ...input }
  delete rest.repo
  if (typeof rest.flags === 'string') {
    const m = rest.flags.match(/(?:^|\s)--repo[=\s]+(\S+)/)
    if (m) {
      name ||= m[1]!
      rest = { ...rest, flags: rest.flags.replace(m[0], ' ').replace(/\s+/g, ' ').trim() }
    }
  }
  if (!name) return { repo: repos[0]!, input: rest }
  const want = name.toLowerCase()
  const repo = repos.find(r => r.name === want) ?? repos.find(r => r.root === name.replace(/\/+$/, ''))
  if (!repo) return { error: `no repo named "${name}". Repos in this session: ${repos.map(r => `${r.name} (${r.root})`).join(', ')}` }
  return { repo, input: rest }
}

// `--repo NAME` (or `--repo=NAME`) taken out of /triad command arguments.
export function repoArg(args: string): { name?: string; rest: string } {
  const m = args.match(/(?:^|\s)--repo[=\s]+(\S+)/)
  return m ? { name: m[1], rest: args.replace(m[0], ' ').replace(/\s+/g, ' ').trim() } : { rest: args }
}

// The schema property every Legion tool gets when the session has several repos.
export const repoProperty = (repos: readonly Repo[]) => ({
  type: 'string',
  enum: repos.map(r => r.name),
  description: `Which repo's .planning/ project this call works on (default ${repos[0]!.name}, the session's start directory).`,
})

// Orchestrator guidance for a multi-repo session (main loop only).
export function reposGuide(repos: readonly Repo[]): string {
  return `## Repos
This session works on ${repos.length} repos, each with its own .planning/ project, spend file and write rules:
${repos.map((r, i) => `- ${r.name}: ${r.root}${i === 0 ? ' (start directory, the default)' : ''}`).join('\n')}
- Every mcp__triad__ tool takes \`repo\`; pass it for any repo but the default. A /triad:* command's \`--repo NAME\` argument means that repo: pass it as \`repo\`, never in \`flags\`.
- A .planning/ path in a command's rules is under that repo's root (${repos[1]!.root}/.planning/ for ${repos[1]!.name}). Read and edit that repo's files by their full paths.
- Work that spans repos (an API in one, its client in another): agree the contract first (an API spec or shared types, in the repo that serves it), then plan each side in its own repo's project and build the serving side first. A coder you spawn yourself works in the start directory: give it full paths, and run each repo's tests and git commands in that repo.
- Map tools across repos: map action query with repo "all" searches every repo's map; \`/triad:map --bridge SERVER\` (map action bridge) matches the calling repo's HTTP calls against the server repo's routes and writes the gaps to .planning/codebase/integration-SERVER.md, which planning reads.
- /triad repos lists the repos with each project's position.`
}
