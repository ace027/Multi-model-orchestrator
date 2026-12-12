// UI debugging (option uiDebug): any agent that changes a UI file is told to run
// the triad:ui-debug skill, and a coder's reply must say what that check found.

// Files that are UI whatever their path: markup, styles, component formats, layouts.
const UI_EXT = /\.(?:html?|css|scss|sass|less|styl|pcss|vue|svelte|astro|jsx|tsx|mdx|hbs|handlebars|ejs|erb|twig|jinja2?|j2|njk|liquid|xaml|axaml|storyboard|xib)$/i
// Code that is UI when it sits under a UI folder (components, screens, ...).
const CODE_EXT = /\.(?:[cm]?[jt]s|dart|kt|swift|py|rb|cs|java)$/i
const UI_DIR = /(?:^|\/)(?:components?|pages|views?|screens?|layouts?|ui|widgets?|templates|styles|theme|app\/routes)\//i
// Android layouts and other resource XML.
const RES_XML = /(?:^|\/)res\/(?:layout|drawable|values|menu|navigation)[^/]*\/[^/]+\.xml$/i
// Tests, stories, snapshots and generated output are not UI changes.
const NOT_UI = /(?:^|\/)(?:__tests__|__snapshots__|tests?|spec|e2e|cypress|playwright|node_modules|dist|build|out|coverage|\.next|\.nuxt|\.svelte-kit|\.triad|\.planning)\/|\.(?:test|spec|stories|story|snap|d)\.[a-z]+$|\.min\.(?:js|css)$/i

export function isUiFile(path: string): boolean {
  const p = path.replace(/\\/g, '/')
  if (!p || NOT_UI.test(p)) return false
  return UI_EXT.test(p) || RES_XML.test(p) || (CODE_EXT.test(p) && UI_DIR.test(p))
}

export const UI_SKILL = 'triad:ui-debug'

// The checker that ships with the skill, relative to the plugin root.
export const UI_CHECKER = 'skills/ui-debug/check.cjs'

// Read by the agent after its first UI write since it last ran the skill. The main
// loop finishes; an agent replies, and the orchestrator's own coders report a ui: line.
export function uiReminder(path: string, who: 'main' | 'agent' | 'coder', checker = UI_CHECKER): string {
  return `triad: ${path} ${path.includes(', ') ? 'are UI files' : 'is a UI file'}. Before you ${who === 'main' ? 'finish' : 'reply'}, run the ${UI_SKILL} skill (Skill tool) on the UI you changed: ` +
    `its checker (node ${checker}) loads it in Chromium at desktop and phone widths and reports console errors, layout and accessibility faults, with screenshots; look at them and fix what your change broke.` +
    (who === 'coder' ? ' Then add a "ui:" line to your reply with what it checked and found.' : '')
}

// The skill's checker appends one JSON line per run here.
export const UI_RUNS = '.triad/ui/runs.jsonl'

// What the checker log shows since `since` (epoch ms): a run that loaded the app, and any attempt at all.
export function uiRunsSince(runs: string | undefined, since: number): { ran: boolean; tried: boolean } {
  const seen = { ran: false, tried: false }
  for (const line of (runs ?? '').split('\n')) {
    try {
      const r = JSON.parse(line)
      if (!r || !(Number(r.createdAt) >= since)) continue
      seen.tried = true
      if (r.status === 'ran') seen.ran = true
    } catch {}
  }
  return seen
}

// UI files named in a reply's changes: list ("- path | action | note").
export function uiFilesInReply(text: string): string[] {
  const body = text.replace(/```[a-z]*\n?/gi, '')
  const m = body.match(/^\s*changes:\s*\n((?:\s*-.*\n?)*)/im)
  if (!m) return []
  return (m[1] ?? '').split('\n').map(l => l.replace(/^\s*-\s*/, '').split('|')[0]!.trim().replace(/^`|`$/g, '')).filter(p => p && isUiFile(p))
}

// A coder that changed UI files reports the check in a ui: line. A line that reports a check
// needs a checker run that loaded the app after the coder's last UI change (`ran`); a
// "ui: not run: <reason>" line needs the checker to have been tried at all (`tried`), since
// it logs why it could not run, or the reason given with --reason for an app it cannot load.
export function uiReplyProblem(text: string, uiFiles: string[], runs = { ran: true, tried: true }, checker = UI_CHECKER): string | undefined {
  if (!uiFiles.length) return undefined
  const line = text.replace(/```[a-z]*\n?/gi, '').match(/^\s*ui:\s*(\S.*)$/im)
  const shown = uiFiles.slice(0, 3).join(', ') + (uiFiles.length > 3 ? ` and ${uiFiles.length - 3} more` : '')
  const how = `run the ${UI_SKILL} skill, whose checker is \`node ${checker}\` (--static . for plain files, --start "<dev command>" --url <url> for an app; Chromium and Playwright are found or installed by it)`
  if (!line) return `you changed UI files (${shown}) but the reply has no "ui:" line; ${how}, and report what it found`
  if (/^not run\b/i.test((line[1] ?? '').trim())) {
    return runs.tried ? undefined : `you changed UI files (${shown}) and the "ui:" line says the check was not run, but the checker was never tried; ${how}. If it cannot load this UI it says why; for a UI it cannot load at all (native, desktop), run it with --reason "<why>"`
  }
  return runs.ran ? undefined : `the "ui:" line reports a check, but the checker has not loaded the app since your last change to ${shown}; ${how} again and report what it found`
}

// Bash edits: the UI files among git's changed and untracked files (`git ls-files -m -o
// --exclude-standard -z`), each with a signature (mtime and size), before and after a command.
export function uiListed(lsFilesZ: string, limit = 500): string[] {
  return lsFilesZ.split('\0').filter(p => p && isUiFile(p)).slice(0, limit)
}

// UI files a command changed: listed only after it, or listed both times with another signature.
export function uiChanged(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([p, sig]) => before.get(p) !== sig).map(([p]) => p)
}

// Added to the orchestrator's coder briefs while uiDebug is on (the agent files carry no UI rule,
// so with the option off coders are not asked to check anything).
export const UI_BRIEF = [
  '## UI check',
  'When you change UI (markup, styles, components, screens), however you edit it, load the `' + UI_SKILL + '` skill (Skill tool) and run its checker before you reply; it brings its own browser, so do not assume none is available.',
  'Then end your reply block with a line `ui: <what the checker found>`, or `ui: not run: <the reason the checker gave>`.',
  'Leave `.triad/` in place: it is Triad\'s working folder (git ignores it) and holds the check\'s log.',
].join('\n')
