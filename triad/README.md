# triad

Triad is a Claude Code plugin that splits development work across three model tiers to spend fewer tokens:

- **Orchestrator (Opus):** the main session. It decomposes the work, makes design decisions, reviews diffs and decides retries.
- **Coders (Sonnet, option `coderModel`):** `triad:triad-coder` agents. Each implements one well-scoped task in a fresh context.
- **Opus coders:** `triad:triad-opus-coder` agents, for open-ended pieces (a game AI, an architecture, tuning, visual polish). They share the coder cap and report format.
- **Tester (Sonnet, option `testerModel`):** the `triad:triad-tester` agent. It uses the running app in a browser, from the spec, and only reports (see Tester). Triad's tools start it, never the orchestrator directly.
- **Helpers (Haiku):** `triad:triad-helper` agents. They do menial work: search, running tests and summarizing failures, log triage, formatting, docs lookup and boilerplate. They make no design decisions.

The orchestrator spawns coders and helpers directly; a Haiku job needs no Sonnet agent in between. Coders reach Haiku through the `delegate_menial` tool. Helpers never spawn. The plugin's hooks enforce all of this; they don't just ask the model to follow it.

It also carries a port of the Legion workflow (plan, build, review, ship, and the rest), working on Legion's `.planning/` layout as is.

## Install

Requires Claude Code 2.1.287 or later.

From the marketplace in this repository:

```
/plugin install triad --marketplace ace027/Multi-model-orchestrator
```

Or from a checkout:

```
claude --model opus --plugin-dir ./triad
```

Run the main session on Opus: the orchestrator is the main loop, and the hooks set the coders' and helpers' models themselves.

## Use

Work as usual. The orchestrator hands implementation tasks to coders and menial jobs to helpers when that is cheaper than doing them itself; on small tasks it often does the work alone.

To watch what it spends:

