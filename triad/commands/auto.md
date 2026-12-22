---
description: Run the whole project hands-off: start (if needed), then plan, build and review every phase with no questions; resumes where it stopped
argument-hint: "[project goal | path to a spec] [--until N] [--estimate]"
---
Run the Triad project in `.planning/` end to end, without the user. Arguments: $ARGUMENTS

This run is non-interactive. Never call AskUserQuestion and never stop to ask in plain text. Wherever a command you run says to ask the user, take the recommended option or the default it names, and say in one line which you took. Permissions are not loosened: a tool the session may not use still needs the user.

Keep the run lean; every turn of yours re-reads the whole conversation. Load tools once, call the workflow tools directly where this says so, decide the next step from the result in hand, and keep the text between steps to a line or two. The files in `.planning/` hold the detail.

1. Load every tool the run needs in one call: ToolSearch with query `select:mcp__triad__planning_status,mcp__triad__project_init,mcp__triad__persona_brief,mcp__triad__portfolio,mcp__triad__plan_write,mcp__triad__plan_check,mcp__triad__intent,mcp__triad__github,mcp__triad__build_phase,mcp__triad__review_phase,mcp__triad__polish,mcp__triad__estimate,mcp__triad__test_run,PushNotification` and max_results 14. The commands below each start by loading their tools: those are loaded already, so skip that step. Call `planning_status` once. Its Budget line (options `maxSpend` and `maxProjectSpend`) and its Process line (light or full per phase) apply to the whole run.
2. No project yet:
   - With no goal in the arguments, tell the user `/triad:auto` needs a goal or a spec path the first time, and stop.
   - Otherwise run the Skill tool with skill `triad:start` and, as its arguments, the goal followed by: "Autonomous run: take every answer from this goal and the files it names; ask nothing. Where they leave a choice open, pick the simplest option that meets the goal and record it under Key Decisions as assumed. Skip the phase review with the user." Read a spec path the goal names before drafting phases.
   A project already exists: ignore the goal (say so if one was given) and resume from the phase `planning_status` names.
3. `--estimate`: plan every phase that is not planned yet (step 4's plan step, nothing else), then call `estimate` and show its table, and stop. Nothing is built.
4. Loop over the phases, one step at a time, taking the next step from the result you just got:
   - not planned: Skill `triad:plan` with `N --auto`. Then build.
   - planned, not built (or a build stopped part way): call `build_phase` with the phase directly (no Skill). "Two-wave mode" with a Wave A report: call `build_phase` with `stage: "B"` unless the report has a blocker escalation or a CRITICAL finding (then stop). All plans succeeded: review.
   - built: call `review_phase` with the phase directly (no `mode`). If `.planning/designs/` or `.planning/campaigns/` exists, run Skill `triad:review` with `N --auto` instead, for the domain review. PASSED on a full-process phase: run Skill `triad:polish` with `--phase N --auto`. A light-process phase skips polish (the review fixed its minor findings).
   - review passed (and polished): test it. Call `test_run` action `run` with the phase. If it is BLOCKED only because the tester is not set up, follow the Set up part of `/triad:test` once (Skill `triad:test` with `--setup`), then run it again; if setup cannot work, note the phase as not tested and go on. A PASS, or a repo whose tester is off, counts as tested.
   - tested: the next phase; after the last phase (or phase N of `--until N`), go to step 6.
   Call `planning_status` again only when a result leaves the position unclear. After a session restart (a `build_phase` or `review_phase` call that never returned), call the same tool again; it resumes, and reuses answers agents gave before the restart.
5. Stop early, and go to step 6, when:
   - a result says a spending budget is reached (`spending budget is reached`), or `planning_status`'s Budget line says reached;
   - planning halts on a BLOCKER (a critical security finding, a Blocking spec question, REWORK after the refine cap);
   - a build fails twice: call `build_phase` once more after the first failure (it resumes from the failed plan), and stop if it fails again;
   - a review ends ESCALATED or STALE LOOP ABORTED;
   - `test_run` ends FAIL, or BLOCKED for a reason other than a missing setup;
   - the same step returns the same position twice in a row (no progress).
   Never fix code yourself between steps, override a review result, or skip a failing check.
6. Report: each phase with its result (planned, built, review passed, the tester's verdict, or where it stopped and why), what the test reports say needs the user's eyes, the decisions taken as defaults, what is left with the exact command to continue (`/triad:auto` again resumes), and the spend (`/triad` shows it). When every phase passed, suggest `/triad:ship`; do not run it.
7. Last, if `PushNotification` loaded and the option `notify` is not off (`planning_status` says), call it with `status: "proactive"` and one line under 200 characters: the project, how far it got, why it stopped, and the spend, for example "triad: 2 of 3 phases done, stopped: review escalated on phase 3, $1.40 spent". Skip it after `--estimate`.
