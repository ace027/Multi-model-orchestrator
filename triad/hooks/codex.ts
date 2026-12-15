// Codex on the user's ChatGPT subscription (option codex): when the codex CLI is installed and
// logged in at session start, the orchestrator guidance offers the triad:codex skill for an
// independent review or design opinion. Nothing is added when it is not, so it costs nothing.
export const CODEX_GUIDE = [
  '## Codex (the user\'s ChatGPT subscription)',
  'The codex CLI is logged in. For an independent second opinion from another model family, run the `triad:codex` skill: a read-only review of a non-trivial change before you call it done (logic where a missed bug is costly), or a design opinion on an open-ended decision before you brief coders. It uses the user\'s ChatGPT plan, not Anthropic tokens. Its findings are claims: check each against the code before acting.',
].join('\n')
