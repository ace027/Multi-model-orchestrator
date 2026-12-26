import { describe, expect, mock, test } from 'claude-code/testing'
import { mayWrite, pathsInBrief, schemaProblems } from './hooks/policy.ts'
import { costOf, emptyLedger, recordStep } from './hooks/ledger.ts'
import { chunks, errorLines, eligible } from './hooks/compress.ts'
import { memIo } from './testkit.ts'
import { planWrite, projectInit } from './hooks/legion/handlers.ts'
import { newMeter, parseProgress, partialReply, project, resultOverflows, transcriptTail } from './hooks/ceiling.ts'

const GOOD = 'status: done\nsummary: added the parser\nchanges:\n- src/a.ts | added | parser\nverify: npm test => 4 passed'
const usage = (input: number, output: number, read = 0, write = 0, model = 'claude-haiku-5-5') => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write, model,
})

// The engine beneath the plugin: just enough of it for session.start and the ledger.
function world(on: any, log: { writes: Record<string, string>; spawns: any[]; tools?: any[]; ids?: string }) {
  mock.store(on)
  on('session.start', () => ({ cwd: '/repo' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('tool.register', (_$: any, e: any) => { log.tools?.push(e); return { value: { tool: 'mcp__triad__' + e.name } } })
  on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
  on('fs.write', (_$: any, e: any) => { log.writes[e.path] = e.text; return { value: undefined } })
  let n = 0
  on('agent.spawn', (_$: any, e: any) => { log.spawns.push(e); return { model: e.model, agentId: `${log.ids ?? 'agent'}${++n}` } })
}

// What a runner job (hooks/legion/runner.ts) does, on the in-memory project:
// each cmd/N.sh "runs" (`test -f X` checks the file) and its exit code is recorded.
function runJob(io: ReturnType<typeof memIo>, runSh: string) {
  const dir = runSh.replace(/^\/repo\//, '').replace(/\/run\.sh$/, '')
  for (let i = 1; io.files.has(`${dir}/cmd/${i}.sh`); i++) {
    const m = io.files.get(`${dir}/cmd/${i}.sh`)!.trim().match(/^test -f (\S+)$/)
    io.files.set(`${dir}/out/${i}.exit`, `${m && !io.files.has(m[1]!) ? 1 : 0}\n`)
    io.files.set(`${dir}/out/${i}.log`, `ran ${i}\n`)
  }
  io.files.set(`${dir}/done`, '')
}
const isStart = (argv: string[]) => argv[0] === 'bash' && /setsid nohup/.test(argv[2] ?? '')

async function start($: any) {
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
}

describe('policy', () => {
  test('accepts a reply that follows the return schema', () => {
    expect(schemaProblems(GOOD)).toEqual([])
    expect(schemaProblems('```\n' + GOOD + '\n```')).toEqual([])
  })
  test('names what a reply is missing', () => {
    expect(schemaProblems('I did it, all good.').length).toBe(4)
    expect(schemaProblems('status: blocked\nsummary: x\nchanges: none\nverify: none')).toEqual(['status is blocked but there is no "blocked_reason:"'])
  })
  test('finds the paths a brief names', () => {
    expect(pathsInBrief('Create `src/routes/users.ts` and tests/users.test.ts, see README.md. v1.2.3')).toEqual(['src/routes/users.ts', 'tests/users.test.ts', 'README.md'])
  })
  test('scopes writes to the named paths', () => {
    expect(mayWrite('/repo/src/a.ts', ['src/a.ts'], '/repo')).toBe(true)
    expect(mayWrite('/repo/src/b.ts', ['src/a.ts'], '/repo')).toBe(false)
    expect(mayWrite('/repo/src/x/b.ts', ['src/x/'], '/repo')).toBe(true)
    expect(mayWrite('/repo/src/../secret.ts', ['src/a.ts'], '/repo')).toBe(false)
  })
})

describe('ledger', () => {
  test('prices Haiku above the line at the higher rate, counting cache tokens', () => {
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-12
    expect(near(costOf('haiku', usage(10_000, 0, 85_000, 0)), (10_000 * 0.1 + 85_000 * 0.01) / 1e6)).toBe(true)
    expect(near(costOf('haiku', usage(10_000, 0, 85_000, 6_000)), (10_000 * 0.5 + 85_000 * 0.05 + 6_000 * 0.625) / 1e6)).toBe(true)
  })
  test('prices cache writes by the lifetime the request reports', () => {
    const l = emptyLedger()
    recordStep(l, undefined, 'claude-opus-5-5', { ...usage(10, 2349, 147_681, 39_871, 'claude-opus-5-5'), ephemeral_1h_input_tokens: 39_871 })
    // The CLI reported $0.3955242 for exactly this usage.
    expect(Math.abs(l.tiers.opus.cost - 0.3955242) < 1e-9).toBe(true)
    // Five-minute writes, main loop included: $0.030318 (opus) and $0.0164565 (sonnet) from the CLI.
    expect(Math.abs(costOf('opus', usage(2, 4, 12_025, 5_565)) - 0.030318) < 1e-9).toBe(true)
    expect(Math.abs(costOf('sonnet', usage(2, 4, 12_025, 6_084)) - 0.0164565) < 1e-9).toBe(true)
  })
  test('accumulates per tier and per agent', () => {
    const l = emptyLedger()
    recordStep(l, undefined, 'claude-opus-5-5', usage(100, 10, 0, 0, 'claude-opus-5-5'))
    recordStep(l, 'h1', 'claude-haiku-5-5', usage(1_000, 50, 99_500))
    expect(l.tiers.opus.requests).toBe(1)
    expect(l.agents.h1.models).toEqual(['claude-haiku-5-5'])
    expect(l.haiku.overLine).toBe(1)
    expect(l.haiku.maxPrompt).toBe(100_500)
  })
})

describe('hooks', () => {
  test('offers only the Triad agent types', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('agent.offer', () => ({ isOffered: true }))
    await start($)
    expect((await $.agent.offer({ agent: 'general-purpose', description: '', source: 'built-in', provider: 'core' as any })).isOffered).toBe(false)
    expect((await $.agent.offer({ agent: 'triad:triad-coder', description: '', source: 'plugin', provider: 'core' as any })).isOffered).toBe(true)
  })

  test('forces each tier\'s model and refuses other agent types', async ($, on) => {
    const log = { writes: {}, spawns: [] as any[] }
    world(on, log)
    await start($)
    const r = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'do it', description: 'x', model: 'opus' })
    expect(r.agentId).toBe('agent1')
    expect(log.spawns[0].model).toBe('sonnet')
    expect(log.spawns[0].background).toBe(false)
    expect(((await $.agent.spawn({ subagentType: 'general-purpose', prompt: 'p', description: 'd' })) as any).deny).toMatch(/bypasses the tiers/)
  })

  test('allOpus runs coders and helpers on Opus', { options: { allOpus: true } }, async ($, on) => {
    const log = { writes: {}, spawns: [] as any[] }
    world(on, log)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'do it', description: 'c' })
    await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'list files in src/', description: 'h' })
    expect(log.spawns.map(s => s.model)).toEqual(['opus', 'opus'])
  })

  test('coderModel opus moves the coder only', { options: { coderModel: 'opus' } }, async ($, on) => {
    const log = { writes: {}, spawns: [] as any[] }
    world(on, log)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'do it', description: 'c' })
    await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'list files in src/', description: 'h' })
    expect(log.spawns.map(s => s.model)).toEqual(['opus', 'haiku'])
  })

  test('an unknown coderModel falls back to Sonnet', { options: { coderModel: 'gpt' } }, async ($, on) => {
    const log = { writes: {}, spawns: [] as any[] }
    world(on, log)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'do it', description: 'c' })
    expect(log.spawns[0].model).toBe('sonnet')
  })

  test('runs the Opus coder on Opus, counted against the coder cap', async ($, on) => {
    const log = { writes: {}, spawns: [] as any[] }
    world(on, log)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-opus-coder', prompt: 'build the AI', description: 'ai', model: 'sonnet' })
    expect(log.spawns[0].model).toBe('opus')
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'do it', description: 'y' })
    expect(log.spawns[1].model).toBe('sonnet')
  })

  test('refuses a coder over the concurrency cap until one finishes', { options: { maxCoders: 1 } }, async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('turn.complete', (_$: any, e: any) => ({ text: e.answer }))
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    expect(((await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'b', description: 'b' })) as any).deny).toMatch(/limit 1/)
    await $.turn.complete({ agentId: 'agent1', answer: GOOD, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as any)
    expect((await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'c', description: 'c' })).agentId).toBe('agent2')
  })

  test('limits a helper\'s writes to the files its brief names', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'Stub tests/a.test.ts', description: 'h' })
    const ok: any = await $.tool.call({ tool: 'Write', file_path: '/repo/tests/a.test.ts', content: 'x', agentId: h.agentId } as any)
    expect(ok.isError).toBeFalsy()
    const no: any = await $.tool.call({ tool: 'Write', file_path: '/repo/src/core.ts', content: 'x', agentId: h.agentId } as any)
    expect(String(no.deny ?? (no.isError && no.text))).toMatch(/may write only/)
  })

  test('/triad prints the tree and per-tier usage', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('turn.step', async function* (_$: any, e: any) {
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: usage(500, 40, 20_000, 0, e.model) }
    })
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })) { /* drain */ }
    for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, agentId: c.agentId })) { /* drain */ }
    const out = await $.command.run({ command: 'triad' } as any)
    expect(out.text).toMatch(/orchestrator \(claude-opus-5-5\)/)
    expect(out.text).toMatch(/coder agent1 \(claude-sonnet-5-5\)/)
    expect(out.text).toMatch(/sonnet\s+1 req/)
  })

  test('registers the Legion tools deferred, runs them in the main loop only, and adds /triad status', async ($, on) => {
    const tools: any[] = []
    world(on, { writes: {}, spawns: [], tools })
    on('fs.read', () => { throw new Error('ENOENT') })
    on('fs.list', () => { throw new Error('ENOENT') })
    await start($)
    const legion = tools.filter(t => ['planning_status', 'plan_write', 'build_phase', 'review_phase'].includes(t.name))
    expect(legion.length).toBe(4)
    expect(legion.every(t => t.isDeferred === true)).toBe(true)
    const denied: any = await $.tool.call({ tool: 'mcp__triad__build_phase', agentId: 'agent9', tool_use_id: 'x' } as any)
    expect(denied.deny).toMatch(/main loop only/)
    const out = await $.command.run({ command: 'triad', args: 'status' } as any)
    expect(out.text).toMatch(/No Legion project/)
  })

  test('sends a non-conforming coder reply back once, then lets it through', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: 'I finished everything!\nagentId: agent1' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    const first: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'a', subagent_type: 'triad:triad-coder' } as any)
    expect(String(first.deny ?? first.text)).toMatch(/SendMessage to agent1/)
    const second: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'a', subagent_type: 'triad:triad-coder' } as any)
    expect(second.deny).toBeUndefined()
  })

  test('lets a Legion executor agent reply in its own format', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: '### Finding 1\n**Verdict**: PASS\nagentId: agent1' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'triad legion: review x #1' })
    const r: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'triad legion: review x #1', subagent_type: 'triad:triad-coder' } as any)
    expect(r.deny).toBeUndefined()
  })

  test('the orchestrator spawns a Haiku helper directly, with no coder in between', async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    await start($)
    const h: any = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'Run the tests and summarize failures', description: 'h' })
    expect(h.deny).toBeUndefined()
    expect(log.spawns.length).toBe(1)
    expect(log.spawns[0].model).toBe('haiku')
    const out = await $.command.run({ command: 'triad', args: '' } as any)
    expect(out.text).toMatch(/orchestrator[\s\S]*helper/)
  })

  // The kit drops `agentId` from a plugin's own spawns, so the wait for the
  // helper's answer is covered by the live acceptance run instead (README).
  test('delegate_menial spawns the helper on Haiku with its writable files', async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    await start($)
    const coder = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    await $.tool.call({ tool: 'mcp__triad__delegate_menial', brief: 'Stub tests/a.test.ts', writable: ['tests/a.test.ts'], agentId: coder.agentId } as any)
    expect(log.spawns[1].model).toBe('haiku')
    expect(log.spawns[1].prompt).toMatch(/Writable files: tests\/a.test.ts/)
    expect(log.spawns[1].description).toBe('triad delegate from agent1')
  })

  test('delegate_menial refuses a helper below the depth limit', { options: { maxDepth: 1 } }, async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    await start($)
    const coder = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'a', description: 'a' })
    const r: any = await $.tool.call({ tool: 'mcp__triad__delegate_menial', brief: 'x', agentId: coder.agentId } as any)
    expect(JSON.stringify(r)).toMatch(/depth 2 is over the limit of 1/)
    expect(log.spawns.length).toBe(1)
  })

  test('delegate_menial refuses helpers and the orchestrator', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    await start($)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'x', description: 'h' })
    const a: any = await $.tool.call({ tool: 'mcp__triad__delegate_menial', brief: 'x', agentId: h.agentId } as any)
    expect(String(a.deny ?? a.text)).toMatch(/only coders/)
    const b: any = await $.tool.call({ tool: 'mcp__triad__delegate_menial', brief: 'x' } as any)
    expect(String(b.deny ?? b.text)).toMatch(/Agent tool/)
  })

  test('compresses long Bash output to its error lines plus a summary, saving the original', async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    const prompts: string[] = []
    on('model.complete', (_$: any, e: any) => { prompts.push(e.prompt); return { value: { isAnswered: true, text: 'SUMMARY: 300 passed, 1 failed (test_total)', usage: usage(5_000, 60) } } })
    const big = Array.from({ length: 3000 }, (_, i) => `test_${i} ... ok`).join('\n') + '\nFAIL: test_total (tests.test_cart.CartTest)\nAssertionError: 560 != 561'
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: big, stderr: '', interrupted: false }, text: big }) as any)
    await start($)
    const r: any = await $.tool.call({ tool: 'Bash', command: 'python3 -m unittest -v' } as any)
    expect(r.result.stdout).toMatch(/output compressed/)
    expect(r.result.stdout).toMatch(/AssertionError: 560 != 561/)
    expect(r.result.stdout).toMatch(/SUMMARY: 300 passed/)
    expect(r.result.stdout.length < 2_000).toBe(true)
    const saved = Object.keys(log.writes).find(k => k.startsWith('/repo/.triad/out/'))!
    expect(log.writes[saved]).toMatch(/test_2999 \.\.\. ok/)
    expect(prompts[0]).toMatch(/python3 -m unittest -v/)
  })

  test('leaves short output, source reads and edits alone', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const long = 'x = 1\n'.repeat(5_000)
    on('tool.call', (_$: any, e: any) => ({ result: e.tool === 'Read' ? { type: 'text', file: { filePath: e.file_path, content: long, numLines: 5000, startLine: 1, totalLines: 5000 } } : { stdout: 'ok', stderr: '', interrupted: false }, text: e.tool === 'Read' ? long : 'ok' }) as any)
    await start($)
    const read: any = await $.tool.call({ tool: 'Read', file_path: '/repo/shop/cart.py' } as any)
    expect(read.result.file.content).toBe(long)
    const bash: any = await $.tool.call({ tool: 'Bash', command: 'echo ok' } as any)
    expect(bash.result.stdout).toBe('ok')
  })

  test('defers engine tools the tiers do not use every turn', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('tool.describe', (_$: any, e: any) => ({ description: e.description }))
    await start($)
    const engine = { plugin: 'engine', tier: 'core' } as any
    expect((await $.tool.describe({ tool: 'Workflow', description: 'w', provider: engine })).isDeferred).toBe(true)
    expect((await $.tool.describe({ tool: 'Read', description: 'r', provider: engine })).isDeferred).toBeFalsy()
    expect((await $.tool.describe({ tool: 'mcp__github__x', description: 'g', provider: { plugin: 'github', tier: 'user' } as any })).isDeferred).toBeFalsy()
  })

  test('puts the orchestrator guidance in the main system prompt', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('prompt.section', (_$: any, e: any) => ({ text: e.text }))
    await start($)
    expect((await $.prompt.section({ name: 'communication', text: 'base' })).text).toMatch(/^base\n\n# Triad orchestration/)
    expect((await $.prompt.section({ name: 'env_info_model', text: 'model' })).text).toBe('model')
  })

  test('keeps the Legion rules out of the system prompt and sends them with /triad:* prompts only', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    on('prompt.section', (_$: any, e: any) => ({ text: e.text }))
    const seen: any[] = []
    on('prompt.submit', (_$: any, e: any) => { seen.push(e); return { text: e.text, context: e.context } })
    await start($)
    expect((await $.prompt.section({ name: 'communication', text: 'base' })).text).not.toMatch(/Legion coordination/)
    await $.prompt.submit({ text: 'fix the parser' } as any)
    await $.prompt.submit({ text: '/triad:plan 2' } as any)
    expect(seen[0].context ?? []).toEqual([])
    expect(seen[1].context).toHaveLength(1)
    expect(seen[1].context[0]).toMatch(/^## Legion coordination/)
  })
})

