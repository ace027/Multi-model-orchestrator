---
name: ui-debug
description: Check a UI change in a real browser before calling it done. Run after any change to markup, styles, components, screens or layouts, in any app: load the changed screens at desktop and phone widths, read console errors, look at screenshots, check layout and accessibility, and fix what the change broke.
---
# UI debug

Check the UI you just changed the way a user would meet it, fix what your change broke, and report what you checked. Spend at most about 3 fix rounds or 10 minutes; then report what is still open.

## 1. Scope

- List the UI files changed: `git status --porcelain` and `git diff --name-only HEAD`, keeping markup, styles, components, screens and layouts.
- Name the screens, routes or states they affect (a component: where it is rendered; a stylesheet: the pages that load it). Check those, not the whole app.

## 2. Run the app

- Find how it runs, in this order: a dev or preview script in `package.json` (`dev`, `start`, `preview`, `serve`, `storybook`), the framework's own command, then a static `index.html` served with `python3 -m http.server`.
- Start it in the background with its output in `.triad/ui/server.log`, and wait until the port answers (`curl -sf` in a loop, at most 60 s). If it does not start, read the log, fix a cause your change made, else report `ui: not run: <reason>`.
- Use the project's own Playwright or Puppeteer if it has one; otherwise `require('playwright')` from a script under `.triad/ui/`. Do not add dependencies to the project to run this check. If no browser can be launched, say so in the report.
- A native or desktop UI (iOS, Android, Electron, a TUI) that cannot run here: build it, run its UI or snapshot tests if it has them, and report what could not be checked.

## 3. Check each affected screen

Write one script under `.triad/ui/` that, for each screen, at 1280x800 and at 390x844:

1. Loads it and waits for the network to settle. Records console errors and warnings, uncaught page errors, and failed requests (4xx/5xx, blocked, aborted).
2. Takes a full-page screenshot to `.triad/ui/<screen>-<width>.png`.
3. Flags layout faults: the page wider than the viewport (`document.documentElement.scrollWidth > innerWidth`); visible elements that leave the viewport or overlap a button, link or input; text cut off (`scrollWidth > clientWidth` with overflow hidden); broken images (`naturalWidth === 0`); elements with zero size that should be visible.
4. Flags accessibility basics: buttons, links and inputs without an accessible name, images without `alt`, form fields without a label, and text with obviously low contrast against its background.
5. Exercises what changed: clicks the new or changed controls, fills the changed forms (valid and one invalid value), opens menus and dialogs, and screenshots the states after each step. Keyboard: Tab reaches the changed controls and the focus is visible.

Then open the screenshots (Read the PNG files) and look at them: does the change look as intended, at both widths, with nothing overlapping, misaligned, unstyled or missing?

## 4. Fix and recheck

- Fix what your change caused, then run the script again. Do not restyle or refactor beyond the change.
- Problems that were there before your change: do not fix them; list them in the report.
- Stop the server you started.

## 5. Report

Give one line, which a Triad coder puts in its reply as `ui:`:

```
ui: <screens> at 1280 and 390 => <n> fixed, <m> open (<the open ones, briefly>); screenshots in .triad/ui/
```

or `ui: not run: <reason>` when the UI could not be run, with what you checked instead (build, UI tests).
