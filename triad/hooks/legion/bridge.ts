// Integration report (/triad:map --bridge): the HTTP calls one repo makes,
// matched in code against the routes another repo serves. Writes
// .planning/codebase/integration-<server>.md in the calling repo; /triad:plan
// reads it, so the gaps can be planned as work.
import { collect, listFiles, type MapFile } from './map.ts'
import { parseYaml } from './yaml.ts'
import { today, type Io } from './io.ts'

export type Call = { method: string; path: string; file: string; line: number }
export type Route = { method: string; path: string; file: string; source: 'code' | 'openapi' }
export type Match = { call: Call; route: Route; prefix?: string }
export type Bridge = {
  calls: Call[]; routes: Route[]
  matched: Match[]; missing: Call[]; mismatched: { call: Call; routes: Route[] }[]; unused: Route[]
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/i
const STATIC = /\.(png|jpe?g|gif|svg|ico|css|js|mjs|map|html?|woff2?|ttf|txt|pdf)$/i
const HOLE = '\u0000' // a part of the URL the code computes

// The text of a call's first argument: from just after `(` to the comma or `)` at depth 0.
function firstArg(text: string, from: number): { arg: string; rest: string } {
  let depth = 0, quote = '', i = from
  for (; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === '\\') { i++; continue }
      if (quote === '`' && c === '$' && text[i + 1] === '{') { depth++; i++; continue }
      if (c === quote) quote = ''
      else if (quote === '`' && c === '}' && depth > 0) depth--
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) { if (depth === 0) break; depth-- }
    else if (c === ',' && depth === 0) break
  }
  return { arg: text.slice(from, i), rest: text.slice(i, i + 400) }
}

