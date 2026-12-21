// Asks the API about a setup-token (one tiny request) and reads the rate-limit headers.
// The limit probe, over Host.fetch. The token is a Bearer credential:
// it goes only to the pinned API address (tests may point at a local server).
import type { Ctx, Probe, ProbeWindow } from './types'
import { PINNED_API_BASE } from './config'
import { fail } from './errors'
import { iso } from './state'

const VERSION = '2.0.7'
const STATUSES = ['allowed', 'allowed_warning', 'rejected']
const PREFIX = 'anthropic-ratelimit-unified-'

// A plain decimal number, nothing else.
const num = (raw: string): number | null => {
  const t = raw.trim()
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null
  const n = Number(t)

  return Number.isFinite(n) ? n : null
}

const resetIso = (raw: string | undefined): string | null => {
  if (raw === undefined) return null
  const n = num(raw)
  if (n === null) return null

  return iso(Math.round(n) * 1000)
}

function windowOf(h: Record<string, string>, claim: string): ProbeWindow | null {
  let util: number | null = null
  const rawUtil = h[PREFIX + claim + '-utilization']
  if (rawUtil !== undefined) {
    const n = num(rawUtil)
    util = n === null ? null : Math.round(n * 100 * 10) / 10
  }
  const reset = resetIso(h[PREFIX + claim + '-reset'])
  const rawStatus = h[PREFIX + claim + '-status']
  const status = rawStatus !== undefined && STATUSES.includes(rawStatus) ? rawStatus : null
  if (util === null && reset === null && status === null) return null

  return { pct: util, resetsAt: reset, status }
}

export function parseHeaders(statusCode: number | null, headers: Record<string, string>, nowMs: number): Probe {
  const h: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) h[String(k).toLowerCase()] = String(v)
  const five = windowOf(h, '5h')
  const week = windowOf(h, '7d')
  const anyUnified = Object.keys(h).some(k => k.startsWith(PREFIX))
  let overall: string | null = h[PREFIX + 'status'] ?? null
  if (overall === null || !STATUSES.includes(overall)) overall = anyUnified ? 'allowed' : null
  const reset = resetIso(h[PREFIX + 'reset'])
  const res: Probe = {
    at: iso(nowMs),
    ok: false,
    httpStatus: statusCode,
    status: overall,
    fiveHour: five,
    week,
    representativeClaim: h[PREFIX + 'representative-claim'] ?? null,
    resetsAt: reset,
    error: null,
  }
  if ((statusCode === 200 || statusCode === 429) && anyUnified) res.ok = true
  else if (statusCode === 401 || statusCode === 403) res.error = { code: 'token_invalid', message: 'The setup-token was refused.' }
  else if (statusCode === 200) res.error = { code: 'no_headers', message: 'The reply had no rate-limit headers.' }
  else {
    const n = statusCode ?? 0
    res.error = { code: `http_${n}`, message: `The API answered with HTTP ${n}.` }
  }

  return res
}

// Compare complete limit readings only. Coincidences are possible, so the result only
// drives a warning. Never use it for identity checks or switching decisions.
function usageKey(p: Probe | undefined): string | null {
  if (!p?.ok || !p.fiveHour || !p.week) return null
  const { fiveHour: five, week } = p
  if (!Number.isFinite(five.pct) || !Number.isFinite(week.pct) || !five.resetsAt || !week.resetsAt) return null
  if (five.pct === 0 && week.pct === 0) return null
  if (!(Date.parse(five.resetsAt) > Date.parse(p.at) && Date.parse(week.resetsAt) > Date.parse(p.at))) return null

  return JSON.stringify([five.pct, five.resetsAt, week.pct, week.resetsAt])
}

export function markRepeatedMatches(previous: Record<string, Probe>, current: Record<string, Probe>): void {
  const groups = new Map<string, string[]>()
  for (const [label, reading] of Object.entries(current)) {
    const prior = previous[label]
    if (!prior || prior.at >= reading.at) continue
    const before = usageKey(prior)
    const after = usageKey(reading)
    if (!before || !after) continue
    const key = before + '/' + after
    const group = groups.get(key) ?? []
    group.push(label)
    groups.set(key, group)
  }
  for (const labels of groups.values()) {
    if (labels.length < 2) continue
    for (const label of labels) {
      const reading = current[label]
      if (reading) reading.matchedLabels = labels.filter(other => other !== label)
    }
  }
}

export function errorProbe(nowMs: number, code: string, message: string): Probe {
  return { at: iso(nowMs), ok: false, httpStatus: null, status: null, fiveHour: null, week: null, representativeClaim: null, resetsAt: null, error: { code, message } }
}

function checkBase(ctx: Ctx): string {
  // The token is a Bearer credential: outside test mode only the real API is allowed.
  if (!ctx.cfg.testMode) return PINNED_API_BASE
  const base = ctx.cfg.apiBase
  let u: URL | null = null
  try {
    u = new URL(base)
  } catch {
    u = null
  }
  if (u !== null && u.protocol === 'https:' && u.hostname) return base
  if (u !== null && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return base

  return fail('usage', 'The API base must be https (http only for localhost).')
}

export async function probeToken(ctx: Ctx, token: string): Promise<Probe> {
  return (await probeTokenOrg(ctx, token))[0]
}

// Returns [probe, organization id the token belongs to or null].
export async function probeTokenOrg(ctx: Ctx, token: string): Promise<[Probe, string | null]> {
  // Demo mode never reaches the network.
  if (ctx.host.demoDir !== undefined) return [errorProbe(await ctx.host.now(), 'network', 'could not reach the API'), null]
  const base = checkBase(ctx)
  const body = JSON.stringify({
    model: 'claude-haiku-4-5',
    max_tokens: 1,
    system: "You are Claude Code, Anthropic's official CLI for Claude.",
    messages: [{ role: 'user', content: 'quota' }],
  })
  try {
    const r = await ctx.host.fetch(base + '/v1/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json',
        'user-agent': 'claude-accounts/' + VERSION,
      },
      body,
      timeoutMs: 15000,
    })
    const lower: Record<string, string> = {}
    for (const [k, v] of Object.entries(r.headers)) lower[String(k).toLowerCase()] = String(v)

    return [parseHeaders(r.status, lower, await ctx.host.now()), lower['anthropic-organization-id'] || null]
  } catch {
    return [errorProbe(await ctx.host.now(), 'network', 'could not reach the API'), null]
  }
}

// Demo mode: the usage of a saved account comes from <demo folder>/demo-usage.json, not from the API.
// The file maps a label to the same headers the API sends. A key that ends in "-reset-in" holds
// seconds from now; it becomes the "-reset" header, so the times are always relative to now.
export async function demoProbe(ctx: Ctx, label: string): Promise<Probe> {
  const now = await ctx.host.now()
  let raw: string | null = null
  try {
    raw = await ctx.host.readFile(`${ctx.host.home}/demo-usage.json`)
  } catch {
    raw = null
  }
  let entry: unknown = null
  try {
    entry = raw === null ? null : (JSON.parse(raw) as Record<string, unknown>)[label]
  } catch {
    entry = null
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return errorProbe(now, 'network', 'could not reach the API')
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
    const key = k.toLowerCase()
    if (key.endsWith('-reset-in')) {
      const secs = num(String(v))
      if (secs !== null) headers[key.slice(0, -3)] = String(Math.floor(now / 1000) + Math.round(secs))
    } else headers[key] = String(v)
  }

  return parseHeaders(200, headers, now)
}
