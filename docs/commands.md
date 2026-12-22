# Commands

Every Triad command, what it does, and its arguments. Each `/triad:*` command is a plugin command: the orchestrator follows it, and the deterministic steps (parsing, scoring, checks, file layout, git) run in mod code behind a deferred `mcp__triad__*` tool. Those tools cost no prompt tokens until a command loads them, and they run in the main loop only.

A typical project runs `/triad:start`, then for each phase `/triad:plan`, `/triad:build`, `/triad:review` and `/triad:ship`. `/triad status` says where a project is and what to run next.

## Start and plan a project

### /triad:explore

`/triad:explore [idea]`

Research and clarify a product idea, then save a design document that can seed /triad:start.

Context first, Haiku research fan-out, one decision per question, Polymath (Opus) synthesis of 2-3 approaches, design doc in `.planning/explorations/` that `/triad:start <path>` reads.

### /triad:start

`/triad:start [one-line project idea | path to an exploration design doc]`

Start a Legion-format project: questioning flow, then PROJECT.md, ROADMAP.md and STATE.md in .planning/.

Questioning flow, then `project_init` writes PROJECT/ROADMAP/STATE from Legion's templates.

### /triad:map

`/triad:map [--check] [--refresh] [--scope <dir>] [--query <terms>] [--bridge <server repo>] [--repo <name> | --repo all]`

Map the codebase into .planning/CODEBASE.md and a retrieval index, or search an existing map.

Codebase map and retrieval index (`index.jsonl`, `symbols.json`) in code (`.planning/CODEBASE.md`, `.planning/codebase/`); Haiku writes the narrative sections; freshness check and query in code.

- Staying fresh: with option `autoMap` (default on), planning commands rebuild a stale map's data sections in code before they read it, so `/triad:map --refresh` is only needed to rewrite the narrative sections.
- `--repo NAME` maps or searches another repo of the session (option `repos`). `--query <terms> --repo all` searches every repo's map at once and ranks the hits together, each with its repo and full path.
- `--bridge <server>` writes an integration report, computed in code, to `.planning/codebase/integration-<server>.md` in the calling repo (the start directory, or `--repo`). It finds the calling repo's HTTP calls (fetch, axios and other clients, Python requests, Go net/http) and matches them against the routes in the server repo's code and in any OpenAPI or Swagger file. Each parameter is compared as `:param`, and a prefix only one side has, such as `/api`, is allowed. The report lists endpoints missing on the server, method mismatches, server endpoints nobody calls, and the matched calls, each with file and line. `/triad:plan` reads it. The server can be a repo name of the session or a path.

### /triad:spec

`/triad:spec [phase number]`

Pre-coding spec pipeline for a phase — gather, research, write, critique, assess — saved to .planning/specs/.

Gather, trigger, completeness and open-question check (PASS/CAUTION/REWORK, Blocking questions halt planning), path validation against `directory-mappings.yaml` and the complexity rating in code; research, writing and critique by personas. `.planning/specs/NN-slug-spec.md`.

### /triad:plan

`/triad:plan [phase number] [--dry-run] [--auto] [--auto-refine] [--skip-board] [--skip-security] [--security] [--spec] [--domain=design|marketing]`

Plan a phase of a Legion-format project: decompose into wave-ordered plans, write them, critique and auto-refine.

Opus decomposes the phase into wave-ordered plans (personas picked with `persona_brief`), `plan_write` writes schema-valid plans and runs the mechanical critique, Opus adds the judgment critique, up to 2 auto-refine rounds (`only`).

Light process for a small phase (at most `lightPlans` plans, default 2; `planning_status` names them): no board quick-assess, spec, proposals, persona table, security scan or design review unless their flags ask, and at most one refine round.

With `lean` on, plans cover only what the requirements and success criteria ask, reuse what the codebase has, and add no dependency for a few lines; with `lean: ultra`, planning also cuts requirements the phase goal does not justify and records each cut as an assumed key decision.

