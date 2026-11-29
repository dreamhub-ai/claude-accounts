// state.json and lease.json: the same files and shapes as v1, so saved accounts carry over.
// Every read-modify-write runs under the "state" own lock. Inside txn(), never call load() or
// save() (they take the same lock): work on the state object txn hands you.
import { writeAtomic } from './claudefiles'
import { fail } from './errors'
import { withOwnLock } from './locks'
import type { Ctx, JsonObject, LeaseResult, State } from './types'

// "2026-01-31T12:00:00Z": whole seconds, the milliseconds are dropped.
export const iso = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19) + 'Z'

export function parseIso(s: unknown): number | null {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s)) return null
  const t = Date.parse(s)

  return Number.isNaN(t) ? null : t
}

export function defaultState(): State {
  return { version: 1, accounts: {}, probes: {}, lastSwitch: null, lastProbeAt: null, blocked: {}, pendingKeychainSync: null }
}

const paths = (ctx: Ctx) => ({
  state: ctx.cfg.stateDir + '/state.json',
  lease: ctx.cfg.stateDir + '/lease.json',
})

async function ensureDir(ctx: Ctx): Promise<void> {
  await ctx.host.mkdirp(ctx.cfg.stateDir, 0o700)
  try {
    await ctx.host.chmod(ctx.cfg.stateDir, 0o700)
  } catch {
    // keep going
  }
}

async function readJson(ctx: Ctx, path: string): Promise<unknown> {
  try {
    const text = await ctx.host.readFile(path)

    return text === null ? null : (JSON.parse(text) as unknown)
  } catch {
    return null
  }
}

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)

// Fill the per-account settings a user can change (name, autoSwitch, order) and renumber the
// order 0..n-1. Ties keep the older save first, then the label.
export function normalize(st: State): State {
  const accts = st.accounts as unknown as Record<string, Record<string, unknown>>
  for (const label of Object.keys(accts)) if (!isObj(accts[label])) delete accts[label]
  const key = (label: string): [number, string, string] => {
    const e = accts[label] as Record<string, unknown>

    return [isInt(e.order) ? e.order : 1 << 30, typeof e.savedAt === 'string' ? e.savedAt : '', label]
  }
  const sorted = Object.keys(accts).sort((a, b) => {
    const x = key(a)
    const y = key(b)

    return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0) || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0)
  })
  sorted.forEach((label, i) => {
    const e = accts[label] as Record<string, unknown>
    e.order = i
    if (typeof e.autoSwitch !== 'boolean') e.autoSwitch = true
    const n = e.name
    if (!(typeof n === 'string' && Array.from(n).length >= 1 && Array.from(n).length <= 40)) {
      const em = e.email
      e.name = typeof em === 'string' && em ? Array.from(em).slice(0, 40).join('') : `Account ${i + 1}`
    }
  })

  return st
}

async function loadUnlocked(ctx: Ctx): Promise<State> {
  const st = defaultState() as unknown as Record<string, unknown>
  const cur = await readJson(ctx, paths(ctx).state)
  if (isObj(cur)) {
    for (const k of Object.keys(st)) {
      if (!(k in cur)) continue
      const v = cur[k]
      if (st[k] === null) {
        if (v === null || typeof v === 'string' || isObj(v)) st[k] = v
      } else if (k === 'version') {
        if (isInt(v)) st[k] = v
      } else if (isObj(v)) {
        st[k] = v
      }
    }
  }

  return normalize(st as unknown as State)
}

async function saveUnlocked(ctx: Ctx, st: State): Promise<void> {
  await ensureDir(ctx)
  normalize(st)
  await writeAtomic(ctx, paths(ctx).state, JSON.stringify(st, null, 2))
}

export async function load(ctx: Ctx): Promise<State> {
  await ensureDir(ctx)

  return withOwnLock(ctx, 'state', true, () => loadUnlocked(ctx))
}

export async function save(ctx: Ctx, st: State): Promise<void> {
  await ensureDir(ctx)
  await withOwnLock(ctx, 'state', true, () => saveUnlocked(ctx, st))
}

// Read-modify-write of the state file under the state lock. fn may change the state object it
// gets; it is saved after fn returns. When fn throws, nothing is saved.
export async function txn<T>(ctx: Ctx, fn: (st: State) => Promise<T> | T): Promise<T> {
  await ensureDir(ctx)

  return withOwnLock(ctx, 'state', true, async () => {
    const st = await loadUnlocked(ctx)
    const out = await fn(st)
    await saveUnlocked(ctx, st)

    return out
  })
}

type LeaseFile = { holder: string; expires: number }

const validLease = (cur: unknown, nowS: number): cur is LeaseFile =>
  isObj(cur) && typeof cur.holder === 'string' && typeof cur.expires === 'number' && cur.expires > nowS

// lease.json keeps `expires` in epoch seconds, as v1 wrote it.
export async function readLease(ctx: Ctx): Promise<{ holder: string; expiresAt: string } | null> {
  const cur = await readJson(ctx, paths(ctx).lease)
  const nowS = (await ctx.host.now()) / 1000

  return validLease(cur, nowS) ? { holder: cur.holder, expiresAt: iso(cur.expires * 1000) } : null
}

export async function lease(ctx: Ctx, holder: string, ttlSec: number, release: boolean): Promise<LeaseResult> {
  if (!holder || holder.length > 200) fail('usage', 'Bad lease holder.')
  await ensureDir(ctx)
  const path = paths(ctx).lease

  return withOwnLock(ctx, 'state', true, async () => {
    const nowS = (await ctx.host.now()) / 1000
    const cur = await readJson(ctx, path)
    const valid = validLease(cur, nowS)
    if (release) {
      if (valid && cur.holder === holder) {
        await ctx.host.remove(path)

        return { leader: false, holder: null, expiresAt: null }
      }
      if (valid) return { leader: false, holder: cur.holder, expiresAt: iso(cur.expires * 1000) }

      return { leader: false, holder: null, expiresAt: null }
    }
    if (!valid || cur.holder === holder) {
      const exp = nowS + ttlSec
      await writeAtomic(ctx, path, JSON.stringify({ holder, expires: exp }))

      return { leader: true, holder, expiresAt: iso(exp * 1000) }
    }

    return { leader: false, holder: cur.holder, expiresAt: iso(cur.expires * 1000) }
  })
}