// A helper's conversation in both forms, grown by `chars` of tool output, plus the
// one-shot and send nouns the ceiling uses.
function helperWorld(on: any, state: { chars: number; sent: string[]; steps: number }) {
  on('session.messages', (_$: any, e: any) => ({
    value: e.as === 'api'
      ? [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(state.chars) }] }]
      : [{ role: 'assistant', text: 'Read a.py, b.py; next c.py', toolUses: [] }],
  }))
  on('session.send', (_$: any, e: any) => { state.sent.push(e.text); return { isDelivered: true } })
  on('model.complete', () => ({ value: { isAnswered: true, text: 'done: summarized a.py and b.py\nleft: c.py and d.py', usage: usage(3_000, 40) } }))
  on('turn.step', async function* (_$: any, e: any) {
    state.steps++
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage: usage(10, 50, 89_000, 1_000, e.model) }
  })
}

async function step($: any, agentId: string, index: number) {
  let text = ''
  for await (const c of $.turn.step({ turnId: 't', index, model: 'claude-haiku-5-5', messageCount: 3, agentId }) as any) if (c.kind === 'text') text += c.text
  return text
}

describe('haiku ceiling', () => {
  test('sends a wrap-up note at 80k, then stops the helper before a request over 95k', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'Summarize a.py, b.py, c.py, d.py', description: 'h' })
    await step($, h.agentId!, 0) // sent: 90k prompt
    expect(state.steps).toBe(1)
    expect(state.sent[0]).toMatch(/about 90k tokens/)
    state.chars += 30_000 // a large tool result arrives: ~12k more tokens
    const answer = await step($, h.agentId!, 1)
    expect(state.steps).toBe(1) // the request was never sent
    expect(answer).toMatch(/^status: partial/)
    expect(answer).toMatch(/left: c.py and d.py/)
    expect(schemaProblems(answer)).toEqual([])
    const out = await $.command.run({ command: 'triad' } as any)
    expect(out.text).toMatch(/1 wrap-up notes, 0 results withheld, 1 helpers stopped/)
  })

  test('lets a helper continue while the projection stays under the ceiling', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'x', description: 'h' })
    await step($, h.agentId!, 0)
    state.chars += 5_000 // ~2k tokens
    await step($, h.agentId!, 1)
    expect(state.steps).toBe(2)
  })

  test('tells a coder to wrap up once it has worked coderMinutes, once', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    let now = 0
    on('clock.now', () => ({ value: now }))
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-opus-coder', prompt: 'tune the AI', description: 'c' })
    now = 19 * 60_000
    await step($, c.agentId!, 0)
    expect(state.sent.length).toBe(0)
    now = 21 * 60_000
    await step($, c.agentId!, 1)
    now = 30 * 60_000
    await step($, c.agentId!, 2)
    expect(state.sent.length).toBe(1)
    expect(state.sent[0]).toMatch(/worked for 20 minutes/)
    expect(state.steps).toBe(3) // a note, never a stop
  })

  test('maxSpend: a notice at 80%, then running agents wrap up and new work is refused', { options: { maxSpend: 0.0012 } }, async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    const toasts: string[] = []
    on('ui.toast', (_$: any, e: any) => { toasts.push(String(e.text ?? e)); return { value: undefined } })
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build it', description: 'c' })
    await step($, c.agentId!, 0) // about $0.00104: 87%
    expect(toasts.length).toBe(1)
    expect(toasts[0]).toMatch(/of the \$0\.00 spending budget/)
    expect(state.sent.length).toBe(0)
    await step($, c.agentId!, 1) // over
    expect(state.sent.filter(t => /spending budget .* is used up/.test(t)).length).toBe(1)
    await step($, c.agentId!, 2)
    expect(state.sent.length).toBe(1) // told once
    expect(((await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'x', description: 'h' })) as any).deny).toMatch(/spending budget is reached/)
    const r: any = await $.tool.call({ tool: 'mcp__triad__build_phase', tool_use_id: 'b' } as any)
    expect(r.isError).toBe(true)
    expect(r.result).toMatch(/raising maxSpend/)
    expect((await $.command.run({ command: 'triad' } as any) as any).text).toMatch(/of \$0\.0012 \(maxSpend\)/)
  })

  test('maxProjectSpend counts earlier sessions from .planning/SPEND.json', { options: { maxProjectSpend: 0.0015 } }, async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    const files: Record<string, string> = {
      '/repo/.planning/ROADMAP.md': '# Roadmap',
      '/repo/.planning/SPEND.json': JSON.stringify({ sessions: { old: { usd: 0.001, at: '2026-10-01T00:00:00Z' } } }),
    }
    on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build it', description: 'c' })
    await step($, c.agentId!, 0) // $0.001 earlier + about $0.00104 now: over $0.0015
    expect(log.writes['/repo/.planning/SPEND.json']).toBeUndefined() // written as a workflow step starts
    await $.tool.call({ tool: 'mcp__triad__planning_status', tool_use_id: 's' } as any)
    const saved = JSON.parse(log.writes['/repo/.planning/SPEND.json']!)
    expect(Object.keys(saved.sessions).sort()).toEqual(['old', 'sess-1'])
    expect(((await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'x', description: 'h' })) as any).deny).toMatch(/project spending budget is reached .* across sessions/)
    const r: any = await $.tool.call({ tool: 'mcp__triad__build_phase', tool_use_id: 'b' } as any)
    expect(r.result).toMatch(/raising maxProjectSpend/)
    expect((await $.command.run({ command: 'triad' } as any) as any).text).toMatch(/project spend \$0\.0020 of \$0\.0015 across sessions/)
  })

  test('records what a plan step cost, and estimate uses it', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const io = memIo()
    await projectInit(io, { name: 'Demo', description: 'A demo.', phases: [{ name: 'Core', goal: 'Build the core API', plans: 2 }] } as any)
    const pl = (p: number, file: string) => ({
      plan: p, title: `Plan ${p}`, wave: 1, agents: ['engineering-backend-architect'], depends_on: [], files_modified: [file], files_forbidden: ['secrets/'],
      verification_commands: [`test -f ${file}`], expected_artifacts: [{ path: file, provides: 'code', required: true }], truths: ['it works'],
      objective: `Write ${file}.`, tasks: [{ name: 'write', files: [file], action: `Create ${file}.`, verification: [`test -f ${file}`], done: `${file} exists` }], success_criteria: [`${file} exists`],
    })
    await planWrite(io, { phase: 1, context: { goal: 'core' }, plans: [pl(1, 'src/a.ts'), pl(2, 'src/b.ts')] } as any)
    const rel = (path: string) => path.replace(/^\/repo\//, '')
    on('fs.read', (_$: any, e: any) => { const t = io.files.get(rel(e.path)); if (t === undefined) throw new Error('ENOENT'); return { value: t } })
    on('fs.list', async (_$: any, e: any) => ({ value: (await io.list(rel(e.path))).map(x => ({ name: x.name, kind: x.dir ? 'dir' : 'file' })) }))
    on('prompt.submit', (_$: any, e: any) => ({ text: e.text, context: e.context }))
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    await $.prompt.submit({ text: '/triad:plan 1 --auto' } as any)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'plan it', description: 'c' })
    await step($, c.agentId!, 0)
    await $.tool.call({ tool: 'mcp__triad__plan_check', tool_use_id: 'p', phase: 1 } as any)
    // The plan step is done (planned) so it costs nothing now, but its measured
    // cost (about a tenth of a cent against a $0.25 rate) sets the plan factor.
    const r: any = await $.tool.call({ tool: 'mcp__triad__estimate', tool_use_id: 'e' } as any)
    expect(r.result).toMatch(/calibrated from 1 past steps of your own runs \(plan x0\.\d\d, build x1\.00, review x1\.00\)/)
    expect(r.result).not.toMatch(/plan x1\.00/)
  })

  test('build_phase reports progress in the transcript and resumes from an answer saved before a restart', async ($, on) => {
    const io = memIo()
    const rel = (path: string) => path.replace(/^\/repo\//, '')
    // Writes land in the in-memory project, which fs.read and fs.list serve.
    const log = { writes: new Proxy({} as Record<string, string>, { set: (_t, k, v) => (io.files.set(rel(String(k)), v), true) }), spawns: [] as any[] }
    world(on, log)
    await projectInit(io, { name: 'Demo', description: 'A demo.', phases: [{ name: 'Core', goal: 'Build the core API', plans: 1 }] } as any)
    await planWrite(io, { phase: 1, context: { goal: 'core' }, plans: [{
      plan: 1, title: 'Plan 1', wave: 1, agents: ['engineering-backend-architect'], depends_on: [], files_modified: ['src/a.ts'], files_forbidden: ['secrets/'],
      verification_commands: ['test -f src/a.ts'], expected_artifacts: [{ path: 'src/a.ts', provides: 'code', required: true }], truths: ['it works'],
      objective: 'Write src/a.ts.', tasks: [{ name: 'write', files: ['src/a.ts'], action: 'Create src/a.ts.', verification: ['test -f src/a.ts'], done: 'src/a.ts exists' }], success_criteria: ['src/a.ts exists'],
    }] } as any)
    await io.write('src/a.ts', '// before the restart\n')
    await io.write('.triad/legion/answers/01-01-01.json', JSON.stringify({ answer: 'status: done\nsummary: wrote a\nchanges:\n- src/a.ts | added | a\nverify: ok', files: ['src/a.ts'], at: '2026-10-09T06:44:25Z' }))
    on('fs.read', (_$: any, e: any) => { const t = io.files.get(rel(e.path)); if (t === undefined) throw new Error('ENOENT'); return { value: t } })
    on('fs.list', async (_$: any, e: any) => ({ value: (await io.list(rel(e.path))).map(x => ({ name: x.name, kind: x.dir ? 'dir' : 'file' })) }))
    const runs: string[][] = []
    // The verification job finishes as soon as it starts: no runner is needed.
    on('process.run', (_$: any, e: any) => { runs.push(e.argv); if (e.argv[0] === 'rm') io.files.delete(e.argv[2]); if (isStart(e.argv)) runJob(io, e.argv[4]); return { value: { exitCode: e.argv[1] === 'diff' ? 1 : 0, stdout: '', stderr: '' } } })
    const shown: string[] = []
    on('ui.log', (_$: any, e: any) => { shown.push(e.text); return { value: undefined } })
    on('ui.status', () => ({ value: undefined }))
    await start($)
    const r: any = await $.tool.call({ tool: 'mcp__triad__build_phase', tool_use_id: 'b', phase: 1 } as any)
    await new Promise(res => setTimeout(res, 20)) // ui.log lines are dispatched after the call that wrote them
    expect(log.spawns).toHaveLength(0)
    expect(r.result).toMatch(/01-01 .*: Complete/)
    expect(shown.some(l => /^triad build_phase: 01-01: verifying the answer its agent gave before the build was interrupted/.test(l))).toBe(true)
    expect(shown.some(l => /^triad build_phase: 01-01: running 1 verification command/.test(l))).toBe(true)
    expect(shown.some(l => /^triad build_phase: plan 01-01 verification: 1 command\(s\) running as job /.test(l))).toBe(true)
    expect(runs.filter(isStart)).toHaveLength(1)
    expect(runs.some(a => a[0] === 'bash' && a[2] === 'test -f src/a.ts')).toBe(false) // never run inside the call
    expect(runs.some(a => a[0] === 'git' && a[1] === 'commit' && /execute plan 01-01/.test(a.join(' ')))).toBe(true)
    expect(io.files.has('.triad/legion/answers/01-01-01.json')).toBe(false)
  })

  // The kit drops `agentId` from a plugin's own spawns, so this covers the
  // runner's brief and the fallback (the call waits on the job itself); the
  // wait on the runner's answer is the one every Legion agent uses.
  test('a long verification job gets a Haiku runner, and only its wait script is allowed while it runs', async ($, on) => {
    const io = memIo()
    const rel = (path: string) => path.replace(/^\/repo\//, '')
    const log = { writes: new Proxy({} as Record<string, string>, { set: (_t, k, v) => (io.files.set(rel(String(k)), v), true) }), spawns: [] as any[] }
    world(on, log)
    await projectInit(io, { name: 'Demo', description: 'A demo.', phases: [{ name: 'Core', goal: 'Build the core API', plans: 1 }] } as any)
    await planWrite(io, { phase: 1, context: { goal: 'core' }, plans: [{
      plan: 1, title: 'Plan 1', wave: 1, agents: ['engineering-backend-architect'], depends_on: [], files_modified: ['src/a.ts'], files_forbidden: ['secrets/'],
      verification_commands: ['test -f src/a.ts'], expected_artifacts: [{ path: 'src/a.ts', provides: 'code', required: true }], truths: ['it works'],
      objective: 'Write src/a.ts.', tasks: [{ name: 'write', files: ['src/a.ts'], action: 'Create src/a.ts.', verification: ['test -f src/a.ts'], done: 'src/a.ts exists' }], success_criteria: ['src/a.ts exists'],
    }] } as any)
    await io.write('src/a.ts', '// written\n')
    await io.write('.triad/legion/answers/01-01-01.json', JSON.stringify({ answer: 'status: done\nsummary: wrote a\nchanges:\n- src/a.ts | added | a\nverify: ok', files: ['src/a.ts'], at: '2026-10-09T06:44:25Z' }))
    on('fs.read', (_$: any, e: any) => { const t = io.files.get(rel(e.path)); if (t === undefined) throw new Error('ENOENT'); return { value: t } })
    on('fs.list', async (_$: any, e: any) => ({ value: (await io.list(rel(e.path))).map(x => ({ name: x.name, kind: x.dir ? 'dir' : 'file' })) }))
    let runSh = ''
    const checks: string[] = []
    const waits: string[][] = []
    on('process.run', async (_$: any, e: any) => {
      if (e.argv[0] === 'rm') io.files.delete(e.argv[2])
      if (isStart(e.argv)) runSh = e.argv[4] // started, still running
      // A wait call on the job: while it runs, the wait script (and nothing else) passes.
      if (e.argv[0] === 'bash' && /wait\.sh$/.test(e.argv[1])) {
        waits.push(e.argv)
        checks.push((await $.tool.check({ tool: 'Bash', input: { command: `bash ${e.argv[1]}` } } as any)).decision)
        checks.push((await $.tool.check({ tool: 'Bash', input: { command: `bash ${e.argv[1]}; cat src/a.ts` } } as any)).decision)
        runJob(io, runSh)
        return { value: { exitCode: 0, stdout: 'JOB DONE: 1 command(s) finished.', stderr: '' } }
      }
      return { value: { exitCode: e.argv[1] === 'diff' ? 1 : 0, stdout: '', stderr: '' } }
    })
    on('tool.check', () => ({ decision: 'ask' }))
    const shown: string[] = []
    on('ui.log', (_$: any, e: any) => { shown.push(e.text); return { value: undefined } })
    on('ui.status', () => ({ value: undefined }))
    await start($)
    const r: any = await $.tool.call({ tool: 'mcp__triad__build_phase', tool_use_id: 'b', phase: 1 } as any)
    await new Promise(res => setTimeout(res, 20))
    expect(log.spawns).toHaveLength(1)
    expect(log.spawns[0].subagent_type).toBe('triad:triad-helper')
    expect(log.spawns[0].model).toBe('haiku')
    expect(log.spawns[0].prompt).toMatch(/Run this exact command with the Bash tool, with timeout 600000: `bash \/repo\/\.triad\/run\/[\w-]+\/wait\.sh`/)
    expect(shown.some(l => /no runner agent .*waiting on the job directly/.test(l))).toBe(true)
    expect(waits).toHaveLength(1)
    expect(checks).toEqual(['allow', 'ask'])
    expect(r.result).toMatch(/01-01 .*: Complete/)
    // Once the job is over its wait script asks again like any command.
    expect((await $.tool.check({ tool: 'Bash', input: { command: `bash ${runSh.replace(/run\.sh$/, 'wait.sh')}` } } as any)).decision).toBe('ask')
  })

  test('maxSpend 0 is no limit', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build it', description: 'c' })
    for (let i = 0; i < 3; i++) await step($, c.agentId!, i)
    expect(state.sent.length).toBe(0)
    expect((await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'y', description: 'd' })).agentId).toBeDefined()
  })

  test('never stops a coder on token grounds', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    const state = { chars: 900_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'x', description: 'c' })
    await step($, c.agentId!, 0)
    await step($, c.agentId!, 1)
    expect(state.steps).toBe(2)
    expect(state.sent.length).toBe(0)
  })

  test('withholds a tool result that would take a helper over the ceiling', async ($, on) => {
    const log = { writes: {} as Record<string, string>, spawns: [] as any[] }
    world(on, log)
    const state = { chars: 1_000, sent: [] as string[], steps: 0 }
    helperWorld(on, state)
    const big = 'def f():\n    return 1\n'.repeat(1_500) // ~33k chars, ~13k tokens
    on('tool.call', (_$: any, e: any) => ({ result: { type: 'text', file: { filePath: e.file_path, content: big, numLines: 3000, startLine: 1, totalLines: 3000 } }, text: big }) as any)
    await start($)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'x', description: 'h' })
    const early: any = await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.py', agentId: h.agentId } as any)
    expect(early.result.file.content).toBe(big) // no request yet, nothing to project from
    await step($, h.agentId!, 0) // 90k
    const late: any = await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.py', agentId: h.agentId } as any)
    expect(late.result.file.content).toMatch(/more than your remaining budget/)
    expect(Object.values(log.writes).some(t => t.includes(big))).toBe(true)
  })

  test('refuses to start a helper on an oversized brief', async ($, on) => {
    world(on, { writes: {}, spawns: [] })
    await start($)
    const r: any = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'y'.repeat(200_000), description: 'h' })
    expect(r.deny).toMatch(/too large to start a Haiku helper/)
  })
})