Flags: `--dry-run`, `--auto` (board quick-assess, spec, proposals, critique, design 7-pass review, security scan; BLOCKER halts), `--auto-refine`, `--skip-board`, `--skip-security`, `--security`, `--spec`, `--domain=`; GitHub phase issue sync.

## Build, review and ship

### /triad:auto

`/triad:auto [project goal | path to a spec] [--until N] [--estimate]`

Run the whole project hands-off: start (if needed), then plan, build and review every phase with no questions; resumes where it stopped.

The first run needs a goal or a spec path; `/triad:start` then takes its answers from them and records open choices as assumed decisions. Planning runs `/triad:plan N --auto`; builds and reviews call `build_phase` and `review_phase` directly, with every tool loaded once at the start and the next step taken from each result, which keeps the orchestrator's turns (and its share of the cost) down. After its review each phase is tested in the running app (`/triad:test`; a first run sets the tester up). Polish runs after a full-process review; a light phase relies on the review's minor-fix round. A second `/triad:auto` picks up where the last one stopped. `--estimate` plans the phases not yet planned, then shows the `estimate` tool's table (per phase: plan, build and review cost from the plan counts, the process and Opus plans, fitted to measured runs, with a range) and stops before any build. Every plan, build and review step records what it cost in the plugin store (the last 200, across projects); the estimate scales each rate by the median of measured over predicted on your past phases, pulled toward 1 while there are few and kept within 0.3x-3x, and says how many steps it used. Stops on a spending budget (`maxSpend`, `maxProjectSpend`), a planning BLOCKER, a build that fails twice, a review that ends ESCALATED or STALE, or no progress; never fixes code or overrides a review between steps. Ends with a report per phase and, unless the option `notify` is off, one push notification line (how far it got, why it stopped, the spend); `/triad:ship` is suggested, never run. Permissions are not loosened.

### /triad:build

`/triad:build [phase number] [--wave N] [--rerun] [--dry-run] [--just-harden | --just-document | --skip-frontend | --skip-backend] [--two-wave | --single-wave] [--skip-gates] [--skip-architecture] [--skip-security] [--auto]`

Execute a planned phase with the wave executor (one agent per plan, verification in code, a commit per plan); intent flags, two-wave mode and dry runs. Before the first plan it commits the project files and the phase's plans, with `.gitignore` lines added for the caches and build output of the languages the plans write (Python, Node, Rust, Go, Java).

Wave executor in mod code: one agent per plan at its persona's tier (haiku personas on triad-helper, opus personas with the opus model), plans of a wave in parallel unless they share files, verification commands run by the mod, a failed check caused by the environment gets one automatic remediation and retry (any other failure is recorded as a blocker), a SUMMARY.md per plan (failures too), STATE/ROADMAP after every plan and wave, Legion's commit messages. Resumes from the first plan without a successful summary.

Interrupted builds: each agent's answer is saved in `.triad/legion/answers/` before its plan is verified, and removed once the plan's SUMMARY is written. If the session restarts in between (a remote session stopped while it looked idle), the next `/triad:build` verifies and commits the saved answer without running the agent again, and `/triad status` names the plan under Interrupted build until then. While `build_phase` or `review_phase` runs, each progress line also goes into the transcript (and the status line), with a "still running" line every 5 minutes. Verification commands (each plan's, the review checks, polish's test and type checks, the two-wave test suite) run as a detached job under `.triad/run/` that a Haiku runner agent waits on with Bash, a few cheap turns per job, so a long suite never sits inside one silent tool call; if no runner can start, the call waits on the job itself.

Flags: intent flags validated in code (`--just-harden` ad-hoc team, `--just-document`, `--skip-frontend`, `--skip-backend` plan filters), natural-language routing, `--dry-run`, two-wave mode (Wave A build + analysis, architecture gate, Wave B execution + remediation, production verdict, manifests; `--skip-architecture` and `--skip-security` skip the architecture gate or the security pass). Two-wave mode switches on by itself for 4+ plans across service groups or with an analysis plan: one marked `wave_role: analysis`, or an architect, security or review plan that writes no code (only notes or reports). A phase where a build plan depends on an analysis plan stays single-wave.

### /triad:review

