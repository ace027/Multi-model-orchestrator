// Codex on the user's ChatGPT subscription (option codex): when the codex CLI is installed and
// logged in at session start, the orchestrator guidance offers the triad:codex skill for an
// independent review or design opinion. Nothing is added when it is not, so it costs nothing.
export const CODEX_GUIDE = [
  '## Codex (the user\'s ChatGPT subscription)',
  'The codex CLI is logged in. For a second opinion from another model family, create Codex agents with \`mcp__triad__codex_agent\` and talk to them directly: \`start\` a named reviewer (a non-trivial change before you call it done, where a missed bug is costly) or design consultant (an open-ended decision before you brief coders) with a brief, then \`send\` it follow-ups, pushback or the revised change; it keeps its context. \`end\` it when done. Codex is read-only and uses the user\'s ChatGPT plan, not Anthropic tokens; each turn takes minutes. Its findings are claims: check each against the code before acting.',
].join('\n')

export const CODEX_TOOL = 'mcp__triad__codex_agent'

export type CodexInput = { action?: string; name?: string; role?: string; message?: string; model?: string }

export const CODEX_TOOL_SPEC = {
  name: 'codex_agent',
  description:
    'Create and talk to Codex agents: OpenAI Codex on the user\'s ChatGPT subscription, read-only (it reads the repository and runs read-only commands, never edits). ' +
    'start: a new named agent with a role (review or design) and a brief. send: a follow-up to an agent; it keeps its whole conversation. list: the agents. end: forget one. ' +
    'Each start or send takes minutes. Treat its findings as claims to check against the code.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['start', 'send', 'list', 'end'] },
      name: { type: 'string', description: 'The agent\'s name: letters, digits and dashes (for example reviewer, cache-design).' },
      role: { type: 'string', enum: ['review', 'design'], description: 'start only: a code reviewer or a design consultant.' },
      message: { type: 'string', description: 'start and send: the brief or follow-up. For a review, name what to review (a branch against its base, the uncommitted changes, a commit, files) and what matters most.' },
      model: { type: 'string', description: 'Optional Codex model; omit for the user\'s default.' },
    },
    required: ['action'],
  },
}

// The codex.cjs arguments for a tool call (`messageFile` holds the message), or what is wrong with it.
export function codexArgs(i: CodexInput, messageFile?: string): string[] | { error: string } {
  const name = String(i.name ?? '').trim()
  if (i.action === 'list') return ['list']
  if (!['start', 'send', 'end'].includes(String(i.action))) return { error: 'action is start, send, list or end.' }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/i.test(name)) return { error: 'give the agent a name of letters, digits and dashes (at most 32).' }
  if (i.action === 'end') return ['end', name]
  if (!messageFile) return { error: `${i.action} needs a message.` }
  const role = i.action === 'start' ? ['--role', i.role === 'design' ? 'design' : 'review'] : []
  return [String(i.action), name, ...role, ...(i.model ? ['--model', String(i.model)] : []), '--message-file', messageFile]
}
