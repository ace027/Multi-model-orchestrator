import { describe, expect, mock, test } from 'claude-code/testing'

// codex login status answers `status` (an exit code); every process call is recorded.
function world(on: any, status: number, runs: string[][]) {
  mock.store(on)
  on('session.start', () => ({ cwd: '/repo' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('tool.register', (_$: any, e: any) => ({ value: { tool: 'mcp__triad__' + e.name } }))
  on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', (_$: any, e: any) => { runs.push(e.argv); return { value: { exitCode: e.argv[0] === 'codex' ? status : 1, stdout: '', stderr: '' } } })
  on('agent.spawn', (_$: any, e: any) => ({ model: e.model, agentId: 'agent1' }))
  on('prompt.section', (_$: any, e: any) => ({ text: e.text }))
}
const start = ($: any) => $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
const guide = async ($: any) => (await $.prompt.section({ name: 'communication', text: 'base' })).text as string

describe('codex', () => {
  test('a logged-in codex CLI adds the Codex guidance to the orchestrator', async ($, on) => {
    const runs: string[][] = []
    world(on, 0, runs)
    await start($)
    expect(runs).toContainEqual(['codex', 'login', 'status'])
    expect(await guide($)).toMatch(/## Codex \(the user's ChatGPT subscription\)[\s\S]*triad:codex/)
  })

  test('codex missing or logged out: no guidance', async ($, on) => {
    world(on, 1, [])
    await start($)
    expect(await guide($)).not.toMatch(/Codex/)
  })

  test('option codex off: codex is not even checked', { options: { codex: false } }, async ($, on) => {
    const runs: string[][] = []
    world(on, 0, runs)
    await start($)
    expect(runs.some(a => a[0] === 'codex')).toBe(false)
    expect(await guide($)).not.toMatch(/Codex/)
  })

  test('only the orchestrator runs the codex skill', async ($, on) => {
    world(on, 0, [])
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'x', description: 'c' })
    expect(((await $.tool.call({ tool: 'Skill', skill: 'triad:codex', agentId: c.agentId } as any)) as any).deny).toMatch(/only the triad:ui-debug skill/)
    expect(((await $.tool.call({ tool: 'Skill', skill: 'triad:codex' } as any)) as any).deny).toBeUndefined()
  })
})
