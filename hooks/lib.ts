// Pure helpers for the accounts mod. No engine, no JSX, no I/O.
import type { AccountsAccount, AccountsDoctor, AccountsLive, AccountsProbe, AccountsSettings, AccountsSnapshot, AccountsSwitchRecord, AccountsWindow } from '../types'
import type { RoomTotals } from './core/types'

export const FIVE_HOUR_MS = 5 * 3600000
export const WEEK_MS = 7 * 86400000
// After a switch, running sessions keep the old login for about 30 s (token cache) and one
// request can still be in flight: readings from them are not the new account's.
export const LIVE_SETTLE_MS = 60000

export const DEFAULT_SETTINGS: AccountsSettings = {
  auto: true,
  fiveHourPct: 90,
  weekPct: 95,
  checkMinutes: 5,
  cooldownMinutes: 10,
  notifyOnSwitch: true,
  showBand: true,
}

export const CHECK_MINUTES = [1, 5, 10, 15, 30] as const
export const COOLDOWN_MINUTES = [5, 10, 15, 30, 60] as const
export const PCT_MIN = 50
export const PCT_MAX = 99

const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const bool = (v: unknown): boolean => v === true
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const ms = (iso: string | null | undefined): number | undefined => {
  if (!iso) return undefined
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : undefined
}

// ---------- settings ----------

const snapTo = (v: unknown, list: readonly number[], def: number): number => {
  const n = num(v)
  if (n === null) return def
  let best = def
  let bestDist = Infinity
  for (const c of list) {
    const d = Math.abs(c - n)
    if (d < bestDist) {
      best = c
      bestDist = d
    }
  }

  return best
}

// Reads settings of any earlier shape ('settings-1' had only the first five fields).
export const normalizeSettings = (raw: unknown): AccountsSettings => {
  const r = isObj(raw) ? raw : {}
  const pct = (v: unknown, def: number) => {
    const n = num(v)

    return n === null ? def : clamp(Math.round(n), PCT_MIN, PCT_MAX)
  }
  const flag = (v: unknown, def: boolean) => (typeof v === 'boolean' ? v : def)

  return {
    auto: flag(r.auto, DEFAULT_SETTINGS.auto),
    fiveHourPct: pct(r.fiveHourPct, DEFAULT_SETTINGS.fiveHourPct),
    weekPct: pct(r.weekPct, DEFAULT_SETTINGS.weekPct),
    checkMinutes: snapTo(r.checkMinutes, CHECK_MINUTES, DEFAULT_SETTINGS.checkMinutes),
    cooldownMinutes: snapTo(r.cooldownMinutes, COOLDOWN_MINUTES, DEFAULT_SETTINGS.cooldownMinutes),
    notifyOnSwitch: flag(r.notifyOnSwitch, DEFAULT_SETTINGS.notifyOnSwitch),
    showBand: flag(r.showBand, DEFAULT_SETTINGS.showBand),
  }
}

export const stepPct = (cur: number, delta: number): number => clamp(Math.round(cur + delta), PCT_MIN, PCT_MAX)

// ---------- snapshot ----------

const toWindow = (v: unknown): AccountsWindow | null => {
  if (!isObj(v)) return null
  const pct = num(v.pct)
  if (pct === null) return null

  return { pct, resetsAt: str(v.resetsAt), status: str(v.status) }
}

const toProbe = (v: unknown): AccountsProbe | null => {
  if (!isObj(v)) return null
  const at = str(v.at)
  if (at === null) return null
  const e = isObj(v.error) ? v.error : null
  const error = e && typeof e.code === 'string' ? { code: e.code, message: str(e.message) ?? '' } : null

  return {
    at,
    ok: bool(v.ok),
    httpStatus: num(v.httpStatus),
    status: str(v.status),
    fiveHour: toWindow(v.fiveHour),
    week: toWindow(v.week),
    ...(Array.isArray(v.matchedLabels) ? { matchedLabels: v.matchedLabels.filter((label): label is string => typeof label === 'string' && LABEL_RE.test(label)) } : {}),
    representativeClaim: str(v.representativeClaim),
    resetsAt: str(v.resetsAt),
    error,
  }
}