describe('ceiling helpers', () => {
  test('projects from the last request plus growth, erring high', () => {
    const m = newMeter()
    expect(project(m, 35_000)).toBe(8_000 + 14_000 + 1_000)
    m.lastPrompt = 50_000
    m.charsAtLast = 100_000
    expect(project(m, 125_000)).toBe(50_000 + 10_000 + 1_000)
    expect(resultOverflows(m, 100_000, 95_000)).toBe(false)
    expect(resultOverflows(m, 120_000, 95_000)).toBe(true)
  })
  test('builds a partial reply that follows the return schema', () => {
    const r = partialReply({ projected: 97_400, ceiling: 95_000, ...parseProgress('done: a\nleft: b'), changes: ['docs/a.md'] })
    expect(schemaProblems(r)).toEqual([])
    expect(r).toMatch(/- docs\/a.md \| edit/)
    expect(schemaProblems(partialReply({ projected: 1, ceiling: 1, changes: [] }))).toEqual([])
  })
  test('keeps the most recent part of a transcript', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ role: 'assistant', text: `step ${i}` }))
    const t = transcriptTail(rows, 40)
    expect(t).toMatch(/step 49$/)
    expect(t).not.toMatch(/step 1\n/)
  })
})

describe('compression helpers', () => {
  test('compresses Bash and Grep, and only log-like reads', () => {
    expect(eligible('Bash', {})).toBe(true)
    expect(eligible('Read', { file_path: '/r/logs/app.log' })).toBe(true)
    expect(eligible('Read', { file_path: '/r/src/app.py' })).toBe(false)
    expect(eligible('Edit', {})).toBe(false)
    expect(eligible('Read', { file_path: '/tmp/w/notes/a.md' }, '/tmp/w')).toBe(false)
    expect(eligible('Read', { file_path: '/tmp/w/logs/a.log' }, '/tmp/w')).toBe(true)
    expect(eligible('Read', { file_path: '/tmp/w/tmp/run.out' }, '/tmp/w/')).toBe(true)
    expect(eligible('Read', { file_path: '/tmp/w/.triad/out/x-1.txt' }, '/tmp/w')).toBe(false)
  })
  test('keeps distinct error lines once', () => {
    expect(errorLines('ok\nERROR db timeout after 30s\nERROR db timeout after 31s\nTraceback (most recent call last):\nfine')).toEqual(['ERROR db timeout after 30s', 'Traceback (most recent call last):'])
  })
  test('chunks on line boundaries and keeps the ends of very long output', () => {
    const { parts } = chunks('aaaa\nbbbb\ncccc\n', 6)
    expect(parts).toEqual(['aaaa\n', 'bbbb\n', 'cccc\n'])
    const many = chunks('x\n'.repeat(100), 4)
    expect(many.parts.length).toBe(8)
    expect(many.skipped).toBe(42)
  })
})
