import { describe, expect, mock, test } from 'claude-code/testing'
import { codexArgs } from './hooks/codex.ts'

// codex login status answers `status` (an exit code); every process call is recorded.
function world(on: any, status: number, runs: string[][], registered: string[] = []) {
  mock.store(on)
  on('session.start', () => ({ cwd: '/repo' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('tool.register', (_$: any, e: any) => { registered.push(e.name); return { value: { tool: 'mcp__triad__' + e.name } } })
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
    expect(await guide($)).toMatch(/## Codex \(the user's ChatGPT subscription\)[\s\S]*mcp__triad__codex_agent/)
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

  test('the codex_agent tool is registered only when codex is logged in', async ($, on) => {
    const reg: string[] = []
    world(on, 1, [], reg)
    await start($)
    expect(reg).not.toContain('codex_agent')
    expect(((await $.tool.call({ tool: 'mcp__triad__codex_agent', action: 'list' } as any)) as any).result).toMatch(/not logged in/)
  })

  test('the orchestrator starts a Codex agent and talks to it; the turn runs as a background job', async ($, on) => {
    const reg: string[] = []
    const files: Record<string, string> = {}
    mock.store(on)
    on('session.start', () => ({ cwd: '/repo' }))
    on('session.id', () => ({ value: 'sess-1' }))
    on('tool.register', (_$: any, e: any) => { reg.push(e.name); return { value: { tool: 'mcp__triad__' + e.name } } })
    on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
    on('fs.write', (_$: any, e: any) => { files[e.path] = String(e.content ?? e.text ?? e.data ?? ''); return { value: undefined } })
    on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
    const cmds: string[] = []
    on('process.run', (_$: any, e: any) => {
      const a: string[] = e.argv
      if (a[0] === 'codex') return { value: { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' } }
      const cmd = a[2] ?? ''
      cmds.push(cmd)
      // The background job: codex.cjs answers into <job>.out and <job>.code.
      const job = cmd.match(/> (\.triad\/codex\/job-[^ ]+)\.out/)?.[1]
      if (job) {
        const msg = files[`/repo/${cmd.match(/--message-file' '([^']+)'/)?.[1]}`]
        files[`/repo/${job}.out`] = cmd.includes("'start'") ? `codex agent rev (review, session th-1) answered\n\nBrief was: ${msg}` : `codex agent rev (turn 2) answered\n\nGot: ${msg}`
        files[`/repo/${job}.code`] = '0\n'
      }
      if (cmd.includes("'list'")) return { value: { exitCode: 0, stdout: 'rev: review, 2 turn(s), session th-1', stderr: '' } }
      return { value: { exitCode: 0, stdout: '', stderr: '' } }
    })
    on('agent.spawn', (_$: any, e: any) => ({ model: e.model, agentId: 'agent1' }))
    await start($)
    expect(reg).toContain('codex_agent')
    const call = (input: any) => $.tool.call({ tool: 'mcp__triad__codex_agent', ...input } as any) as any
    const s1 = await call({ action: 'start', name: 'rev', role: 'review', message: 'Review the branch against main; focus on the retry loop.' })
    expect(s1.isError).toBeUndefined()
    expect(s1.result).toMatch(/session th-1[\s\S]*focus on the retry loop/)
    expect(cmds.some(c => c.includes("'start' 'rev' '--role' 'review' '--message-file'") && c.endsWith('&'))).toBe(true)
    const s2 = await call({ action: 'send', name: 'rev', message: "What about the timeout path? It's new." })
    expect(s2.result).toMatch(/turn 2[\s\S]*timeout path\? It's new/)
    expect((await call({ action: 'list' })).result).toMatch(/rev: review, 2 turn/)
    expect((await call({ action: 'send', name: 'rev' })).result).toMatch(/send needs a message/)
    // Coders cannot reach Codex agents.
    expect((await call({ action: 'list', agentId: 'agent1' })).result).toMatch(/only the orchestrator/)
  })

  test('codexArgs', () => {
    expect(codexArgs({ action: 'start', name: 'cache-design', role: 'design', model: 'm' }, 'f.msg')).toEqual(['start', 'cache-design', '--role', 'design', '--model', 'm', '--message-file', 'f.msg'])
    expect(codexArgs({ action: 'send', name: 'rev' }, 'f.msg')).toEqual(['send', 'rev', '--message-file', 'f.msg'])
    expect(codexArgs({ action: 'end', name: 'rev' })).toEqual(['end', 'rev'])
    expect(codexArgs({ action: 'start', name: 'bad name' }, 'f')).toEqual({ error: expect.stringMatching(/name/) })
    expect(codexArgs({ action: 'delete', name: 'x' })).toEqual({ error: expect.stringMatching(/start, send, list or end/) })
  })
})