const toAccount = (v: unknown, index: number): AccountsAccount | null => {
  if (!isObj(v)) return null
  const label = str(v.label)
  if (label === null || !LABEL_RE.test(label)) return null
  const email = str(v.email)
  const given = (str(v.name) ?? '').trim()
  const name = given !== '' ? given.slice(0, 40) : email !== null && email !== '' ? email.slice(0, 40) : `Account ${index + 1}`
  const order = num(v.order)

  return {
    label,
    name,
    autoSwitch: v.autoSwitch !== false,
    order: order === null ? index : order,
    email,
    accountUuid: str(v.accountUuid),
    organizationUuid: str(v.organizationUuid),
    organizationName: str(v.organizationName),
    subscription: str(v.subscription),
    isActive: bool(v.isActive),
    hasLogin: bool(v.hasLogin),
    hasToken: bool(v.hasToken),
    tokenExpiresAt: str(v.tokenExpiresAt),
    savedAt: str(v.savedAt),
    probe: toProbe(v.probe),
  }
}

const toSwitch = (v: unknown): AccountsSwitchRecord | null => {
  if (!isObj(v)) return null
  const at = str(v.at)
  const to = str(v.to)
  if (at === null || to === null) return null

  const block = str(v.blockFromUntil)

  return { at, from: str(v.from), to, reason: str(v.reason) ?? '', auto: bool(v.auto), blockFromUntil: block }
}

export const toSnapshot = (raw: unknown, fetchedAt: number): AccountsSnapshot | null => {
  if (!isObj(raw)) return null
  const accounts = (Array.isArray(raw.accounts) ? raw.accounts : [])
    .map((v, i) => toAccount(v, i))
    .filter((a): a is AccountsAccount => a !== null)
    .map((a, i) => ({ a, i }))
    .sort((x, y) => x.a.order - y.a.order || x.i - y.i)
    .map(x => x.a)
  const blocked: Record<string, string> = {}
  if (isObj(raw.blocked)) {
    for (const [k, v] of Object.entries(raw.blocked)) {
      if (LABEL_RE.test(k) && typeof v === 'string' && ms(v) !== undefined) blocked[k] = v
    }
  }
  const au = isObj(raw.activeUnsaved) ? { email: str(raw.activeUnsaved.email) } : null
  const active = str(raw.active)
  const st = isObj(raw.stores) ? { keychain: str(raw.stores.keychain), file: str(raw.stores.file) } : null
  const pk = isObj(raw.pendingKeychainSync) ? { label: str(raw.pendingKeychainSync.label), at: str(raw.pendingKeychainSync.at) } : null

  return {
    active: active !== null && accounts.some(a => a.label === active) ? active : null,
    activeUnsaved: au,
    signedIn: bool(raw.signedIn),
    accounts,
    lastSwitch: toSwitch(raw.lastSwitch),
    lastProbeAt: str(raw.lastProbeAt),
    blocked,
    stores: st,
    storeKind: raw.storeKind === 'keychain' || raw.storeKind === 'file' ? raw.storeKind : null,
    mirror: raw.mirror === true,
    pendingKeychainSync: pk,
    fetchedAt,
  }
}

export const liveFromRateLimits = (limits: { kind: string; percentUsed: number; resetsAt?: string }[], at: number): AccountsLive | null => {
  const find = (kind: string) => {
    const l = limits.find(x => x.kind === kind && Number.isFinite(x.percentUsed))

    return l ? { pct: l.percentUsed, resetsAt: l.resetsAt ?? null } : null
  }
  const fiveHour = find('five_hour')
  const week = find('seven_day')
  if (!fiveHour && !week) return null

  return { fiveHour, week, at }
}

// ---------- rule ----------

export type RuleUsage = {
  label: string
  name?: string
  autoSwitch: boolean
  rank: number
  fivePct?: number
  fiveResetsAt?: number
  weekPct?: number
  weekResetsAt?: number
  status?: string
  statusResetsAt?: number
  at?: number
  hasLogin: boolean
  hasToken: boolean
  tokenExpiresAt?: number
}