`/triad:review [phase number] [--panel | --classic] [--security | --just-security] [--dry-run] [--auto]`

Review a built phase: reviewer panel or classic, findings triaged in code, fixes routed to agents, up to 3 cycles.

Panel (2-4 reviewers by divisions touched, always one Testing) or classic; a small phase (at most `lightPlans` plans, default 2) with no mode asked for gets the light review (two reviewers, no multi-pass evaluators, at most two cycles); reports parsed and triaged in code (confidence ≥80 actioned, 50-79 deferred, <50 dropped; dedup by file and overlapping lines); must-fix findings (blocker/critical/major) routed to fix agents by file; re-review of changed files; stale-loop abort; up to `review.max_cycles`, then escalation, except that when the last cycle finds at most 3 new major findings and every earlier one is resolved, one closing round fixes them and re-checks only those (anything new it raises is deferred); after a pass, with `fixMinor` (default on), one fix round for the minor and medium-confidence findings, kept only if the verification commands still pass; NN-REVIEW.md, STATE, ROADMAP `[x]`. With `lean` on (default `full`), every reviewer must give a concrete failing case for each finding, treats a `shortcut:` comment that names its limit as a decision rather than a finding, and reports code that should not exist as category `lean`, severity minor (so the minor-fix round handles it, not another cycle).

Flags: `--security` / `--just-security` (scan in code, OWASP/STRIDE by the security persona, unresolved CRITICAL/HIGH block ship), `--dry-run`, domain reviews.

### /triad:test

`/triad:test [phase number | what to test] [--setup] [--report-only] [--repo NAME]`

Test the running app as a user would, in a real browser; failures are fixed and tested again, up to 3 rounds.

Triad starts the app from the current code (or deploys it and checks the commit the server reports), a tester agent uses it from the spec, and code computes PASS, FAIL or BLOCKED from what the browser harness recorded. Failures go to a coder with steps and evidence; checks run, the fix is committed, the app is restarted and tested again. Writes `NN-TEST.md` for a phase, or `.triad/test/<run>/report.md` for a task. `--report-only` fixes nothing. `--setup` works out the repo's `tester` settings and saves them once the app starts and every login works. See Tester in [`../triad/README.md`](../triad/README.md).

### /triad:missed

`/triad:missed <what you did, what happened, what should have happened> [--repo NAME]`

A bug got past Triad: reproduce it, write a failing regression test, fix it, log why it was missed.

In code around the agents: the bug must be seen in the running app (otherwise nothing changes and you are asked for more); the regression test must fail because of the bug before anything is fixed, and may touch test files only; the fix may not change that test; then the test, the project's tests and a retest in the app must pass, within 3 rounds. The bug, why it was missed and the test go into `.planning/MISSED.md`, in the same commit. A general tester rule may be proposed; it is added only after you say yes. Needs a working tree with no uncommitted changes.

### /triad:quick

`/triad:quick [--fix] <task description | #issue> [--auto]`

Run one small ad-hoc task with a single coder, outside the phase plan, optionally committed and reviewed.

One coder on a small ad-hoc task, optional commit and review. `--fix` is fix mode: a `#N` names a GitHub issue (read with `gh`); the fix is committed, reviewed once, and pushed on a `fix/` branch as a pull request; STATE.md and ROADMAP.md are not touched.

### /triad:audit

`/triad:audit [path] [--save]`

Read-only quality audit of a repo or folder, ranked, in plain English; changes nothing.

After Ponytail's `/ponytail-audit`. The orchestrator maps the scope (from `CODEBASE.md` when there is one) and splits it by area, never by topic, so no file is read twice: up to 40 source files is one area, larger scopes up to 3, riskiest first. One read-only Sonnet run per area (`engineering-senior-developer`, in parallel) looks for bugs, security and data-loss risks, what breaks at the expected load, risky code without a test, big slowdowns, and lean findings (delete, reuse, standard library, needless abstraction, merge, split). Every finding needs a concrete failing case. The orchestrator merges them into at most 20, numbered across Must fix, Should fix and Nice to have, each with What this is, Problem, Fix and If we skip it, then a verdict, the lines that could go, and what was not checked. `--save` writes `.planning/AUDIT.md` (or `AUDIT.md`).

