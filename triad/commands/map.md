---
description: Map the codebase into .planning/CODEBASE.md and a retrieval index, or search an existing map
argument-hint: "[--check] [--refresh] [--scope <dir>] [--query <terms>] [--bridge <server repo>] [--repo <name> | --repo all]"
---
Codebase map for the Triad project. Arguments: $ARGUMENTS

Load the tools: ToolSearch with query `select:mcp__triad__map`.

Repos: `--repo NAME` means that repo of the session; pass it to every map call as `repo` (default: the start directory). Its files are under that repo's root: give full paths to anyone reading them.

1. `--query <terms>`: call map with action `query` and show the result as is. Stop. Do not regenerate anything. With `--repo all`, pass `repo: "all"`: one ranked list across every repo's map, each hit naming its repo and full path.
2. `--bridge <server>`: the integration report. Call map with action `bridge`, `server` set to the repo that serves the API (a repo name, or a path), and `repo` set to the calling repo when `--repo` is given. It matches, in code, the HTTP calls the calling repo makes against the routes and OpenAPI paths the server declares, and writes `.planning/codebase/integration-<server>.md` in the calling repo. Show its summary and the Missing, Method mismatch and Unused tables. Then name the next step: a contract (OpenAPI spec or shared types) in the server repo if it has none, and `/triad:plan` (in the repo that owns each gap) for the missing endpoints; the plan step reads the report. Say what its Limits section says when the calling repo builds URLs in one client module (check that module by hand). Stop.
3. `--check`: call map with action `check` and show the freshness report. Stop.
4. Without `--refresh`, call map action `check` first. If the status is `fresh`, tell the user the map is current (with its age) and ask (AskUserQuestion) "The codebase map is fresh. Regenerate anyway?" Options: Keep the current map / Regenerate. On keep, stop.
5. Call map with action `build` (pass `scope` when `--scope` is given). All the data sections, the index, symbols and directory mappings are computed in code. If it reports no source code or a bad scope, show that and stop.
6. If the build lists narrative sections to write, write them from the facts it returned plus targeted reads of the entry points and the highest fan-in files (read no more than 15 files). This is summarizing work: give a triad:triad-helper (Haiku) a read-only brief with the facts and the section list below, and have it return the sections; do not read the codebase at length yourself. For a repo other than the start directory, the helper still starts in the start directory: give it that repo's root and the full path of every file to read, and tell it to read only under that root. Sections, each short and specific to this codebase, citing paths:
   - `Architecture Overview`: layers, request/data flow, 5-10 lines.
   - `Functionality Inventory`: table `| Feature | Entry | Key files |`.
   - `Module Ownership`: table `| Module | Responsibility | Suggested agent |` (Triad persona ids).
   - `Risk Areas`: the untested, high fan-in, hotspot and debt items worth caution.
   - `Agent Guidance`: rules for agents editing this codebase (conventions, where tests go, what not to touch).
   - `Setup / Runbook`: install, run, test commands from the manifests.
   - `Pattern Library`: 3-6 recurring code patterns with one example path each.
   - `Confidence`: HIGH, MEDIUM or LOW with one line of reason.
   Never include secret values. Call map action `narrate` with the sections.
7. Report: files mapped, languages and stack, artifacts written, top risks, and that `/triad:plan` and `/triad:quick` read the map. With `--scope`, say the map is scoped and not full-project.