export const usageOf = (acc: AccountsAccount, live: AccountsLive | null, isActive: boolean, lastSwitchAtMs: number | undefined, now: number): RuleUsage => {
  const u: RuleUsage = { label: acc.label, name: acc.name, autoSwitch: acc.autoSwitch, rank: acc.order, hasLogin: acc.hasLogin, hasToken: acc.hasToken, tokenExpiresAt: ms(acc.tokenExpiresAt) }
  const p = acc.probe && acc.probe.ok ? acc.probe : null
  const probeAt = p ? ms(p.at) : undefined
  if (p) {
    u.at = probeAt
    if (p.fiveHour) {
      u.fivePct = p.fiveHour.pct
      u.fiveResetsAt = ms(p.fiveHour.resetsAt)
    }
    if (p.week) {
      u.weekPct = p.week.pct
      u.weekResetsAt = ms(p.week.resetsAt)
    }
    u.status = p.status ?? undefined
    u.statusResetsAt = ms(p.resetsAt)
  }
  if (isActive && live && live.at > (lastSwitchAtMs ?? 0) + LIVE_SETTLE_MS && live.at > (probeAt ?? 0)) {
    if (live.fiveHour) {
      u.fivePct = live.fiveHour.pct
      u.fiveResetsAt = ms(live.fiveHour.resetsAt)
    }
    if (live.week) {
      u.weekPct = live.week.pct
      u.weekResetsAt = ms(live.week.resetsAt)
    }
    u.at = live.at
  }
  if (u.fiveResetsAt !== undefined && u.fiveResetsAt <= now) {
    u.fivePct = 0
    u.fiveResetsAt = undefined
  }
  if (u.weekResetsAt !== undefined && u.weekResetsAt <= now) {
    u.weekPct = 0
    u.weekResetsAt = undefined
  }

  return u
}

const who = (u: RuleUsage): string => u.name ?? u.label

export type Decision = { kind: 'stay'; why: string } | { kind: 'switch'; to: string; reason: string; blockFromUntil: number }

export const decideSwitch = (input: {
  now: number
  active: string | null
  usages: RuleUsage[]
  settings: AccountsSettings
  lastSwitchAtMs?: number
  blocked: Record<string, number>
  maxProbeAgeMs?: number
}): Decision => {
  const { now, active, usages, settings, blocked } = input
  const maxAge = input.maxProbeAgeMs ?? 30 * 60000
  const cur = active === null ? undefined : usages.find(u => u.label === active)
  if (!cur) return { kind: 'stay', why: 'no active saved account' }

  const isRejected = (u: RuleUsage) => u.status === 'rejected' && (u.statusResetsAt ?? Infinity) > now
  let reason: string
  let blockFromUntil = now + FIVE_HOUR_MS
  if (isRejected(cur)) {
    const reset = cur.statusResetsAt ?? cur.fiveResetsAt
    reason = `${who(cur)} hit its limit${reset !== undefined ? ', resets ' + clockOrDay(reset, now) : ''}`
    if (reset !== undefined) blockFromUntil = reset
  } else if (cur.fivePct !== undefined && cur.fivePct >= settings.fiveHourPct) {
    reason = `${who(cur)} is at ${Math.round(cur.fivePct)}% of its 5-hour limit${cur.fiveResetsAt !== undefined ? ', resets ' + clock(cur.fiveResetsAt) : ''}`
    if (cur.fiveResetsAt !== undefined) blockFromUntil = cur.fiveResetsAt
  } else if (cur.weekPct !== undefined && cur.weekPct >= settings.weekPct) {
    reason = `${who(cur)} is at ${Math.round(cur.weekPct)}% of its weekly limit${cur.weekResetsAt !== undefined ? ', resets ' + dayClock(cur.weekResetsAt) : ''}`
    if (cur.weekResetsAt !== undefined) blockFromUntil = cur.weekResetsAt
  } else {
    return { kind: 'stay', why: 'under limits' }
  }

  if (input.lastSwitchAtMs && now - input.lastSwitchAtMs < settings.cooldownMinutes * 60000) return { kind: 'stay', why: 'cooldown' }

  let best: { label: string; score: number; rank: number } | null = null
  for (const u of usages) {
    if (u.label === active) continue
    if (!u.autoSwitch) continue
    if (!u.hasLogin || !u.hasToken) continue
    if (u.tokenExpiresAt !== undefined && u.tokenExpiresAt <= now) continue
    if (u.at === undefined || now - u.at > maxAge) continue
    if (u.fivePct === undefined || u.weekPct === undefined) continue
    if (isRejected(u)) continue
    if ((blocked[u.label] ?? 0) > now) continue
    if (u.fivePct >= settings.fiveHourPct || u.weekPct >= settings.weekPct) continue
    const score = Math.min(100 - u.fivePct, 100 - u.weekPct)
    const wins = best === null || score > best.score || (score === best.score && (u.rank < best.rank || (u.rank === best.rank && u.label < best.label)))
    if (wins) best = { label: u.label, score, rank: u.rank }
  }
  if (best === null) return { kind: 'stay', why: 'no account with room' }

  return { kind: 'switch', to: best.label, reason, blockFromUntil }
}

