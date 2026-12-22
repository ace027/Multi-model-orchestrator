---
description: Test the running app as a user would, in a real browser; failures are fixed and tested again, up to 3 rounds
argument-hint: "[phase number | what to test] [--setup] [--report-only] [--repo NAME]"
---
Test an app with Triad's tester. Arguments: $ARGUMENTS

Load the tool: ToolSearch with query `select:mcp__triad__test_run`. `--repo NAME` goes to it as `repo`.

**Set up** (`--setup`, or the run reports BLOCKED because the tester is not set up). Settings live in the app's own root `settings.json`, under `tester`.
1. Find out how the app runs on a developer's machine: README, package.json scripts, Makefile, docker-compose files, `scripts/`, e2e scripts, `.env.example`. Prefer a throwaway stack the project already has for its end-to-end tests. Look for a development login and seed data; note the health URL and where the server logs.
2. Write the settings:
   - `setup`: a command run before every start (install, build, a fresh database, migrations, seed data). It must make its own test database, never use one that holds real data.
   - `start`: a command that serves this checkout and stays in the foreground, or that ends once detached services are up (then give `stop`). Several processes: put them in a script. Or `deploy`: a command that puts this commit on a dev server; then `version` is required, a command that prints the commit the server is running.
   - `url`, and `ready` (a health path or URL). `kind`: `web`, or `api` for a service with no web UI.
   - `logs`: log files besides the app's own output. `logins`: per role, `{"steps": [...]}` of `{"goto": "/login"}`, `{"fill": ["label:Email", "tech@example.com"]}`, `{"click": "button:Sign in"}`, `{"press": "Enter"}`, `{"see": "text:Dashboard"}`; one per role the app has.
   - `with`: other repos of this session that must run too (each with its own `tester` block). `regression`: how to run one regression test. `devUrl`: the shared dev server, for the report. `allowHosts`: test hosts outside this machine. `notes`: what a tester must know.
   - Secrets are never written there: use `$NAME`, set in the environment or in `.triad/tester.env` (ignored by git). Name the ones the user must set. Never point any of it at production, and switch off real email and payments.
3. Call `test_run` action `setup` with it as `config`. It starts the app, signs in as every role, and saves the settings only when that works. Correct and repeat, at most 4 times; then show the user what is in the way. A library or a repo with nothing to run: `config: false`.

**Run**
1. A phase number, or nothing: call `test_run` action `run` with the phase (left out: the current one). Anything else is a task: pass what the user asked for in their words as `task`, and `criteria`, one outcome the user would see each. `--report-only`: `fix: false`.
   The call starts the app, tests it, sends failures to a coder, tests again (at most 3 rounds) and stops the app. It blocks until done; progress is in `.triad/legion.log`.
2. BLOCKED means nothing is known to work: never report it as a pass. If the cause is in the settings or the environment (a missing variable, a port in use), correct it and run once more; otherwise show it.
3. Report briefly: the verdict; the dev link line as the report gives it; what was tested; what still fails, with its steps; and what needs the user's eyes. Look at the final screenshots, and if SendUserFile is available send the 1 to 4 that show the feature best (and one for each open failure).
Do not fix leftovers yourself or test again after the third round: show them and let the user decide.
