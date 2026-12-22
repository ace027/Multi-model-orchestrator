// One reminder per prompt: code changed in an app that has tester settings, and
// no test ran, so the work is not reported done before someone used the app.
import type { Io } from './io.ts'
import { configOf, isTestFile } from './tester.ts'

export type Mark = { head: string; tree: string }

const MARK = 'git rev-parse HEAD 2>/dev/null || echo none; { git status --porcelain -uall; git diff HEAD; } 2>/dev/null | git hash-object --stdin'

// The code as it is now; undefined for a repo with no working tester settings.
export async function codeMark(io: Io): Promise<Mark | undefined> {
  if (configOf(await io.read('settings.json')).state !== 'ok') return undefined
  const [head, tree] = (await io.run(['bash', '-c', MARK])).stdout.trim().split('\n')
  return head && tree ? { head, tree } : undefined
}

const matters = (f: string) => !/^\.(triad|planning|github|claude)\//.test(f) && !/\.(md|txt|rst)$|(^|\/)(LICENSE|\.gitignore|settings\.json)$/i.test(f) && !isTestFile(f)

// The app's files that changed since the mark (at most the ones git can name).
export async function changedCode(io: Io, before: Mark): Promise<string[]> {
  const now = await codeMark(io)
  if (!now || (now.head === before.head && now.tree === before.tree)) return []
  const r = await io.run(['bash', '-c', 'git diff --name-only "$1"; git ls-files --others --exclude-standard', 'changed', before.head === 'none' ? 'HEAD' : before.head])
  return [...new Set(r.stdout.split('\n').filter(Boolean))].filter(matters)
}

export const TEST_NUDGE = (files: string[], repo?: string) =>
  `triad: ${files.length} app file(s) changed (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', ...' : ''})${repo ? ` in ${repo}` : ''} and the tester has not used the app. If the change can affect what a user sees or does, load mcp__triad__test_run with ToolSearch and call it with action run${repo ? `, repo ${repo}` : ''}, \`task\` (what the user asked for, in their words, not a summary of the code) and \`criteria\`, then report its verdict, what it tested and what still needs the user's eyes. If the change cannot affect that, or the user said not to test, finish and say it was not tested.`