// ---------- room left ----------

// Room left of a window, 0 to 100, from the percent used.
export const roomPct = (usedPct: number): number => clamp(Number.isFinite(usedPct) ? Math.round(100 - usedPct) : 0, 0, 100)

// Semantic colours only for bars. The accent colour stays for the active account.
export const roomTone = (left: number): 'success' | 'warning' | 'error' => (left >= 30 ? 'success' : left >= 10 ? 'warning' : 'error')

// Room across accounts that have a reading. A key that expired or a limit that was hit counts as 0 left.
export const roomTotals = (usages: RuleUsage[], now: number): RoomTotals => {
  const t: RoomTotals = { five: { left: 0, of: 0 }, week: { left: 0, of: 0 } }
  for (const u of usages) {
    const dead = (u.tokenExpiresAt !== undefined && u.tokenExpiresAt <= now) || (u.status === 'rejected' && (u.statusResetsAt ?? Infinity) > now)
    if (u.fivePct !== undefined) {
      t.five.of += 1
      if (!dead) t.five.left += roomPct(u.fivePct) / 100
    }
    if (u.weekPct !== undefined) {
      t.week.of += 1
      if (!dead) t.week.left += roomPct(u.weekPct) / 100
    }
  }

  return t
}

export const freeText = (t: { left: number; of: number }): string => {
  if (t.of === 0) return 'no readings yet'
  const left = (Math.round(t.left * 10) / 10).toFixed(1).replace(/\.0$/, '')

  return `${left} of ${t.of} ${t.of === 1 ? 'account' : 'accounts'} free`
}

export const resetText = (t: number, now: number, isWeek: boolean): string => `resets ${isWeek ? dayClock(t) : clockOrDay(t, now)}`

// Band bar: filled cells = room left.
export const cellBar = (left: number, cells: number): string => {
  const n = Math.max(1, Math.floor(cells))
  const filled = clamp(Math.round((clamp(Number.isFinite(left) ? left : 0, 0, 100) / 100) * n), 0, n)

  return '▰'.repeat(filled) + '▱'.repeat(n - filled)
}

export const runOutAt = (pct: number, resetsAtMs: number, windowMs: number, now: number): number | null => {
  if (pct < 5 || resetsAtMs <= now) return null
  const start = resetsAtMs - windowMs
  const projected = start + ((now - start) * 100) / pct

  return projected < resetsAtMs ? projected : null
}

// ---------- drawing helpers ----------

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

export const bar = (pct: number, width: number): { whole: string; part: string; rest: string } => {
  const w = Math.max(1, Math.floor(width))
  const eighths = Math.round((clamp(Number.isFinite(pct) ? pct : 0, 0, 100) / 100) * w * 8)
  const whole = Math.floor(eighths / 8)
  const part = EIGHTHS[eighths - whole * 8] ?? ''

  return { whole: '█'.repeat(whole), part, rest: '░'.repeat(Math.max(0, w - whole - (part !== '' ? 1 : 0))) }
}

