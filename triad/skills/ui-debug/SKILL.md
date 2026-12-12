---
name: ui-debug
description: Check a UI change in a real browser before calling it done. Run after any change to markup, styles, components, screens or layouts, in any app: load the changed screens at desktop and phone widths, read console errors, look at screenshots, check layout and accessibility, and fix what the change broke.
---
# UI debug

Check the UI you just changed the way a user would meet it, fix what your change broke, and report what you checked. Spend at most about 3 fix rounds or 10 minutes; then report what is still open.

The checker is `check.cjs` in this skill's base directory (the path shown above as "Base directory for this skill"). Below, `CHECK` stands for `node <that directory>/check.cjs`. It drives Chromium with Playwright: the project's own copy if it has one, else a global one, else one it installs once into `~/.cache/triad/ui` (never into the project). Every run is logged in `.triad/ui/runs.jsonl`, and Triad's hooks read that log: a coder's `ui:` line that reports a check counts only if the checker loaded the app after the coder's last UI change, and `ui: not run` counts only if the checker was tried.

## 1. Scope

- List the UI files changed: `git status --porcelain` and `git diff --name-only HEAD`, keeping markup, styles, components, screens and layouts.
- Name the routes or pages they affect (a component: where it is rendered; a stylesheet: the pages that load it). Check those, not the whole app.

## 2. Run the checker

Pick how the app is served, in this order, and run from the project root:

- A dev or preview script in `package.json` (`dev`, `start`, `preview`, `serve`, `storybook`) or the framework's own command: `CHECK --start "npm run dev -- --port 4173" --url http://127.0.0.1:4173 --routes /,/settings`. The checker starts it, waits for the URL (up to 90 s), and stops it after; its output is in `<out>/server.log`.
- Already running: `CHECK --url http://127.0.0.1:3000 --routes /`.
- Static files (an `index.html`, a build folder): `CHECK --static . --routes /index.html`.

Options: `--widths 1280,390` (the default), `--out .triad/ui/<name>` (default `.triad/ui/check`), and `--steps steps.json` to exercise what changed after each route loads, with a screenshot after every step:

```json
{ "/": [ {"click": "#open-menu"}, {"fill": ["#email", "not-an-email"]}, {"press": "Enter"}, {"press": "Tab"}, {"wait": 300} ] }
```

Put the steps file under `.triad/ui/`. Steps should click the new or changed controls, fill changed forms (a valid and an invalid value), open menus and dialogs, and Tab to the changed controls (the report records what took focus and whether it shows a focus ring).

For each route and width the checker records console errors and warnings, page errors, failed requests, the page wider than the viewport, controls off screen or covered, clipped text, broken images, unnamed controls, images without `alt`, unlabeled fields and low-contrast text. It prints a summary, writes `<out>/report.json`, and saves screenshots as `<out>/<route>-<width>.png`. Exit 2 means it could not run; the summary says why.

A native or desktop UI (iOS, Android, Electron, a TUI) that the checker cannot load: record that with `CHECK --reason "<why>"`, build it, run its UI or snapshot tests if it has them, and report `ui: not run: <reason>` with what you checked instead. Triad accepts a `not run` line only when the checker was tried (a run that failed, or `--reason`), so try it before saying it cannot run.

## 3. Look

Open the screenshots (Read the PNG files) and look at them: does the change look as intended at both widths, with nothing overlapping, misaligned, unstyled or missing? The checker finds faults a script can see; only looking finds a wrong colour, a broken layout that still fits, or a missing element.

## 4. Fix and recheck

- Fix what your change caused, then run the checker again. Do not restyle or refactor beyond the change.
- Problems that were there before your change: do not fix them; list them in the report.
- Run it once more after your last UI edit: the hook only counts a run newer than your last change.

## 5. Report

Give one line, which a Triad coder puts in its reply as `ui:`:

```
ui: <routes> at 1280 and 390 => <n> fixed, <m> open (<the open ones, briefly>); report in .triad/ui/<name>/report.json
```

or `ui: not run: <reason>` when the UI could not be run, with what you checked instead (build, UI tests).