### /triad:ui-debug

`/triad:ui-debug`

Check a UI change in a real browser and fix what it broke. A skill rather than a workflow command: Triad tells the agent that wrote a UI file to run it (option `uiDebug`), and you can run it yourself.

It lists the changed UI files and the routes they affect, then runs Triad's checker, `node <skill dir>/check.cjs`, with `--start "<dev command>" --url <url>`, `--url <url>` or `--static <dir>`, plus `--routes`, `--widths` (default `1280,390`), `--out` and `--steps <json>` (click, fill, press, wait, goto; a screenshot after each). The checker uses the project's Playwright, a global one, or one it installs once into `~/.cache/triad/ui`. For each route and width it records console errors, page errors and failed requests, saves screenshots, and flags layout faults and accessibility basics; it writes `report.json`, appends a line to `.triad/ui/runs.jsonl`, prints a summary, and exits 2 when it could not run. The agent reads the screenshots, fixes what the change caused, rechecks (about 3 rounds or 10 minutes at most), and lists earlier problems without fixing them. The result is one line, `ui: <routes> at 1280 and 390 => <n> fixed, <m> open`, or `ui: not run: <reason>` with what it checked instead. A coder that changed UI files must put that line in its reply, and a line that reports a check needs a checker run newer than the coder's last UI write; otherwise the reply is sent back once.

### /triad:polish

`/triad:polish [path | glob | --phase N] [--scope=changed|dependents|directory] [--dry-run] [--preview] [--save] [--auto]`

Behavior-preserving code polish: comments, simplification, readability, consistency, with a test and type-check safety net.

Scope (cap 50 files), test and type-check baseline, four passes, per-file revert on a regression, in code around the agents.

### /triad:ship

`/triad:ship [--phase N] [--dry-run] [--preview] [--canary] [--auto]`

Ship a reviewed phase: 6 pre-ship gates in code, ship report, PR or push, post-ship verification, optional canary.

Six pre-ship gates, a seventh in a repo with tester settings (the tester passed on this code; you may accept less, with a reason), and the ship report in code (an open blocker escalation fails a gate: list it with the `escalation` tool, action `list`, and once the user decides, record it with action `resolve`); PR, push or mark via `git`/`gh`, or, when the `gh` CLI is not installed or logged in, the PR through the session's GitHub MCP server (the one with `create_pull_request` and `list_pull_requests`; no labels or assignee that way); canary checks at 1, 5 and 15 minutes inside the call (never auto-rollback).

The verification commands and the test suite run as a detached job under `.triad/run/`, and a Haiku runner agent calls the job's wait script with Bash until it finishes; `check` then reads each command's exit code and output back. A suite of several minutes inside one silent tool call left a remote session with nothing in its transcript, and the session was stopped and restarted mid-ship; the runner's Bash calls keep the transcript moving. Passing results hold for the commit they ran on: `publish` and post-ship verification reuse them, and `publish` finds a PR it already opened instead of creating a second. Canary checks (1, 5 and 15 minutes after deploy) run the same way, inside the `canary` call.

## Decide and advise

### /triad:board

`/triad:board meet <topic> | review [--phase N]`

Board of directors — full deliberation and a binding vote on a proposal, or a quick assessment of the current phase.

Slate by registry score (max 2 per division); independent assessments, discussion rounds, a binding APPROVE/REJECT vote with one re-vote then ABSTAIN; the resolution formula (≥2/3 approved, majority with conditions, even tie escalated to the user) in code; `.planning/board/{date}-{slug}/` artifacts, a memory record and a commit. `review` is the assessment phase only.

### /triad:advise

`/triad:advise <topic> (e.g. architecture, UX, marketing, testing)`

Read-only expert consultation from one persona on a topic, with follow-ups and an optional memory record.

Persona picked by registry scoring; one read-only advisor; follow-ups; optional memory record.

## Domain workflows

### /triad:design