const two = (n: number) => String(n).padStart(2, '0')
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const clock = (t: number): string => {
  const d = new Date(t)

  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
export const dayClock = (t: number): string => `${DAYS[new Date(t).getDay()]} ${clock(t)}`
export const clockOrDay = (t: number, now: number): string => (Math.abs(t - now) <= 20 * 3600000 ? clock(t) : dayClock(t))

export const ago = (t: number, now: number): string => {
  const mins = Math.floor((now - t) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`

  return `${Math.floor(hours / 24)}d ago`
}

export const monthYear = (iso: string): string => {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)

  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export const fitBand = (nAccounts: number, maxRows: number): { rows: number; collapsed: boolean } => {
  const all = nAccounts + 1
  if (maxRows >= all) return { rows: all, collapsed: false }

  return { rows: Math.max(0, Math.min(2, maxRows)), collapsed: true }
}

// ---------- slash command ----------

export type Cmd =
  | { kind: 'open' }
  | { kind: 'auto'; on: boolean }
  | { kind: 'refresh' }
  | { kind: 'switch'; label: string }
  | { kind: 'error'; message: string }

export const COMMAND_HINT = '[auto on|off | refresh | switch <label>]'
const USAGE = `Usage: /accounts ${COMMAND_HINT}`

export const parseCommand = (args: string): Cmd => {
  const parts = args.trim().split(/\s+/).filter(p => p !== '')
  const [a, b] = parts
  if (parts.length === 0) return { kind: 'open' }
  if (a === 'auto' && parts.length === 2 && (b === 'on' || b === 'off')) return { kind: 'auto', on: b === 'on' }
  if (a === 'refresh' && parts.length === 1) return { kind: 'refresh' }
  if (a === 'switch' && parts.length === 2 && b !== undefined && LABEL_RE.test(b)) return { kind: 'switch', label: b }

  return { kind: 'error', message: USAGE }
}

// ---------- names ----------

// The trimmed name, or null when it is not 1 to 40 characters without control characters.
export const validName = (s: string): string | null => {
  const t = s.trim()
  if (t.length < 1 || t.length > 40) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(t)) return null

  return t
}

export const fitName = (name: string, width: number): string => {
  const chars = Array.from(name)

  return chars.length > width ? `${chars.slice(0, width - 1).join('')}…` : name.padEnd(width)
}

// ---------- sign-in links ----------

const SIGN_IN_URL = /^https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)(?:[/?#][^\s\u0000-\u001f]*)?$/

export const isSignInUrl = (url: string): boolean => url.length <= 2048 && SIGN_IN_URL.test(url)

const PLATFORM_NAMES: Record<string, string> = { darwin: 'macOS', linux: 'Linux' }

export const diagLine = (d: AccountsDoctor, sessionId: string): string => {
  const where = [d.keychain === 'present' ? 'keychain' : null, d.file === 'present' ? 'file' : null].filter((x): x is string => x !== null)
  const login = where.length === 0 ? 'no login found' : `login in ${where.join(' and ')}`
  const lease = d.leaseHolder === null ? 'no session checks limits' : d.leaseHolder === sessionId ? 'this session checks limits' : 'another session checks limits'

  return [
    `Claude Accounts ${d.version}`,
    `${PLATFORM_NAMES[d.platform] ?? d.platform} ${d.storeKind === 'keychain' ? 'keychain' : 'file store'}`,
    login,
    `file backup ${d.mirror ? 'on' : 'off'}`,
    lease,
  ].join(' · ')
}

// ---------- chips ----------

export type Chip = { text: string; tone: 'error' | 'warning' | 'dim' }

export const tokenDaysLeft = (a: AccountsAccount, now: number): number | null => {
  const t = ms(a.tokenExpiresAt)

  return a.hasToken && t !== undefined ? Math.ceil((t - now) / 86400000) : null
}

export const isLimitHit = (u: RuleUsage | undefined, now: number): boolean => u?.status === 'rejected' && (u.statusResetsAt ?? Infinity) > now

export const isKeyExpired = (u: RuleUsage | undefined, now: number): boolean => u?.tokenExpiresAt !== undefined && u.tokenExpiresAt <= now

const KEY_ERRORS = ['token_missing', 'token_expired', 'token_invalid']

export const needsKey = (a: AccountsAccount, u: RuleUsage | undefined, now: number): boolean => {
  const days = tokenDaysLeft(a, now)

  return !a.hasToken || isKeyExpired(u, now) || (days !== null && days <= 30) || (a.probe?.error !== null && a.probe?.error !== undefined && KEY_ERRORS.includes(a.probe.error.code))
}

export const accountChips = (a: AccountsAccount, u: RuleUsage | undefined, now: number, isBusy: boolean): Chip[] => {
  const chips: Chip[] = []
  if (isLimitHit(u, now)) chips.push({ text: 'Limit hit', tone: 'error' })
  if (!a.autoSwitch) chips.push({ text: 'Left out of auto-switch', tone: 'dim' })
  if (!a.hasToken) chips.push({ text: 'No limit key', tone: 'warning' })
  else if (isKeyExpired(u, now)) chips.push({ text: 'Key expired', tone: 'error' })
  else {
    const days = tokenDaysLeft(a, now)
    if (days !== null && days <= 30) chips.push({ text: `Key expires in ${days} ${days === 1 ? 'day' : 'days'}`, tone: 'warning' })
  }
  if (u?.at !== undefined && now - u.at > 15 * 60000) chips.push({ text: `Checked ${ago(u.at, now)}`, tone: 'dim' })
  if (isBusy) chips.push({ text: 'Switching…', tone: 'warning' })

  return chips
}
