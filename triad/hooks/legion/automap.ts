// Option autoMap: before planning reads a codebase map, a stale one has its
// data sections rebuilt in code (no model call). Narrative sections are kept.
import { ARTIFACTS, freshness, mapBuild } from './map.ts'
import { commit, dirtyFiles } from './build.ts'
import { loadProject, type Io } from './io.ts'

// The note for the step that follows, or undefined when there is no map or it is fresh.
export async function refreshIfStale(io: Io): Promise<string | undefined> {
  if ((await io.read('.planning/CODEBASE.md')) === undefined) return undefined
  const f = await freshness(io)
  if (f.status === 'fresh' || f.status === 'absent') return undefined
  // A map kept in git (tracked and clean) is committed again after the refresh;
  // an untracked or locally edited one is left for the user.
  const tracked = (await io.run(['git', 'ls-files', '--', '.planning/CODEBASE.md']).catch(() => undefined))?.stdout.trim()
  const dirty = tracked ? await dirtyFiles(io).catch(() => new Set<string>()) : new Set<string>()
  const keep = !!tracked && !ARTIFACTS.some(a => dirty.has(a))
  const out = await mapBuild(io)
  if (!/^Codebase map (generated|refreshed)/.test(out)) return `Codebase map was ${f.status}${f.reason ? ` (${f.reason})` : ''}; the automatic refresh did not run: ${out.split('\n')[0]}`
  let committed = ''
  if (keep) {
    const prefix = (await loadProject(io).catch(() => undefined))?.settings.execution.commit_prefix ?? 'triad'
    const err = await commit(io, [...ARTIFACTS], `docs(${prefix}): refresh codebase map\n\nIt was ${f.status}${f.reason ? `: ${f.reason}` : ''}.`)
    committed = err ? `; not committed: ${err}` : '; committed'
  }
  return `Codebase map was ${f.status}${f.reason ? ` (${f.reason})` : ''}: its data sections were rebuilt in code before this step (option autoMap), narrative sections kept${committed}. ${out.split('\n')[0]} If the architecture changed, refresh the narrative with /triad:map --refresh.`
}
