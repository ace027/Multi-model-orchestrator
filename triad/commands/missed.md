---
description: A bug got past Triad: reproduce it, write a failing regression test, fix it, log why it was missed
argument-hint: "<what you did, what happened, what should have happened> [--repo NAME]"
---
A bug Triad missed: $ARGUMENTS

1. With no description, ask the user what they did, what happened and what should have happened, and stop.
2. Load the tool: ToolSearch with query `select:mcp__triad__missed`. Call it with action `run` and `bug`: the user's words, unchanged, plus only facts they gave in this conversation (page, account, data). Pass `--repo NAME` as `repo`; with several repos and none named, pick the one with the screen or endpoint the user describes.
   It reproduces the bug in the running app, gets a regression test that fails because of it, has it fixed (at most 3 rounds), runs the project's tests, tests again in the app, logs it in `.planning/MISSED.md` and commits. It blocks until done; progress is in `.triad/legion.log`.
3. What came back:
   - FIXED: report the cause of the miss, the regression test and its command, and the commit.
   - NOT REPRODUCED: show what was tried and ask for what is missing (exact steps, account, data, browser, or whether it only happens on the dev server). Never fix a bug that was not seen.
   - BLOCKED: show the reason. If the tester is not set up, run `/triad:test --setup` first, then call this again.
   - Stopped or STILL FAILING: show what is left. Do not carry on by yourself.
4. A PROPOSED RULE: ask with AskUserQuestion. The question quotes the rule word for word, for example `Add this tester rule for all your apps? "<rule>"`; the options are "Add the rule" and "Skip". If the user words it differently, ask again with their wording. Only on "Add the rule", call `missed` action `rule` with it. Then say that it works in this session's repos now, and offer the line for `triad/tester/RULES.md` in the Triad plugin repo as a small pull request, which gives it to every app. Open that only if the user agrees.
