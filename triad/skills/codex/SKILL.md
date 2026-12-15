---
name: codex
description: Get an independent code review or design opinion from OpenAI Codex on the user's ChatGPT subscription (the codex CLI, read-only). Use before shipping a non-trivial change, or on an open-ended design decision.
---
# Codex review and design

Codex runs on the user's own ChatGPT subscription through the official `codex` CLI, which holds their login. It costs no Anthropic tokens beyond reading its answer, and it counts against their ChatGPT plan's Codex limits. It never edits files: every run is read-only. Its answer is a second opinion from a different model family; its findings are claims to verify, not orders.

The script is `codex.cjs` in this skill's base directory (shown above as "Base directory for this skill"). Below, `CODEX` stands for `node <that directory>/codex.cjs`. Run it from the project root. A run takes one to several minutes: give the Bash call a 600000 ms timeout, or run it in the background.

## When

- **Review:** before calling a non-trivial change done, or before a PR, when the change touches logic where a missed bug is costly (money, auth, data writes, concurrency, parsing). Not for docs, formatting or a one-line fix.
- **Design:** on an open-ended decision with real alternatives (an architecture, a data model, an algorithm, a migration plan), before you brief coders.

## How

1. `CODEX status`. If it says not available, tell the user once what it printed (install the CLI or run `codex login` and choose Sign in with ChatGPT) and carry on without Codex.
2. Review: `CODEX review --base main` (a branch), `CODEX review --uncommitted` (the working tree), or `CODEX review --commit <sha>`. Add `--focus "<what matters most>"` to steer it.
   Design: `CODEX design "<the question, with the constraints and what you are choosing between>" --file <path> --file <path>`.
   Options: `--model <model>`, `--timeout <minutes>` (default 20).
3. Read the answer (also saved under `.triad/codex/`). Exit 2 means Codex did not run: say why and carry on.

## Using the answer

- **Review findings:** for each one, check the code it names and trace a real failing case. Fix what is real (or brief a coder to); drop what is not, and say in one line why. Do not apply a finding you have not checked.
- **Design opinions:** weigh it against your own plan. Where Codex disagrees, decide and give the reason in your plan or reply; the user decides only what is genuinely theirs to decide.
- Tell the user in one line that Codex was consulted and what changed because of it.
