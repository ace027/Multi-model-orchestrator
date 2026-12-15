---
name: codex
description: Create and talk to Codex agents (OpenAI Codex on the user's ChatGPT subscription, read-only) for a code review or design opinion. Use before shipping a non-trivial change, or on an open-ended design decision.
---
# Codex review and design

Codex runs on the user's own ChatGPT subscription through the official `codex` CLI, which holds their login. It costs no Anthropic tokens beyond reading its answer, and it counts against their ChatGPT plan's Codex limits. It never edits files: every run is read-only. Its answer is a second opinion from a different model family; its findings are claims to verify, not orders.

Under the tool is `codex.cjs` in this skill's base directory (shown above as "Base directory for this skill"); run by hand, a turn takes minutes, so give the Bash call a 600000 ms timeout.

## When

- **Review:** before calling a non-trivial change done, or before a PR, when the change touches logic where a missed bug is costly (money, auth, data writes, concurrency, parsing). Not for docs, formatting or a one-line fix.
- **Design:** on an open-ended decision with real alternatives (an architecture, a data model, an algorithm, a migration plan), before you brief coders.

## How

The orchestrator creates Codex agents and talks to them directly with the `mcp__triad__codex_agent` tool (registered when `codex login status` succeeds at session start):

1. `start`: a new agent with a `name`, a `role` (`review` or `design`) and a `message` (the brief). For a review, name what to review (a branch against its base, the uncommitted changes, a commit, files) and what matters most. For a design question, give the constraints and what you are choosing between.
2. `send`: a follow-up to the same agent (it keeps its whole conversation): a question about a finding, your pushback, or "I changed X, look again".
3. `list` shows the agents; `end` forgets one when you are done.

Each `start` or `send` takes one to several minutes and runs read-only. If the tool reports Codex is not logged in, tell the user once (run `codex login` and choose Sign in with ChatGPT) and carry on without it.

By hand, from the project root, with `CODEX` for `node <this skill's base directory>/codex.cjs`: `CODEX status`, `CODEX start <name> --role review|design <brief>`, `CODEX send <name> <message>`, `CODEX list`, `CODEX end <name>`, and one-shot runs `CODEX review --base main | --uncommitted | --commit <sha> [--focus "..."]` and `CODEX design "<question>" [--file <path>]`. Options: `--model`, `--timeout <minutes>` (default 20).

## Using the answer

- **Review findings:** for each one, check the code it names and trace a real failing case. Fix what is real (or brief a coder to); drop what is not, and say in one line why. Do not apply a finding you have not checked. When you disagree, `send` the agent your reason: it may show you the case you missed, or concede.
- **Design opinions:** weigh it against your own plan. Where Codex disagrees, decide and give the reason in your plan or reply; the user decides only what is genuinely theirs to decide.
- Tell the user in one line that Codex was consulted and what changed because of it.
