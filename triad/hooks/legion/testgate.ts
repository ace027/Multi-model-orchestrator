// The tester's part of the ship gate: a phase ships only when the tester passed
// on the code being shipped. No tester settings: no gate.
import type { Io } from './io.ts'
import { pad2 } from './planning.ts'
import { configOf, verdictIn } from './tester.ts'

export type TestGate = { state: 'none' } | { state: 'pass' } | { state: 'fail'; why: string }
export async function testGate(io: Io, n: number, rel: string | undefined): Promise<TestGate> {
  const cs = configOf(await io.read('settings.json'))
  if (cs.state === 'unset' || cs.state === 'off') return { state: 'none' }
  if (cs.state === 'bad') return { state: 'fail', why: `tester settings: ${cs.errors.join('; ')}` }
  const v = verdictIn(rel ? await io.read(`${rel}/${pad2(n)}-TEST.md`) : undefined)
  if (!v.verdict) return { state: 'fail', why: `the tester has not run on phase ${n}. Run /triad:test ${n}.` }
  if (v.verdict !== 'PASS') return { state: 'fail', why: `the tester's verdict is ${v.verdict}; see ${pad2(n)}-TEST.md.` }
  const d = await io.run(['git', 'diff', '--name-only', `${v.commit}..HEAD`, '--', '.', ':(exclude).planning', ':(exclude).triad'])
  if (d.exitCode !== 0 && !d.stdout) return { state: 'fail', why: `the tested commit ${v.commit} is not in this history. Run /triad:test ${n}.` }
  const since = d.stdout.split('\n').filter(Boolean)
  return since.length ? { state: 'fail', why: `${since.length} file(s) changed since the tester passed (${since.slice(0, 5).join(', ')}). Run /triad:test ${n}.` } : { state: 'pass' }
}
