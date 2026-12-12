import { describe, expect, mock, test } from 'claude-code/testing'
import { isUiFile, uiChanged, uiFilesInReply, uiListed, uiReplyProblem, uiRunsSince } from './hooks/ui.ts'
import { schemaProblems } from './hooks/policy.ts'

const REPLY = 'status: done\nsummary: added the form\nchanges:\n- src/components/Form.tsx | added | form\nverify: npm test => 3 passed'

function world(on: any, prompts: string[] = []) {
  mock.store(on)
  on('session.start', () => ({ cwd: '/repo' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('tool.register', (_$: any, e: any) => ({ value: { tool: 'mcp__triad__' + e.name } }))
  on('command.register', (_$: any, e: any) => ({ value: { command: e.name } }))
  on('fs.write', () => ({ value: undefined }))
  let n = 0
  on('agent.spawn', (_$: any, e: any) => { prompts.push(e.prompt); return { model: e.model, agentId: `agent${++n}` } })
}
const start = ($: any) => $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
const write = ($: any, path: string, agentId?: string) => $.tool.call({ tool: 'Write', file_path: `/repo/${path}`, content: 'x', agentId } as any)
const reminded = (r: any) => (r.context ?? []).some((c: string) => c.includes('triad:ui-debug'))

describe('UI files', () => {
  test('markup, styles, components and screens are UI; tests, builds and plain logic are not', () => {
    const ui = ['index.html', 'src/App.tsx', 'src/app.css', 'web/Card.vue', 'src/routes/+page.svelte', 'styles/main.scss',
      'src/components/button.ts', 'lib/screens/home.dart', 'app/src/main/res/layout/activity_main.xml', 'templates/base.html.erb', 'Views/Main.xaml']
    const notUi = ['src/api/client.ts', 'src/utils/date.js', 'server.py', 'src/App.test.tsx', 'tests/ui.html', 'dist/app.css',
      'src/components/Button.stories.tsx', 'node_modules/x/index.html', 'src/types.d.ts', 'README.md', 'res/raw/data.xml', 'vendor/jquery.min.js']
    expect(ui.filter(p => !isUiFile(p))).toEqual([])
    expect(notUi.filter(isUiFile)).toEqual([])
  })

  test('a coder reply needs a ui: line only when the coder changed UI files', () => {
    expect(uiReplyProblem(REPLY, [])).toBeUndefined()
    expect(uiReplyProblem(REPLY, ['src/components/Form.tsx'])).toMatch(/no "ui:" line/)
    expect(uiReplyProblem(REPLY + '\nui: form at 1280 and 390 => 1 fixed, 0 open', ['src/components/Form.tsx'])).toBeUndefined()
    expect(uiReplyProblem(REPLY + '\nui: not run: no browser in this environment', ['a.css'])).toBeUndefined()
    expect(uiReplyProblem(REPLY + '\nui:', ['a.css'])).toMatch(/no "ui:" line/)
    // The ui: line does not disturb the rest of the reply schema.
    expect(schemaProblems(REPLY + '\nui: form => 0 fixed, 0 open')).toEqual([])
  })
})

describe('UI hooks', () => {
  test('the first UI write is followed by a reminder to run the skill; running it re-arms the reminder', async ($, on) => {
    world(on)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    expect(reminded(await write($, 'src/api.ts'))).toBe(false)
    const first: any = await write($, 'src/App.tsx')
    expect(reminded(first)).toBe(true)
    expect(first.context.join('\n')).toMatch(/Before you finish/)
    expect(reminded(await write($, 'src/app.css'))).toBe(false)
    await $.tool.call({ tool: 'Skill', skill: 'triad:ui-debug' } as any)
    expect(reminded(await write($, 'src/app.css'))).toBe(true)
  })

  test('a coder is reminded to report a ui: line; a helper is not reminded', async ($, on) => {
    world(on)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    const r: any = await write($, 'src/components/Form.tsx', c.agentId)
    expect(r.context.join('\n')).toMatch(/add a "ui:" line/)
    const h = await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'Stub src/components/Stub.tsx', description: 'h' })
    expect(reminded(await write($, 'src/components/Stub.tsx', h.agentId))).toBe(false)
  })

  test('a coder that changed UI and replied without a ui: line is sent back once', async ($, on) => {
    world(on)
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: REPLY + '\nagentId: agent1' }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    await write($, 'src/components/Form.tsx', 'agent1')
    const first: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    expect(String(first.deny)).toMatch(/run the triad:ui-debug checker as described, fix what it finds, and resend its block with the ui: line/)
    const second: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    expect(second.deny).toBeUndefined()
  })

  test('a ui: line that reports a check needs a checker run after the last UI write', async ($, on) => {
    world(on)
    const files: Record<string, string> = {}
    on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
    let now = 1_000
    on('clock.now', () => ({ value: now }))
    let text = REPLY + '\nui: form at 1280 and 390 => 0 fixed, 0 open\nagentId: agent1'
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    // An old run from before the write does not count.
    files['/repo/.triad/ui/runs.jsonl'] = JSON.stringify({ createdAt: 500, status: 'ran', issues: 0 }) + '\n'
    await write($, 'src/components/Form.tsx', 'agent1')
    const call = () => $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    expect(String(((await call()) as any).deny)).toMatch(/has not loaded the app since your last change/)
    // A run after the write (a not-run line in the log does not count, a ran line does).
    files['/repo/.triad/ui/runs.jsonl'] += JSON.stringify({ createdAt: 1_500, status: 'not-run', reason: 'x' }) + '\n'
    files['/repo/.triad/ui/runs.jsonl'] += JSON.stringify({ createdAt: 2_000, status: 'ran', issues: 1 }) + '\n'
    expect(((await call()) as any).deny).toBeUndefined()
  })

  test('uiRunsSince, uiFilesInReply and "ui: not run" lines', () => {
    const log = ['{"createdAt":10,"status":"ran"}', 'garbage', '{"createdAt":30,"status":"not-run"}'].join('\n')
    expect(uiRunsSince(log, 5)).toEqual({ ran: true, tried: true })
    expect(uiRunsSince(log, 20)).toEqual({ ran: false, tried: true })
    expect(uiRunsSince(undefined, 0)).toEqual({ ran: false, tried: false })
    const never = { ran: false, tried: false }
    expect(uiReplyProblem(REPLY + '\nui: not run: no browser', ['a.css'], never)).toMatch(/never tried/)
    expect(uiReplyProblem(REPLY + '\nui: not run: iOS app', ['a.css'], { ran: false, tried: true })).toBeUndefined()
    expect(uiReplyProblem(REPLY + '\nui: home at 1280 => 0 fixed', ['a.css'], { ran: false, tried: true })).toMatch(/has not loaded the app/)
    expect(uiReplyProblem(REPLY, ['a.css'], never, '/p/skills/ui-debug/check.cjs')).toMatch(/node \/p\/skills\/ui-debug\/check\.cjs/)
    const reply = '```\nstatus: done\nchanges:\n- /repo/index.html | modified | x\n- `src/engine.js` | modified | y\n- style.css | modified | z\nverify: ok\n```'
    expect(uiFilesInReply(reply)).toEqual(['/repo/index.html', 'style.css'])
  })

  test('UI files a coder changed through Bash are taken from its changes: list', async ($, on) => {
    world(on)
    const files: Record<string, string> = {}
    on('fs.read', (_$: any, e: any) => { if (e.path in files) return { value: files[e.path] }; throw new Error('ENOENT') })
    let now = 1_000
    on('clock.now', () => ({ value: now }))
    let text = 'status: done\nsummary: s\nchanges:\n- /repo/index.html | modified | buttons\nverify: ok\nui: not run: no browser\nagentId: agent1'
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'add buttons', description: 'c' })
    const call = () => $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    const first: any = await call()
    expect(String(first.deny)).toMatch(/index\.html/)
    expect(String(first.deny)).toMatch(/never tried/)
    expect(String(first.deny)).toMatch(/skills\/ui-debug\/check\.cjs/)
    // Retried after the checker ran (later than the coder's start): accepted.
    now = 2_000
    files['/repo/.triad/ui/runs.jsonl'] = JSON.stringify({ createdAt: 1_500, status: 'ran', issues: 0 }) + '\n'
    text = text.replace('ui: not run: no browser', 'ui: / at 1280 and 390 => 1 fixed, 0 open')
    expect(((await call()) as any).deny).toBeUndefined()
  })

  test('uiListed and uiChanged', () => {
    expect(uiListed('src/App.tsx\0src/api.ts\0dist/app.css\0index.html\0')).toEqual(['src/App.tsx', 'index.html'])
    const before = new Map([['a.css', '1:10'], ['b.html', '1:20']])
    const after = new Map([['a.css', '1:10'], ['b.html', '2:25'], ['c.vue', '3:5']])
    expect(uiChanged(before, after)).toEqual(['b.html', 'c.vue'])
  })

  test('UI files changed by a Bash command are noted like a write; other Bash calls are not', async ($, on) => {
    world(on)
    // A fake working tree: git lists what changed, stat gives each file a signature.
    const tree: Record<string, string> = { 'src/app.css': '1:10' }
    on('process.run', (_$: any, e: any) => ({ value: { exitCode: e.argv[0] === 'git' ? 0 : 1, stdout: Object.keys(tree).join('\0') + '\0', stderr: '' } }))
    on('fs.stat', (_$: any, e: any) => { const sig = tree[e.path.replace('/repo/', '')]; if (!sig) throw new Error('ENOENT'); const [m, s] = sig.split(':'); return { value: { kind: 'file', mtimeMs: Number(m), size: Number(s), isLink: false } } })
    let effect = () => {}
    on('tool.call', { tool: 'Bash' }, () => { effect(); return { result: 'ok', text: 'ok' } as any })
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const bash = () => $.tool.call({ tool: 'Bash', command: 'x' } as any) as any
    expect(reminded(await bash())).toBe(false) // nothing changed
    effect = () => { tree['src/api.ts'] = '1:1' }
    expect(reminded(await bash())).toBe(false) // not a UI file
    effect = () => { tree['src/app.css'] = '2:12'; tree['index.html'] = '2:40' }
    const r: any = await bash()
    expect(reminded(r)).toBe(true)
    expect(r.context.join('\n')).toMatch(/src\/app\.css, index\.html are UI files/)
    // A coder's Bash edit counts toward its reply check, so it is sent back without a ui: line.
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'restyle', description: 'c' })
    effect = () => { tree['src/app.css'] = '3:14' }
    const cr: any = await $.tool.call({ tool: 'Bash', command: 'sed -i x src/app.css', agentId: c.agentId } as any)
    expect(cr.context.join('\n')).toMatch(/add a "ui:" line/)
  })

  test('a checker run seen in Bash output counts, even when the log is deleted; an edit and a check in one command pass', async ($, on) => {
    world(on)
    const tree: Record<string, string> = {}
    on('process.run', () => ({ value: { exitCode: 0, stdout: Object.keys(tree).join('\0') + '\0', stderr: '' } }))
    on('fs.stat', (_$: any, e: any) => { const sig = tree[e.path.replace('/repo/', '')]; if (!sig) throw new Error('ENOENT'); const [m, z] = sig.split(':'); return { value: { kind: 'file', mtimeMs: Number(m), size: Number(z), isLink: false } } })
    on('fs.read', () => { throw new Error('ENOENT') }) // no runs.jsonl: the coder deleted .triad/
    let now = 1_000
    on('clock.now', () => ({ value: now }))
    let out = 'ok', effect = () => {}
    on('tool.call', { tool: 'Bash' }, () => { effect(); now += 10; return { result: out, text: out } as any })
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: REPLY + '\nui: / at 1280 and 390 => 1 fixed, 0 open\nagentId: agent1' }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'restyle', description: 'c' })
    const bash = (command: string) => $.tool.call({ tool: 'Bash', command, agentId: 'agent1' } as any)
    const reply = () => $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any) as any
    // The edit, then a check in the same command.
    now = 2_000
    effect = () => { tree['index.html'] = '2:40' }
    out = 'ui-check: 2 page loads (/ at 1280, 390 px), 0 issue(s)'
    await bash('sed -i s/a/b/ index.html && node /p/skills/ui-debug/check.cjs --static .')
    expect((await reply()).deny).toBeUndefined()
  })

  test('a later Bash edit after the checker ran sends the reply back', async ($, on) => {
    world(on)
    const tree: Record<string, string> = {}
    on('process.run', () => ({ value: { exitCode: 0, stdout: Object.keys(tree).join('\0') + '\0', stderr: '' } }))
    on('fs.stat', (_$: any, e: any) => { const sig = tree[e.path.replace('/repo/', '')]; if (!sig) throw new Error('ENOENT'); const [m, z] = sig.split(':'); return { value: { kind: 'file', mtimeMs: Number(m), size: Number(z), isLink: false } } })
    on('fs.read', () => { throw new Error('ENOENT') })
    let now = 1_000
    on('clock.now', () => ({ value: now }))
    let out = 'ok', effect = () => {}
    on('tool.call', { tool: 'Bash' }, () => { effect(); now += 10; return { result: out, text: out } as any })
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: REPLY + '\nui: / at 1280 and 390 => 0 open\nagentId: agent1' }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'restyle', description: 'c' })
    const bash = (command: string) => $.tool.call({ tool: 'Bash', command, agentId: 'agent1' } as any)
    out = 'ui-check: 2 page loads (/ at 1280, 390 px), 0 issue(s)'
    await bash('node /p/skills/ui-debug/check.cjs --static .')
    now = 3_000
    out = 'ok'
    effect = () => { tree['style.css'] = '3:10' }
    await bash('sed -i s/a/b/ style.css')
    const r: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    expect(String(r.deny)).toMatch(/has not loaded the app since your last change/)
  })

  test('outside a git repository, Bash calls are left alone', async ($, on) => {
    world(on)
    on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: 'not a git repository' } }))
    on('tool.call', () => ({ result: 'ok', text: 'ok' }) as any)
    await start($)
    expect(reminded(await $.tool.call({ tool: 'Bash', command: 'x' } as any))).toBe(false)
  })

  test('coder briefs carry the UI check only while uiDebug is on', async ($, on) => {
    const prompts: string[] = []
    world(on, prompts)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    expect(prompts.at(-1)).toMatch(/## UI check[\s\S]*ui: <what the checker found>/)
    await $.agent.spawn({ subagentType: 'triad:triad-helper', prompt: 'list files', description: 'h' })
    expect(prompts.at(-1)).not.toMatch(/UI check/)
  })

  test('uiDebug off: coder briefs carry no UI check', { options: { uiDebug: false } }, async ($, on) => {
    const prompts: string[] = []
    world(on, prompts)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    expect(prompts.at(-1)).not.toMatch(/UI check|ui-debug/)
  })

  test('a coder may run only the ui-debug skill', async ($, on) => {
    world(on)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    const c = await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'x', description: 'c' })
    expect(((await $.tool.call({ tool: 'Skill', skill: 'triad:plan', agentId: c.agentId } as any)) as any).deny).toMatch(/only the triad:ui-debug skill/)
    expect(((await $.tool.call({ tool: 'Skill', skill: 'triad:ui-debug', agentId: c.agentId } as any)) as any).deny).toBeUndefined()
  })

  test('uiDebug off: no reminders and no ui: line required', { options: { uiDebug: false } }, async ($, on) => {
    world(on)
    on('tool.call', { tool: 'Agent' }, () => ({ result: 'x', text: REPLY + '\nagentId: agent1' }) as any)
    on('tool.call', () => ({ result: 'ok' }) as any)
    await start($)
    await $.agent.spawn({ subagentType: 'triad:triad-coder', prompt: 'build the form', description: 'c' })
    expect(reminded(await write($, 'src/components/Form.tsx', 'agent1'))).toBe(false)
    const r: any = await $.tool.call({ tool: 'Agent', prompt: 'a', description: 'c', subagent_type: 'triad:triad-coder' } as any)
    expect(r.deny).toBeUndefined()
  })
})
