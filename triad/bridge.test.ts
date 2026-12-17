import { describe, expect, test } from 'claude-code/testing'
import { memIo } from './testkit.ts'
import { bridge, findCalls, integrationPath, mapBridge, normalizeUrl, openapiRoutes, pathMatch, urlText } from './hooks/legion/bridge.ts'
import { mapBuild, mapQueryAll } from './hooks/legion/map.ts'

const H = '\u0000'
const file = (path: string, text: string) => ({ path, lines: text.split('\n').length, text })

describe('integration report: URLs', () => {
  test('URL expressions keep their literal text, with holes where the code computes', () => {
    expect(urlText('`${API}/devices/${id}/alerts?x=1`')).toBe(`${H}/devices/${H}/alerts?x=1`)
    expect(urlText('base + "/devices/" + id')).toBe(`${H}/devices/${H}`)
    expect(urlText('f"{settings.RMM_URL}/devices/{pk}"')).toBe(`${H}/devices/${H}`)
    expect(urlText('"/tickets/%s" % tid')).toBe(`/tickets/${H}`)
    expect(urlText('url')).toBeUndefined()
  })
  test('normalized paths: base URL and query dropped, parameters as :param, other hosts and assets left out', () => {
    expect(normalizeUrl(`${H}/devices/${H}/alerts?x=1`)).toBe('/devices/:param/alerts')
    expect(normalizeUrl('http://localhost:8080/api/Devices/')).toBe('/api/devices')
    expect(normalizeUrl(`https://${H}/v1/sites`)).toBe('/v1/sites')
    expect(normalizeUrl('https://api.stripe.com/v1/charges')).toBeUndefined()
    expect(normalizeUrl('/static/logo.png')).toBeUndefined()
    expect(normalizeUrl('devices')).toBeUndefined()
  })
  test('paths match segment by segment, or after a literal prefix one side has', () => {
    expect(pathMatch('/devices/:param', '/devices/:param')).toEqual({ ok: true })
    expect(pathMatch('/api/v1/devices/:param', '/devices/:param')).toEqual({ ok: true, prefix: '/api/v1' })
    expect(pathMatch('/devices', '/api/devices')).toEqual({ ok: true, prefix: '/api' })
    expect(pathMatch('/x/devices', '/:param')).toEqual({ ok: false }) // a bare parameter never matches through a prefix
    expect(pathMatch('/devices/:param/alerts', '/devices/:param')).toEqual({ ok: false })
  })
})

describe('integration report: calls and routes', () => {
  test('finds calls from fetch, axios, wrappers, Python and Go; skips route definitions and tests', () => {
    const calls = findCalls([
      file('src/rmm/client.ts', [
        "const r = await fetch(`${RMM}/devices/${id}`)",
        "await fetch(RMM + '/devices', { method: 'POST', body })",
        "await axios.patch(`/api/devices/${id}/tags`, tags)",
        'this.http.get<Alert[]>(`${this.base}/alerts`)',
        "axios({ method: 'delete', url: `/api/devices/${id}` })",
        "router.get('/tickets', listTickets)",
        "cache.get('/devices')",
        'fetch(url)',
      ].join('\n')),
      file('sync/rmm.py', 'r = requests.get(f"{BASE}/sites/{sid}/devices")\nrequests.request("PUT", f"{BASE}/sites/{sid}")'),
      file('agent/push.go', 'req, _ := http.NewRequest("POST", base+"/checkins", body)\nhttp.Get(base + "/health")'),
      file('src/rmm/client.test.ts', "await fetch('/devices/1')"),
    ])
    expect(calls.map(c => `${c.method} ${c.path} ${c.file}:${c.line}`)).toEqual([
      'GET /devices/:param src/rmm/client.ts:1',
      'POST /devices src/rmm/client.ts:2',
      'PATCH /api/devices/:param/tags src/rmm/client.ts:3',
      'GET /alerts src/rmm/client.ts:4',
      'DELETE /api/devices/:param src/rmm/client.ts:5',
      'GET /sites/:param/devices sync/rmm.py:1',
      'PUT /sites/:param sync/rmm.py:2',
      'POST /checkins agent/push.go:1',
      'GET /health agent/push.go:2',
    ])
  })
  test('OpenAPI paths carry the server URL\'s path as a prefix', () => {
    const yaml = 'openapi: 3.0.0\nservers:\n  - url: https://rmm.example.com/api\npaths:\n  /devices:\n    get:\n      summary: list\n    post:\n      summary: add\n  /devices/{deviceId}:\n    get:\n      summary: one\n'
    expect(openapiRoutes('openapi.yaml', yaml).map(r => `${r.method} ${r.path}`)).toEqual(['GET /api/devices', 'POST /api/devices', 'GET /api/devices/:param'])
    expect(openapiRoutes('x.yaml', 'name: not a spec\n')).toEqual([])
  })
  test('sorts calls into matched, missing and method mismatches, and lists unused routes', () => {
    const call = (method: string, path: string, line = 1) => ({ method, path, file: 'psa.ts', line })
    const route = (method: string, path: string) => ({ method, path, file: 'rmm.ts', source: 'code' as const })
    const b = bridge(
      [call('GET', '/api/devices/:param'), call('POST', '/api/devices', 2), call('DELETE', '/api/devices/:param', 3), call('GET', '/api/patches', 4), call('GET', '/api/devices/:param', 9)],
      [route('GET', '/devices/:param'), route('POST', '/devices'), route('GET', '/devices'), route('GET', '/scripts')],
    )
    expect(b.matched.map(m => `${m.call.method} ${m.call.path} -> ${m.route.path} ${m.prefix}`)).toEqual(['GET /api/devices/:param -> /devices/:param /api', 'POST /api/devices -> /devices /api', 'GET /api/devices/:param -> /devices/:param /api'])
    expect(b.mismatched.map(m => `${m.call.method} ${m.call.path}`)).toEqual(['DELETE /api/devices/:param'])
    expect(b.missing.map(c => c.path)).toEqual(['/api/patches'])
    expect(b.unused.map(r => `${r.method} ${r.path}`)).toEqual(['GET /devices', 'GET /scripts'])
  })
})