`/triad:design [system | research | review | audit] [name]`

Design workflow — design brief, aesthetic consultation, design system and UX research documents in .planning/designs/, three-lens design review and the post-build design audit.

Domain detection (MKT-/DSN- ids, `workflow_type`, `--domain`; keywords only hint), teams, wave patterns, document scaffolds (`.planning/designs/`, `.planning/campaigns/`), lifecycle status, completion checks and design grades in code; brief, consultation, documents and the three-lens / marketing reviews by personas.

### /triad:marketing

`/triad:marketing [campaign | review | status <state> | report] [name]`

Marketing workflow — campaign brief, campaign document with channel strategy and content calendar in .planning/campaigns/, cross-channel consistency and the marketing quality review.

Shares the domain machinery with `/triad:design` (above).

## Memory and tracking

### /triad:learn

`/triad:learn <lesson> | --recall <topic> | --list | --prune`

Record, recall, list or prune project learnings (.planning/memory/).

Memory lives in `.planning/memory/` with four-bracket decay: old entries are archived, never deleted. `/triad:plan` recalls it on the phase's topics, and `/triad:advise` can record a takeaway.

### /triad:retro

`/triad:retro [--phase N] [--milestone M] [--dry-run] [--preview] [--portfolio]`

Structured retrospective on a completed phase or milestone, saved to project memory.

Metrics in code; the retrospective is written by a persona and saved to project memory.

### /triad:milestone

`/triad:milestone`

Milestone dashboard, definition, completion summary and archiving.

Milestone status, completion and archiving, in code.

### /triad:portfolio

`/triad:portfolio [register | unregister [name]]`

Cross-project portfolio dashboard, dependencies, agent allocation and Studio Producer analysis.

The registry is `~/.claude/legion/portfolio.md`, shared with Legion; dependencies and allocation are computed in code.

## Personas

### /triad:agent

`/triad:agent [one-line description of the specialist]`

Create a custom persona for this project, validated and added to the roster.

Guided persona creation; the 8 validation checks run in code.

### /triad:roster

`/triad:roster gaps [--category=<cat>] [--validate-intents] [--output=<path>] | limit`

Roster gap analysis — production-role coverage, severity, intent teams and the agent limit.

`gaps` (the default) writes a report of uncovered production roles by severity, with the numbers computed in code and the impact prose added by the orchestrator; `limit` shows the roster against the agent limit.

## Mod subcommands

These run in mod code with no model call, so they cost nothing.

| Command | Does |
|---|---|
| `/triad` | Prints the agent tree, tokens and cost per tier, and the budgets. |
| `/triad pane` | Opens the same as a live pane that redraws as agents run. |
| `/triad status [--dry-run]` | Dashboard for a `.planning/` project: phase, progress, the next command to run, and the control mode. `--dry-run` prints the checks and planned actions as a dry-run report instead. |
| `/triad debt` | Lists every `shortcut:` comment (and Ponytail's older `ponytail:`) in the repo, by file, and tags the ones that name no point to revisit them `[no-trigger]`. `/triad status` shows the count; retro and milestone facts list the no-trigger ones. |
| `/triad repos` | Lists the session's repos (option `repos`) with each project's phase and validation summary. In a session with several repos, `/triad status`, `/triad validate` and `/triad debt` take `--repo NAME`, and so does every `/triad:*` command. |
| `/triad validate [--ci] [--fix]` | Schema and consistency checks of `.planning/`: plan frontmatter, STATE and ROADMAP agreement, persona names, settings and the authority matrix. Exit code 0 (pass), 1 (warnings) or 2 (failures); `--ci` prints only the summary line; `--fix` repairs what it safely can and lists the fixes. |

## Build authority

While an agent works a plan, every Edit and Write is checked against the plan's `files_modified` and `files_forbidden` under the project's control mode (see [control-modes.md](control-modes.md)). Surgical denies the write and the executor reverts unclaimed changes; guarded and autonomous warn and record an escalation; advisory logs. Progress goes to `.triad/legion.log`, and each agent's raw answer to `.triad/legion/`.