// A URL expression (string literals, template literals, f-strings, concatenation)
// to its literal text, with HOLE where the code computes something.
export function urlText(expr: string): string | undefined {
  let out = '', sawString = false
  const e = expr.trim()
  for (let i = 0; i < e.length; i++) {
    const c = e[i]!
    const fstr = (c === 'f' || c === 'F') && (e[i + 1] === '"' || e[i + 1] === "'") && !/\w/.test(e[i - 1] ?? '')
    if (c === '"' || c === "'" || c === '`' || fstr) {
      const q = fstr ? e[++i]! : c
      sawString = true
      for (i++; i < e.length && e[i] !== q; i++) {
        if (e[i] === '\\') { out += e[++i] ?? ''; continue }
        if (q === '`' && e[i] === '$' && e[i + 1] === '{') { let d = 1; i += 2; while (i < e.length && d) { if (e[i] === '{') d++; else if (e[i] === '}') d--; if (d) i++ } out += HOLE; continue }
        if (fstr && e[i] === '{') { while (i < e.length && e[i] !== '}') i++; out += HOLE; continue }
        out += e[i]
      }
      continue
    }
    if (/[\s+]/.test(c)) continue
    if (c === '%') break // Python "..." % x: the %s in the string are the holes
    // Anything else (an identifier, a call) is computed.
    let j = i
    while (j < e.length && !/[\s+'"`]/.test(e[j]!)) j++
    if (!out.endsWith(HOLE)) out += HOLE
    i = j - 1
  }
  return sawString ? out.replace(/%[sd]/g, HOLE) : undefined
}

// A URL's path in the form both sides are compared in: `/devices/:param`.
// Undefined for a URL on another host, a static file, or no path at all.
export function normalizeUrl(url: string): string | undefined {
  let u = url.trim()
  const abs = u.match(/^(?:https?:)?\/\/([^/]*)(.*)$/i)
  if (abs) {
    if (!LOCAL_HOST.test(abs[1]!) && !abs[1]!.includes(HOLE)) return undefined
    u = abs[2]!
  }
  // A computed start is the base URL (`${API}/devices`).
  if (u.startsWith(HOLE)) u = u.replace(/^\u0000+/, '')
  u = u.split(/[?#]/)[0]!
  if (!u.startsWith('/')) return undefined
  if (STATIC.test(u)) return undefined
  return normalizePath(u)
}

export function normalizePath(p: string): string {
  const segs = p.replace(/^\^|\$$/g, '').split('/').filter(Boolean).map(s => {
    if (s.includes(HOLE) || /^:\w+\??$/.test(s) || /^\{[^}]+\}$/.test(s) || /^<[^>]+>$/.test(s) || /^\[{1,2}\.{0,3}[\w-]+\]{1,2}$/.test(s) || /^\(\?P?<\w+>.*\)$/.test(s) || s === '*') return ':param'
    return s.toLowerCase()
  })
  return '/' + segs.join('/')
}

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length

// Receivers that define routes rather than call them.
const ROUTER = /^(app|router|server|fastify|routes?|r|e|g|mux|\w*[Rr]outer|\w*[Aa]pp)$/

// The HTTP calls in a repo's source files.
export function findCalls(files: readonly MapFile[]): Call[] {
  const calls: Call[] = []
  const add = (f: MapFile, method: string, expr: string, at: number) => {
    const t = urlText(expr)
    const path = t === undefined ? undefined : normalizeUrl(t)
    if (path) calls.push({ method: method.toUpperCase(), path, file: f.path, line: lineAt(f.text, at) })
  }
  for (const f of files) {
    if (/(\.(test|spec)\.[a-z]+$)|(^|\/)(__tests__|tests?|spec)\/|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/.test(f.path)) continue
    const text = f.text
    // fetch(url, { method }) / $fetch / ky / useFetch
    for (const m of text.matchAll(/\b(?:fetch|\$fetch|useFetch|ky)\s*\(/g)) {
      const { arg, rest } = firstArg(text, m.index! + m[0].length)
      // The method is in the call's own options argument.
      const opts = rest.startsWith(',') ? firstArg(rest, 1).arg : ''
      const method = opts.match(/method\s*:\s*['"`](\w+)['"`]/i)?.[1] ?? 'GET'
      add(f, method, arg, m.index!)
    }
    // client.get(url) / axios.post(url) / requests.put(url) / http.Get(url) / this.http.get<T>(url)
    for (const m of text.matchAll(/([\w$]+(?:\.[\w$]+)*)\.(get|post|put|patch|delete|head|options|Get|Post|Head)\s*(?:<[^>()]*>)?\s*\(/g)) {
      const recv = m[1]!.split('.').pop()!
      if (ROUTER.test(recv) || /^(map|params|headers|query|searchParams|cache|store|env|os|dict|config|settings|context|ctx|req|request\.args|session\.get)$/.test(recv)) continue
      const { arg } = firstArg(text, m.index! + m[0].length)
      if (!/^\s*(f?['"`]|[\w$.]+\s*\+\s*['"`])/.test(arg)) continue // a variable alone says nothing
      add(f, m[2]!, arg, m.index!)
    }
    // axios({ method, url }) / request({ url, method })
    for (const m of text.matchAll(/\b(?:axios|request|http|api|client)\s*\(\s*\{/g)) {
      const body = text.slice(m.index!, m.index! + 400)
      const url = body.match(/url\s*:\s*([^,}\n]+)/)?.[1]
      if (url) add(f, body.match(/method\s*:\s*['"`](\w+)['"`]/i)?.[1] ?? 'GET', url, m.index!)
    }
    // Go: http.NewRequest("POST", base+"/x", body) / http.NewRequestWithContext(ctx, http.MethodPost, ...)
    for (const m of text.matchAll(/http\.NewRequest(?:WithContext)?\s*\(\s*(?:\w+\s*,\s*)?(?:"(\w+)"|http\.Method(\w+))\s*,\s*/g)) {
      const { arg } = firstArg(text, m.index! + m[0].length)
      add(f, m[1] ?? m[2]!, arg, m.index!)
    }
    // requests.request("POST", url) / httpx / session.request
    for (const m of text.matchAll(/\.request\s*\(\s*['"](\w+)['"]\s*,\s*/g)) {
      const { arg } = firstArg(text, m.index! + m[0].length)
      add(f, m[1]!, arg, m.index!)
    }
  }
  // One per site, in file and line order.
  const order = new Map(files.map((f, i) => [f.path, i]))
  calls.sort((a, b) => order.get(a.file)! - order.get(b.file)! || a.line - b.line)
  const seen = new Set<string>()
  return calls.filter(c => { const k = `${c.file}:${c.line}:${c.method}:${c.path}`; return !seen.has(k) && (seen.add(k), true) })
}

// Routes an OpenAPI / Swagger document declares (paths, with the server URL's path as prefix).
export function openapiRoutes(file: string, text: string): Route[] {
  let doc: any
  try { doc = file.endsWith('.json') ? JSON.parse(text) : parseYaml(text) } catch { return [] }
  if (!doc || typeof doc !== 'object' || !doc.paths || !(doc.openapi || doc.swagger)) return []
  const base = String(doc.basePath ?? doc.servers?.[0]?.url ?? '').replace(/^https?:\/\/[^/]*/i, '').replace(/\{[^}]+\}/g, '').replace(/\/+$/, '')
  const out: Route[] = []
  for (const [p, ops] of Object.entries(doc.paths as Record<string, any>)) {
    const methods = Object.keys(ops ?? {}).filter(k => METHODS.includes(k.toLowerCase()))
    for (const m of methods.length ? methods : ['ANY']) out.push({ method: m.toUpperCase(), path: normalizePath(`${base}${p}`), file, source: 'openapi' })
  }
  return out
}

const segsOf = (p: string) => p.split('/').filter(Boolean)
const segEq = (a: string, b: string) => a === b || a === ':param' || b === ':param'

// Whether a call's path reaches a route: equal segment by segment (a :param
// matches anything), or equal after a literal prefix only one side has
// (`/api/v1` from a mount point or a base URL).
export function pathMatch(call: string, route: string): { ok: boolean; prefix?: string } {
  const a = segsOf(call), b = segsOf(route)
  if (a.length === b.length) return { ok: a.every((s, i) => segEq(s, b[i]!)) }
  const [long, short] = a.length > b.length ? [a, b] : [b, a]
  if (!short.some(s => s !== ':param')) return { ok: false }
  const extra = long.slice(0, long.length - short.length)
  if (extra.some(s => s === ':param')) return { ok: false }
  // Through a prefix, a literal segment must meet the same literal.
  const ok = short.every((s, i) => s === ':param' || s === long[i + extra.length])
  return ok ? { ok, prefix: '/' + extra.join('/') } : { ok: false }
}

const methodOk = (call: string, route: string) => route === 'ANY' || call === route || (call === 'HEAD' && route === 'GET')

export function bridge(calls: Call[], routes: Route[]): Bridge {
  const matched: Match[] = [], missing: Call[] = [], mismatched: Bridge['mismatched'] = []
  const used = new Set<Route>()
  for (const call of calls) {
    const hits = routes.map(route => ({ route, m: pathMatch(call.path, route.path) })).filter(x => x.m.ok)
    // Exact paths before prefixed ones; code routes before spec ones.
    hits.sort((x, y) => Number(!!x.m.prefix) - Number(!!y.m.prefix) || Number(x.route.source === 'openapi') - Number(y.route.source === 'openapi'))
    const ok = hits.filter(h => methodOk(call.method, h.route.method))
    if (ok.length) {
      const best = ok.filter(h => !!h.m.prefix === !!ok[0]!.m.prefix)
      for (const h of best) used.add(h.route)
      matched.push({ call, route: ok[0]!.route, ...(ok[0]!.m.prefix ? { prefix: ok[0]!.m.prefix } : {}) })
    } else if (hits.length) mismatched.push({ call, routes: hits.map(h => h.route) })
    else missing.push(call)
  }
  // A route the spec and the code both declare is one endpoint.
  const key = (r: Route) => `${r.method} ${r.path}`
  const usedKeys = new Set([...used].map(key))
  const unused: Route[] = []
  const seen = new Set<string>()
  for (const r of routes) {
    if (usedKeys.has(key(r)) || seen.has(key(r))) continue
    if ([...used].some(u => u.path === r.path && (u.method === 'ANY' || r.method === 'ANY'))) continue
    seen.add(key(r))
    unused.push(r)
  }
  return { calls, routes, matched, missing, mismatched, unused }
}

const cell = (s: string) => s.replace(/\|/g, '\\|')
const at = (c: Call) => `\`${c.file}:${c.line}\``
// Calls to the same endpoint, grouped: the first sites and a count.
function grouped<T extends { call: Call }>(rows: T[]): (T & { sites: string })[] {
  const by = new Map<string, T[]>()
  for (const r of rows) { const k = `${r.call.method} ${r.call.path}`; by.set(k, [...(by.get(k) ?? []), r]) }
  return [...by.values()].map(rs => ({ ...rs[0]!, sites: rs.slice(0, 3).map(r => at(r.call)).join(', ') + (rs.length > 3 ? ` and ${rs.length - 3} more` : '') }))
}

export function renderBridge(b: Bridge, o: { client: string; server: string; date: string; framework?: string }): string {
  const miss = grouped(b.missing.map(call => ({ call })))
  const mism = grouped(b.mismatched)
  const ok = grouped(b.matched)
  const spec = b.routes.some(r => r.source === 'openapi')
  return [
    `# Integration: ${o.client} → ${o.server}`, '',
    `Computed in code by \`/triad:map --bridge ${o.server}\` on ${o.date}. Calls: the HTTP requests ${o.client} makes; routes: what ${o.server} serves (${[b.routes.some(r => r.source === 'code') ? `code${o.framework ? `, ${o.framework}` : ''}` : '', spec ? 'OpenAPI spec' : ''].filter(Boolean).join(' and ') || 'none found'}).`, '',
    `**Summary:** ${ok.length} endpoint(s) matched, ${miss.length} missing on ${o.server}, ${mism.length} with a method mismatch, ${b.unused.length} ${o.server} endpoint(s) ${o.client} does not call. ${b.calls.length} call site(s), ${b.routes.length} route(s).`, '',
    `## Missing on ${o.server}`, '',
    miss.length ? ['| Method | Path | Called from |', '|---|---|---|', ...miss.map(r => `| ${r.call.method} | \`${cell(r.call.path)}\` | ${r.sites} |`)].join('\n') : '_None._', '',
    '## Method mismatch', '',
    mism.length ? ['| Call | Served as | Called from | Defined in |', '|---|---|---|---|', ...mism.map(r => `| ${r.call.method} \`${cell(r.call.path)}\` | ${[...new Set(r.routes.map(x => x.method))].join(', ')} | ${r.sites} | ${[...new Set(r.routes.map(x => `\`${x.file}\``))].slice(0, 2).join(', ')} |`)].join('\n') : '_None._', '',
    `## Unused ${o.server} endpoints`, '',
    b.unused.length ? ['| Method | Path | Defined in |', '|---|---|---|', ...b.unused.slice(0, 60).map(r => `| ${r.method} | \`${cell(r.path)}\` | \`${r.file}\` |`), ...(b.unused.length > 60 ? [`| | ${b.unused.length - 60} more | |`] : [])].join('\n') : '_None._', '',
    '## Matched', '',
    ok.length ? ['| Method | Path | Route | Called from | Defined in |', '|---|---|---|---|---|', ...ok.map(r => `| ${r.call.method} | \`${cell(r.call.path)}\` | \`${cell(r.route.path)}\`${r.prefix ? ` (prefix \`${r.prefix}\`)` : ''} | ${r.sites} | \`${r.route.file}\` |`)].join('\n') : '_None._', '',
    '## Limits', '',
    `- Calls are found from URLs written in the code (fetch, axios and other HTTP clients, requests, Go net/http). A URL built elsewhere and passed in a variable is not seen; check the client module that wraps the API by hand.`,
    `- Paths are compared with each parameter as \`:param\`. A prefix only one side has (a mount point, a base URL path) is allowed and shown. Query strings and bodies are not compared.`,
    `- Routes come from the server's code where its framework is recognised, and from any OpenAPI or Swagger file. With neither, every call shows as missing.`,
  ].join('\n') + '\n'
}

export const integrationPath = (server: string) => `.planning/codebase/integration-${server.replace(/[^\w.-]+/g, '-')}.md`

async function openapiOf(io: Io): Promise<Route[]> {
  const files = (await listFiles(io)).filter(f => /(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$/i.test(f) || /(^|\/)api[\w-]*\.(ya?ml)$/i.test(f))
  const out: Route[] = []
  for (const f of files.slice(0, 10)) { const t = await io.read(f); if (t) out.push(...openapiRoutes(f, t)) }
  return out
}

// The report for `client` (this io) calling `server` (serverIo); written to the client's map.
export async function mapBridge(io: Io, serverIo: Io, names: { client: string; server: string }): Promise<string> {
  if (io.root === serverIo.root) return 'map bridge: the server must be another repo. Name it with `server` (a repo of this session, or its path).'
  const [c, s] = await Promise.all([collect(io), collect(serverIo)])
  const routes: Route[] = [...s.routes.map(r => ({ method: r.method, path: normalizePath(r.path), file: r.file, source: 'code' as const })), ...(await openapiOf(serverIo))]
  const calls = findCalls(c.source)
  const b = bridge(calls, routes)
  const text = renderBridge(b, { client: names.client, server: names.server, date: today(io), framework: s.framework || undefined })
  const path = integrationPath(names.server)
  await io.write(path, text)
  const summary = text.split('\n').find(l => l.startsWith('**Summary:**'))!
  return [`Integration report written to ${path} in ${names.client} (${io.root}).`, summary.replace(/\*\*/g, ''),
    ...(routes.length ? [] : [`Warning: no routes found in ${names.server} (no recognised framework and no OpenAPI file); every call shows as missing.`]),
    ...(calls.length ? [] : [`Warning: no HTTP calls with a written URL found in ${names.client}.`]),
    '', text.slice(text.indexOf(`## Missing on`), text.indexOf('## Matched')).trim()].join('\n')
}