// A PSA that calls an RMM API, and the RMM (Express) with an OpenAPI spec.
function psaRmm() {
  const psa = Object.assign(memIo({
    'package.json': '{"name":"psa","dependencies":{"axios":"1"}}',
    'src/integrations/rmm.ts': [
      'import axios from "axios"',
      'const RMM = process.env.RMM_URL',
      'export const devices = () => axios.get(`${RMM}/api/devices`)',
      'export const device = (id: string) => axios.get(`${RMM}/api/devices/${id}`)',
      'export const reboot = (id: string) => axios.post(`${RMM}/api/devices/${id}/reboot`)',
      'export const tickets = (id: string) => axios.get(`${RMM}/api/devices/${id}/tickets`)',
      'export const removeDevice = (id: string) => axios.delete(`${RMM}/api/devices/${id}`)',
    ].join('\n'),
  }), { root: '/work/psa' })
  const rmm = Object.assign(memIo({
    'package.json': '{"name":"rmm","dependencies":{"express":"4"}}',
    'src/routes/devices.ts': [
      'import { Router } from "express"',
      'export const router = Router()',
      "router.get('/api/devices', list)",
      "router.get('/api/devices/:id', one)",
      "router.post('/api/devices/:id/reboot', reboot)",
      "router.put('/api/devices/:id', update)",
      "router.get('/api/scripts', scripts)",
    ].join('\n'),
    'openapi.yaml': 'openapi: 3.0.0\npaths:\n  /api/alerts:\n    get:\n      summary: alerts\n',
  }), { root: '/work/rmm' })
  return { psa, rmm }
}

describe('integration report: end to end', () => {
  test('writes the report into the calling repo and returns its gaps', async () => {
    const { psa, rmm } = psaRmm()
    const out = await mapBridge(psa, rmm, { client: 'psa', server: 'rmm' })
    expect(out).toContain('Integration report written to .planning/codebase/integration-rmm.md in psa (/work/psa).')
    expect(out).toContain('Summary: 3 endpoint(s) matched, 1 missing on rmm, 1 with a method mismatch, 3 rmm endpoint(s) psa does not call. 5 call site(s), 6 route(s).')
    const report = psa.files.get(integrationPath('rmm'))!
    expect(report).toMatch(/## Missing on rmm\n\n\| Method \| Path \| Called from \|\n\|---\|---\|---\|\n\| GET \| `\/api\/devices\/:param\/tickets` \| `src\/integrations\/rmm.ts:6` \|/)
    expect(report).toMatch(/\| DELETE `\/api\/devices\/:param` \| GET, PUT \| `src\/integrations\/rmm.ts:7` \| `src\/routes\/devices.ts` \|/)
    expect(report).toMatch(/## Unused rmm endpoints\n\n[^#]*\| PUT \| `\/api\/devices\/:param` \| `src\/routes\/devices.ts` \|\n\| GET \| `\/api\/scripts` \| `src\/routes\/devices.ts` \|\n\| GET \| `\/api\/alerts` \| `openapi.yaml` \|/)
    expect(report).toContain('Routes come from the server\'s code where its framework is recognised, and from any OpenAPI or Swagger file.')
    expect(rmm.dirty.size).toBe(0) // the server repo is only read
  })
  test('the server must be another repo; no routes is said', async () => {
    const { psa } = psaRmm()
    expect(await mapBridge(psa, psa, { client: 'psa', server: 'psa' })).toMatch(/must be another repo/)
    const empty = Object.assign(memIo({ 'README.md': '# docs' }), { root: '/work/docs' })
    expect(await mapBridge(psa, empty, { client: 'psa', server: 'docs' })).toMatch(/Warning: no routes found in docs/)
  })
  test('a search over several repos ranks the hits together and names each repo', async () => {
    const { psa, rmm } = psaRmm()
    await mapBuild(psa)
    await mapBuild(rmm)
    const out = await mapQueryAll([{ name: 'psa', io: psa }, { name: 'rmm', io: rmm }], 'devices')
    expect(out).toContain('## Map Search Results (psa, rmm)')
    expect(out).toMatch(/\| 1 \| rmm \| src\/routes\/devices.ts \|/)
    expect(out).toContain('- `/work/rmm/src/routes/devices.ts` lines')
    const none = await mapQueryAll([{ name: 'psa', io: psa }, { name: 'docs', io: Object.assign(memIo(), { root: '/work/docs' }) }], 'devices')
    expect(none).toContain('- docs: no map index (run `/triad:map --repo docs`)')
  })
})
