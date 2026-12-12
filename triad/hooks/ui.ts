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

// Read by the agent after its first UI write since it last ran the skill. The main
// loop finishes; an agent replies, and the orchestrator's own coders report a ui: line.
export function uiReminder(path: string, who: 'main' | 'agent' | 'coder'): string {
  return `triad: ${path} is a UI file. Before you ${who === 'main' ? 'finish' : 'reply'}, run the ${UI_SKILL} skill (Skill tool) on the UI you changed: ` +
    `load it in a browser at desktop and phone widths, read the console, look at the screenshots and fix what your change broke.` +
    (who === 'coder' ? ' Then add a "ui:" line to your reply with what it checked and found.' : '')
}

// A coder that changed UI files must report the check in a ui: line (or say why it could not run).
export function uiReplyProblem(text: string, uiFiles: string[]): string | undefined {
  if (!uiFiles.length) return undefined
  if (/^\s*ui:\s*\S/im.test(text.replace(/```[a-z]*\n?/gi, ''))) return undefined
  const shown = uiFiles.slice(0, 3).join(', ') + (uiFiles.length > 3 ? ` and ${uiFiles.length - 3} more` : '')
  return `you changed UI files (${shown}) but the reply has no "ui:" line; run the ${UI_SKILL} skill and report what it checked and found, or "ui: not run: <reason>"`
}
