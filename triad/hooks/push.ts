// Option pushOnShip: in a Legion project, commits stay local until /triad:ship
// (or /triad:quick, which ships its own fix) pushes them and opens the PR, so CI
// runs once per shipped phase instead of on every turn.

// A Bash command that pushes or changes a pull request.
export function pushCommand(cmd: string): boolean {
  return /\bgit\s+(?:-[Cc]\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*push\b/.test(cmd) || /\bgh\s+pr\s+(create|merge|ready|edit|reopen)\b/.test(cmd)
}

// GitHub MCP tools that push commits or open, change or merge a pull request.
export const PUSH_TOOL = /__(push_files|create_or_update_file|delete_file|create_pull_request|update_pull_request|update_pull_request_branch|merge_pull_request|create_branch)$/

// The directory a command runs in when it says so: `cd DIR && ...` or `git -C DIR ...`.
export function commandDir(cmd: string): string | undefined {
  return cmd.match(/^\s*cd\s+(["']?)([^"'&;|]+?)\1\s*(?:&&|;)/)?.[2] ?? cmd.match(/\bgit\s+-C\s+(["']?)([^"'\s]+)\1/)?.[2]
}

// The person asked for a push or a PR in their own words.
export const askedToPush = (text: string) => /\b(push|pull request|open (a |the )?pr|create (a |the )?pr|merge)\b/i.test(text)

// Commands that ship: they push and open the PR themselves.
export const SHIP_COMMAND = /^\/triad:(ship|quick)\b/
export const SHIP_SKILLS = new Set(['triad:ship', 'triad:quick'])

// A stop check whose only complaint is commits not yet pushed (not uncommitted
// or untracked work, which stays a block).
export const onlyUnpushed = (block: string) => /unpushed commit/i.test(block) && !/uncommitted changes|untracked files|unverified/i.test(block)

// Where unpushed work is kept on the remote between ships: a ref outside
// refs/heads and refs/tags, so pushing it starts no workflow run.
export const wipRef = (branch: string) => `refs/triad-wip/${branch.replace(/[^\w./-]+/g, '-')}`

export const PUSH_DENIED = 'triad: commits stay local until /triad:ship pushes the branch and opens the PR (option pushOnShip), so CI runs once per shipped phase. Keep committing locally. If a stop check asked you to push, end the turn instead: Triad keeps a backup of the commits off the branch.'
export const AGENT_PUSH_DENIED = 'triad: agents never push or open pull requests; commit locally and report. /triad:ship publishes the phase.'