- `/triad` prints the agent tree (each agent's tier, status, requests, tokens and cost), the totals per tier, and the budgets.
- `/triad pane` opens the same as a live pane that redraws as agents run. Set `openPane` to open it at the start of every session.
- `.triad/ledger.json` in the project holds the full ledger. The `.triad/` folder has its own `.gitignore`.

For a structured project, use the Legion workflow:

| Command | Does |
|---|---|
| `/triad:explore`, `/triad:start` | Research an idea; start a project (`PROJECT.md`, `ROADMAP.md`, `STATE.md` in `.planning/`). |
| `/triad:spec`, `/triad:plan` | Spec a phase; decompose it into wave-ordered plans with a critique. |
| `/triad:build`, `/triad:review`, `/triad:ship` | Execute the plans, review the result and fix findings, ship it behind six gates. |
| `/triad:test` | Use the running app as a user would, in a real browser; send failures back and test again. `--setup` teaches Triad how an app starts (see Tester). |
| `/triad:missed` | A bug got past Triad: reproduce it, add a test that fails because of it, fix it, log why it was missed (see Tester). |
| `/triad:auto` | The whole project hands-off: start if needed, then plan, build and review each phase with no questions. Run it again to resume. `--estimate` plans every phase and shows the expected cost per phase without building; the rates scale to what your own past steps cost. Pair it with `maxProjectSpend`. Sends a push notification when it finishes or stops (option `notify`). |
| `/triad:quick` | One small task outside the plan. |
| `/triad:audit` | A read-only audit of the repo or a folder: bugs, security, scale, missing tests, speed and what to delete, ranked in plain English. |
| `/triad:ui-debug` | Check a UI change in a real browser (see UI debugging). Triad runs it on its own after UI files change. |
| `/triad status`, `/triad validate`, `/triad debt` | Where the project is and what to run next; schema checks; the `shortcut:` comments in the code. No model calls. |

[`../docs/commands.md`](../docs/commands.md) lists all 24 commands with their arguments. [`../docs/control-modes.md`](../docs/control-modes.md) explains how much freedom agents get during a build.

### Legion projects

Triad reads and writes Legion's `.planning/` layout without migration: `PROJECT.md`, `ROADMAP.md`, `STATE.md`, `phases/NN-slug/` with its `CONTEXT`, `PLAN`, `SUMMARY` and `REVIEW` files, and Legion's root `settings.json`. Older forms (both STATE field styles, legacy plan frontmatter, `<verify><automated>` task checks) are read as they are. Existing projects keep their `commit_prefix`; new ones get `triad`. `PARITY.md` at the repository root maps every Legion feature to its Triad equivalent. The Legion material Triad derives from, and its MIT notice, are in `LEGION-NOTICE.md`.

## Several repos

One session can work on several repos that each have their own `.planning/` project, for example an API backend and the app that calls it. Name the other repos in the option `repos`, as `name=path` entries relative to the start directory (`rmm=../RMM`), or set it to `auto` to add every sibling folder that has a `.planning/` project. The session's start directory is always the first repo and the default.

- **Planning.** Every workflow tool takes a `repo`, and every `/triad:*` command takes `--repo NAME` (`/triad:build 2 --repo rmm`). The command runs on that repo's project. Its plans, STATE, commits and verification commands all stay in that repo. Agents working one of its plans start in that repo.
- **Writes.** An Edit or Write is checked against the directory mappings and authority log of the repo the file is in. A plan agent's writes are checked against its own plan, so a plan in one repo cannot quietly edit the other.
- **Spend.** Spend is charged to the repo the last workflow tool worked on. Each repo's `SPEND.json` gets that repo's share of the session. `maxProjectSpend` applies to each repo on its own.
- **Codebase maps.** Each repo has its own map: `/triad:map --repo rmm`. `/triad:map --query <terms> --repo all` searches every repo's map at once.
- **Integration report.** `/triad:map --bridge rmm` (run from the PSA) matches, in code, the HTTP calls the PSA makes against the routes and OpenAPI paths the RMM serves. It writes `.planning/codebase/integration-rmm.md` listing endpoints missing on the RMM, method mismatches, RMM endpoints the PSA never calls, and the matched calls, each with file and line. `/triad:plan` reads it, so the gaps can be planned as phases. It can't see a URL built somewhere else and passed in as a variable.
- **`/triad repos`** lists the repos with each project's phase and validation summary. `/triad status --repo NAME` and `/triad validate --repo NAME` show one repo.

Work that spans repos goes best contract-first. Write the API spec or shared types in the repo that serves them, then plan each side in its own project and build the serving side first. In a cloud session, add both repos to the session; they are cloned side by side. Locally, give Claude Code access to the other folder too (`--add-dir ../RMM` or `/add-dir`).

## Lean

The option `lean` (default `full`) adds rules adapted from [Ponytail](https://github.com/DietrichGebert/ponytail) for the smallest complete change:

- **Coders** (and the orchestrator when it codes) take the first option that fully works: skip what nobody asked for, then reuse what the codebase has, then the standard library, then an installed dependency, before writing new code. They never cut validation, error handling, security, accessibility or anything the brief asks for. New non-trivial logic gets one small test. A known limit is marked in the code: `shortcut: <the limit>, <when to upgrade>`. A coder's report may end with a `skipped:` line: what it chose not to build or check.
- **Reviewers** must give a concrete failing case for every finding, treat a `shortcut:` comment as a decision, and report code that should not exist as a minor `lean` finding.
- **`/triad debt`** lists the `shortcut:` comments and flags the ones that never say when to upgrade; retros and milestone summaries list those.

`lite` only builds what was asked and names smaller options; `ultra` also cuts, while planning, the scope a phase goal does not justify (recorded as assumed decisions); `off` turns the rules off. Helpers and read-only reviewers' work is unchanged. The material taken from Ponytail and its MIT notice are in `PONYTAIL-NOTICE.md`.

## UI debugging

The option `uiDebug` (default on) makes every UI change get checked in a browser before it counts as done, in any app Triad works on:

- **The skill** `triad:ui-debug` runs a checker that ships with Triad (`skills/ui-debug/check.cjs`). It drives Chromium with Playwright (the project's own copy, a global one, or one installed once into `~/.cache/triad/ui`, never into the project), starts the app or serves its files, and loads the routes the change affects at 1280 and 390 px wide. For each it records console errors, page errors, failed requests and screenshots, flags layout faults (horizontal overflow, overlapping or off-screen controls, clipped text, broken images) and accessibility basics (unnamed buttons and inputs, missing `alt`, unlabeled fields, low contrast), and runs scripted clicks, fills and key presses with a screenshot after each. It writes `.triad/ui/<name>/report.json` and logs every run in `.triad/ui/runs.jsonl`. The agent then looks at the screenshots and fixes what its change broke within about 3 rounds; problems that were there before are listed, not fixed. A UI that cannot run in the environment (native mobile, desktop) gets its build and UI tests instead, and the report says what was not checked.
- **When it runs:** Triad watches writes. When the orchestrator, a coder or a workflow agent writes a UI file (markup, styles, component and template formats, Android layouts, and code under folders such as `components/`, `pages/`, `screens/`; not tests, stories or build output), the writer is told to run the skill. This covers files written with Write or Edit and, in a git repository, files a Bash command changes (a script, `sed`, a generator): Triad compares git's changed and untracked UI files, with their modification times and sizes, before and after each Bash call. It is told again after a later UI write.
- **Coders report it.** A coder that changed UI files must end its reply with a `ui:` line saying what the check covered and found, or `ui: not run: <reason>`. A reply without one, or whose `ui:` line reports a check when `runs.jsonl` has no run newer than the coder's last UI write, is sent back once. Coders have the Skill tool for this skill only. Helpers are not asked.
- **Cost:** on the `touch` bench task (touch controls for a page with a phone layout bug) the check added about $0.01 a run (4%) and 10 s, and raised the pass rate from 2/4 to 4/4 ([`../docs/results.md`](../docs/results.md)). Turn it off with `uiDebug: false`.

## Tester

The option `tester` (default on) has someone use the app before you do. It works in a repo whose root `settings.json` has a `tester` block; `/triad:test --setup` works the block out, checks it by starting the app and signing in, and saves it. `/triad:auto` does that by itself the first time. A repo with nothing to run gets `"tester": false`.

- **When:** after a review passes (`/triad:review`, `/triad:auto`), after a `/triad:quick` task, with `/triad:test`, and, for work outside those commands, through one reminder per prompt when app code changed and nobody used the app.
- **Which build:** Triad starts the app itself from the current code, every round, and refuses when something else already answers at its address. With `deploy` (a dev server elsewhere), the server must report the commit it runs, and that must be the one just built.
- **What it does:** the tester works from the spec and its acceptance criteria. Diffs, history and the coder's and reviewers' reports are closed to it, and it can write nothing but its own scripts. It covers the main flow, empty states, bad input, phone width, wrong permissions, and refresh and back. A harness (`tester/browse.cjs`, Playwright) records each check, console and script errors, failed requests, server log errors and screenshots.
- **The verdict is computed:** PASS needs a recorded passing check for every criterion (or a stated reason it cannot be tested, which is listed for you). A failed check, an uncaught script error or a 5xx answer is a FAIL whatever the tester says. An app that does not start, or a test that did not happen, is BLOCKED, never a pass.
- **Failures** go to a coder with the steps and evidence; the project's checks run again, the fix is committed, and the app is restarted and tested again: at most 3 rounds, then you see what still fails.
- **The report** (`NN-TEST.md` in the phase folder) has the dev link, what was tested, what still fails and what needs your eyes. Screenshots stay in `.triad/test/`, which git ignores. When the app ran inside the session (a cloud session, for example) there is no link to open, and the report says so.
- **Shipping:** with tester settings, `/triad:ship` also needs a PASS on the code being shipped. You can accept less, with a reason that goes into the ship report.

```json
"tester": {
  "setup": "./scripts/test-db.sh && npm ci",
  "start": "./scripts/test-app.sh",
  "url": "http://localhost:5174", "ready": "/healthz",
  "logs": ["logs/api.log"],
  "logins": { "tech": { "steps": [{ "goto": "/login" }, { "fill": ["label:Email", "tech@example.com"] }, { "fill": ["label:Password", "$TEST_TECH_PASSWORD"] }, { "click": "button:Sign in" }, { "see": "text:Dashboard" }] } },
  "with": ["rmm"], "notes": "Email is off in this stack."
}
```

Other keys: `stop`, `deploy` and `version`, `allowHosts` (test hosts outside this machine; anything else is out of reach for the browser), `kind: "api"` for a service with no screens, `readyMinutes`, `regression` and `devUrl`. `with` starts other repos of the session first, each with its own block. Secrets are refused in the file: write `$NAME` and set it in the environment, or in `.triad/tester.env`, which git ignores (a cloud session starts without that file, so use the environment there). Use a throwaway stack with its own data, never production; sending real email and a real Microsoft sign-in stay on your list.

**When a bug still gets through**, run `/triad:missed <what happened>`. Triad reproduces it in the running app, gets a regression test that fails because of it, has it fixed until that test, the project's tests and a retest in the app pass, and logs the bug, why it was missed and the test in `.planning/MISSED.md`. If other apps could have the same kind of bug it proposes one general rule; only your yes to the question adds it, to `.planning/TESTER-RULES.md`. The tester reads the app's log, the rules of every repo in the session, and the plugin's own `tester/RULES.md` on every run; a rule reaches all your apps when it is added to that last file. There are at most 20 rules, one line each, and near-duplicates are refused.

**Cost:** each test is one agent run on `testerModel` plus the time the app takes to start; each fix round adds a coder run. It has not been measured yet. Turn it off with `tester: false`.

## Cost

What a run costs depends mostly on how much code it writes and how many phases the project has. These were measured with `bench/` (details and scripts in [`../docs/results.md`](../docs/results.md)):

| Work | Triad | Opus alone |
|---|---|---|
| A small task in a normal session (CSV import, refund logic) | $0.21–0.37 | $0.21–0.42 |
| A browser game in a normal session (Pac-Man) | $0.82–1.10 | $1.14–1.15 |
| `/triad:auto` on a one-phase CLI tool (light process) | $0.66 | n/a |
| The full workflow (start, plan, build, review) on a three-phase game (Tron) | $6.0–6.7 | $12.1 with every agent on Opus |

- **Normal sessions** cost about the same as Opus alone, or less, for the same graded result. On small tasks the orchestrator does the work itself.
- **The workflow** adds planning and review on top of the code. On the Tron game the planning and review steps cost more than the builds. The tiers save most in the builds, where Sonnet writes the code: about half the cost of the same workflow on Opus.
- **Open-ended quality** (a game AI's strength, visual polish) is where Sonnet falls short. `/triad:plan` marks such plans `model: opus`, so the build runs them on the Opus coder.

To keep it in check:

- `/triad:auto --estimate` plans every phase and prints the expected cost per phase before anything is built. Its rates scale to what your own past steps cost.
- `maxSpend` (per session) and `maxProjectSpend` (across sessions) stop new agents and workflow steps at a dollar limit, with a notice at 80%.
- `lightPlans` sends small phases through the light process (two reviewers, no board, two review cycles plus a closing round).
- `lean` (default `full`) keeps the code small: on the bench it cut cost by 21-26% on small tasks with every check still passing (`docs/results.md`).
- `coderMinutes` tells a coder to wrap up after that many minutes, so a tuning loop can't run on.
- `/triad` and the pane show the spend per agent and per tier as it happens.

## Options

Set them in `/plugin` settings, or for a headless run with `--settings '{"pluginConfigs":{"triad@inline":{"options":{...}}}}'` (the key is `triad@inline` with `--plugin-dir`, `triad@multi-model-orchestrator` when installed from the marketplace).

| Option | Default | Does |
|---|---|---|
| `maxDepth` | 2 | Spawns deeper than this below the orchestrator are refused. |
| `maxCoders` | 4 | Coders running at once. |
| `maxHelpers` | 6 | Helpers running at once. |
| `maxRetries` | 1 | Times a reply that breaks the return schema is sent back before it is passed through. |
| `strictMenu` | true | Offer and allow only Triad agent types; other types would bypass the tiers. |
| `compress` | true | Save long Bash and Grep output (and log-like files read) to `.triad/out/` and give the agent its error lines plus a Haiku summary. |
| `compressThreshold` | 4000 | Output longer than this many tokens is compressed. |
| `deferTools` | true | Load only the tools the tiers use every turn; the rest stay reachable through ToolSearch. |
| `haikuCeiling` | 95000 | A helper whose next request is projected above this many tokens is stopped and returns `partial`. Keep it under 100,000, where Haiku's higher rate starts. |
| `haikuWrapAt` | 80000 | At this prompt size a helper is told to finish. |
| `coderMinutes` | 20 | After this long a coder is told to stop tuning, check its work and report (0: off). |
| `allOpus` | false | Comparison baseline: every agent runs on Opus (and the Haiku ceiling is off). |
| `coderModel` | sonnet | The model tier of `triad:triad-coder`: `sonnet` or `opus`. Reviewers and other personas on the Sonnet tier run on this agent too, so they follow it. The tester and helpers do not. |
| `maxSpend` | 0 | Spending budget per session, in USD (0: none). At 80% a notice; at the limit running agents are told to wrap up, and new agents and workflow steps are refused until it is raised. |
| `maxProjectSpend` | 0 | The same budget across every session on the project, in USD (0: none). Each session's spend is kept in `.planning/SPEND.json`, written as each workflow step starts and committed with it, so a resumed `/triad:auto` or a fresh clone still counts it (all but the last few turns of each session). |
| `lightPlans` | 2 | A phase with at most this many plans runs the light process: planning skips the board, spec, proposals, persona table and security and design passes, and review uses two reviewers for two cycles (plus a closing round when the last cycle only raised a few new findings). 0: always the full process. |
| `fixMinor` | true | After a review passes, one coder round fixes its minor and medium-confidence findings; the checks run again and the round is undone if one fails. |
| `notify` | true | When `/triad:auto` finishes or stops, send one push notification line: how far it got, why it stopped, the spend. Needs push notifications on in Claude Code. |
| `uiDebug` | true | Agents that change UI files run the `triad:ui-debug` browser check; coders report it in a `ui:` line (see UI debugging). |
| `tester` | true | Use the running app in a browser before work counts as done, in repos with a `tester` block in `settings.json` (see Tester). |
| `testerModel` | sonnet | The tester's model tier: `haiku`, `sonnet` or `opus`. |
| `lean` | full | The smallest complete change (see Lean): `off`, `lite`, `full` or `ultra`. |
| `pushOnShip` | true | In a Legion project, commits stay local until `/triad:ship` (or `/triad:quick`) pushes the branch and opens the PR, so CI runs once per shipped phase. Other pushes and PR changes, from Bash or GitHub tools, are refused unless you ask for one in your own message; agents never push. A stop check that asks for unpushed commits to be pushed (a cloud session's) no longer blocks: the commits are backed up to `refs/triad-wip/<branch>` on origin, a ref outside the branches that starts no CI run. |
| `autoMap` | true | Before planning (`/triad:plan`, `/triad:quick`, `/triad:spec`, `/triad:auto`, and in `/triad:auto` after each build), a codebase map whose source changed or that is over 30 days old has its data sections rebuilt in code, with no model call. Narrative sections are kept; a map kept in git is committed again. |
| `repos` | (empty) | Other repos this session works on, each with its own `.planning/` project: `name=path` entries, comma separated, or `auto` (see Several repos). |
| `openPane` | false | Open the Triad pane at session start. A pane opened this way seats from 144 terminal columns; `/triad pane` opens it at any width. |

A helper brief over 40k tokens is refused at spawn: give the job to a coder, or split it.

## How it works

| Hook | Does |
|---|---|
| `session.start` | Registers `delegate_menial` and `/triad`, loads this session's ledger from `$.store`; with `openPane`, opens the Triad pane. |
| `prompt.section` `communication` | Adds the orchestrator guidance (byte-stable, for caching) to the main loop only; a `prompt.context` block would also reach every subagent. |
| `tool.describe` | With `deferTools`, defers engine tools the tiers do not use every turn (in a clean environment: ListAgents, ReportFindings, ScheduleWakeup, Workflow); they stay reachable through ToolSearch. |
| `agent.offer` | Offers only Triad's agent types (with `strictMenu`). |
| `agent.spawn` | Forces the tier's model (coder `coderModel`, Opus coder Opus, helper Haiku; every agent Opus with `allOpus`) and `background: false`; refuses other agent types, spawns deeper than `maxDepth`, and spawns over the concurrency caps. Records the tree. |
| `tool.call` `Agent` | Checks the reply against the return schema and sends a non-conforming reply back once (`maxRetries`), naming the agent id for SendMessage. |
| `tool.call` `delegate_menial` | Coders only. Pre-flight size check (40k tokens), spawns a Haiku helper with the files it may write, waits for its answer in a child process (the hook budget does not count that wait), checks the schema, asks once for a resend. |
| `tool.call` `Bash`/`Grep`/`Read` | With `compress`, output over `compressThreshold` tokens (Read: log-like files only) is saved to `.triad/out/` and replaced by its error lines, verbatim, plus a Haiku summary (chunked at 60k tokens, merged). A failed Bash call keeps its failure. A helper whose next request would pass its ceiling gets a pointer to the saved output instead of the output. |
| `turn.step` (helpers) | Haiku ceiling. Before each helper request, projects its prompt: the previous request's exact size plus the conversation's growth at 2.5 chars a token (errs high), plus a margin. At `haikuWrapAt` (80k) the helper is told to finish; when the projection passes `haikuCeiling` (95k) the hook answers the step itself with a `status: partial` reply (done and left, from a Haiku one-shot over the transcript's tail, plus the files it wrote), so the request is never sent. Coders and the orchestrator are never stopped; a coder that has worked `coderMinutes` gets one note to wrap up and report. |
| `tool.call` `Edit`/`Write`/... | A helper may write only the files its brief names (`Writable files:` line, or the paths in the brief). |
| `tool.check` `Bash` | While a runner job is running (long verification commands run detached under `.triad/run/`), its wait script is allowed without asking; a runner agent may run nothing else. |
| `turn.step`, `turn.complete`, `session.measure` | Feed the ledger: per request usage by agent and tier, priced per tier, including Haiku's over-100k rate (cache reads and writes count toward the line). |
| `command.run` `/triad` | Prints the tree, tokens and cost per tier, and budgets. `/triad pane` opens the same as a live pane. |
| `ui.render` `Pane` `triad` | The Triad pane: the agent tree (role, tier, status, requests, tokens, cost per agent), spend per tier and in total, the session's measured cost once known, and running coders and helpers against their caps. It redraws on every spawn, request and finished turn, from a view the hooks keep in `$.state`. Under 60 columns each row shows cost only. |

The ledger prices every request per tier, including Haiku's rate above 100k prompt tokens (cache reads and writes count toward that line), and one-hour cache writes where a request reports them. It counts the plugin's own Haiku one-shots under `compressor`; the CLI's cost report leaves those out. It is kept in `$.store` (`ledger:<session id>`) and in `.triad/ledger.json`.

[`../docs/results.md`](../docs/results.md) has the measurements from each build phase: the ledger against the CLI's billing, the token savings from compression and deferral, the Haiku ceiling, and the Legion workflow runs.

## Development

`claude plugin test triad` runs the test suites; [`../CONTRIBUTING.md`](../CONTRIBUTING.md) has the other checks and the conventions. The test kit drops `agentId` from a plugin's own `$.agent.spawn`, so the `delegate_menial` round trip is covered by the live run in `bench/run_accept.sh` instead.

Version 1.6.0.
