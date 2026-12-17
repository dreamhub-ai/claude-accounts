// Everything that touches the engine or the core: shared state and the actions the band and the
// pane run. The core (hooks/core) does the work and owns every secret; this file calls it
// directly and keeps only non-secret results. No external program of ours: nothing to install.
import { atom, read, update } from 'claude-code'

import type { AccountsLive, AccountsRuntime, AccountsSettings, AccountsSnapshot, AccountsTokenFlow, AccountsView } from '../types'
import type { Config, Ctx, DoctorResult, Engine, HelperConstants, HelperExports, Host, ReadAll, Tick } from './core/types'
import { friendlyError } from './copy'
import type { ErrorContext } from './copy'
import { resolveConfig, setDiagSink } from './core/config'
import { isHelperError } from './core/errors'
import { holdFrom, holdKeeps, nextAddStep, noticeFrom } from './core/flows'
import type { Hold } from './core/flows'
import { makeHost } from './core/host'
import * as ops from './core/ops'
import { findClaude, runToken, sendCode } from './core/setupToken'
import { DEFAULT_SETTINGS, decideSwitch, isLimitHit, isSignInUrl, normalizeSettings, toSnapshot, usageOf, validName } from './lib'

export type { Engine, Tick }

export const PANE_ID = 'claude-accounts'
export const PANE_TITLE = 'Claude Accounts'

export const DEFAULT_VIEW: AccountsView = {
  tab: 'accounts',
  renaming: null,
  nameError: null,
  removing: null,
  menu: null,
  saving: false,
  checking: false,
  advanced: false,
  tokenError: null,
  flash: {},
  doctor: null,
  denyRule: null,
  doctorFailed: false,
  confirmReset: false,
  secretsNote: false,
}

export const snapshot = atom({ plugin: 'account-switcher', key: 'snapshot' } as const, null, { shape: 'snapshot-2' })
export const live = atom({ plugin: 'account-switcher', key: 'live' } as const, null)
export const settings = atom({ plugin: 'account-switcher', key: 'settings' } as const, DEFAULT_SETTINGS, { shape: 'settings-2' })
export const busy = atom({ plugin: 'account-switcher', key: 'busy' } as const, null)
export const error = atom({ plugin: 'account-switcher', key: 'error' } as const, null)
export const runtime = atom({ plugin: 'account-switcher', key: 'runtime' } as const, null)
export const tokenFlow = atom({ plugin: 'account-switcher', key: 'tokenFlow' } as const, null)
export const view = atom({ plugin: 'account-switcher', key: 'view' } as const, DEFAULT_VIEW)
export const addFlow = atom({ plugin: 'account-switcher', key: 'addFlow' } as const, null)
export const notice = atom({ plugin: 'account-switcher', key: 'notice' } as const, null)

const STORE_SNAPSHOT = 'snapshot'
const STORE_SETTINGS = 'settings'
const STORE_GATE = 'gate'
const STORE_HOLD = 'hold'
const STORE_DISMISSED = 'noticeDismissedAt'
const TICK_MS = 60000
const ADD_POLL_MS = 2000
const LIVE_GAP_MS = 60000
const LEASE_TTL_MIN_SEC = 300
const MIN_FORCED_GAP_MS = 2 * 60000
const NO_ROOM_BACKOFF_MS = 15 * 60000
const FLASH_MS = 3000
const TOKEN_TIMEOUT_MS = 600000
const HOLD_FALLBACK_MS = 5 * 3600000
const DEMO_TICK_MS = 10000 // demo mode checks every 10 seconds, so a recording does not wait

type Gate = { attemptAt: number; backoffUntil: number }
type Result<T> = { ok: true; value: T } | { ok: false; code: string }

// Hot reload resets module memory: durable state is restored in session.start
let switching = false
let activeTick: { startedAt: number; manual: boolean } | null = null
const TICK_WATCHDOG_MS = 5 * 60000 // a check that has run this long is stuck: let the next one start
let seenSwitchAt = ''
let seenInit = false
let lastLiveTrigger = 0
let flashCounter = 0
let tokenActive: number | null = null // id of the key sign-in that is running, null when none
let tokenRunId = 0
let tokenCancelledUpTo = 0 // every run with an id up to this one was cancelled
let tokenCancel: (() => void) | null = null
let addGen = 0 // a newer or cancelled add flow makes older steps stop
let addPolling = false
let demo = false // demo mode (CLAUDE_ACCOUNTS_DEMO): mock data, no keychain, no network, nothing real runs
// Demo keeps its own saved values apart from the real ones, per demo folder, so each fresh seed starts clean.
let demoPrefix = 'demo-'
export const sk = (name: string): string => (demo ? demoPrefix : '') + name
let hostCache: Host | null = null
let cfgCache: Config | null = null
let runtimeLook: Promise<AccountsRuntime> | null = null
let queue: Promise<unknown> = Promise.resolve()

export const resetModuleState = (): void => {
  switching = false
  activeTick = null
  tokenActive = null
  tokenCancelledUpTo = tokenRunId
  tokenCancel = null
  addGen += 1
  addPolling = false
  seenInit = false
  lastLiveTrigger = 0
}

// ---------- core access ----------

async function getCtx($: Engine): Promise<Ctx> {
  setDiagSink(text => $.ui.log('claude-accounts: ' + text, { to: 'debug' }))
  if (hostCache === null) {
    hostCache = await makeHost($)
    demo = hostCache.demoDir !== undefined
    if (demo) {
      let h = 0
      for (const ch of hostCache.home) h = (h * 31 + ch.charCodeAt(0)) >>> 0
      demoPrefix = `demo-${h.toString(36)}-`
    }
    if (demo) $.ui.log('claude-accounts: demo mode, data from ' + hostCache.home, { to: 'debug' })
  }
  cfgCache ??= await resolveConfig(hostCache)

  return { host: hostCache, cfg: cfgCache }
}

// A core call as a value: a refusal is its code, anything else is 'internal'. The text of an error
// that is not ours is never kept: it could carry something that must not be shown.
async function call<T>($: Engine, fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn(await getCtx($)) }
  } catch (e) {
    return { ok: false, code: isHelperError(e) ? e.code : 'internal' }
  }
}

// Calls that change something run one after the other, so two presses never collide.
function mutate<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => undefined)

  return run
}

// ---------- runtime ----------

// True in demo mode. Asks the host first, so the answer is known before any saved value is read.
export async function isDemo($: Engine): Promise<boolean> {
  await getCtx($)

  return demo
}

export function initRuntime($: Engine): Promise<AccountsRuntime> {
  runtimeLook ??= (async (): Promise<AccountsRuntime> => {
    let result: AccountsRuntime
    try {
      const ctx = await getCtx($)
      result = { platform: ctx.host.platform, storeKind: ctx.cfg.storeKind, claudeFound: (await findClaude(ctx)) !== null }
    } catch (e) {
      result = { error: isHelperError(e) ? e.code : 'internal' }
    }
    await update($, runtime, () => result)

    return result
  })().finally(() => {
    runtimeLook = null
  })

  return runtimeLook
}

export async function recheck($: Engine): Promise<void> {
  hostCache = null
  cfgCache = null
  await initRuntime($)
  await loadDiagnostics($)
  await refreshList($)
}

// ---------- view, flash, errors ----------

export async function setView($: Engine, patch: Partial<AccountsView>): Promise<void> {
  await update($, view, v => ({ ...v, ...patch }))
}

// A short message next to the control that caused it. A success is gone after three seconds.
// An error stays until the person dismisses it or does the next thing on that control,
// because it says what to do and they may have looked away.
export async function flash($: Engine, key: string, text: string, tone: 'ok' | 'error' = 'ok'): Promise<void> {
  flashCounter += 1
  const id = flashCounter
  await update($, view, v => ({ ...v, flash: { ...v.flash, [key]: { text, tone, id } } }))
  if (tone === 'error') return
  $.clock.after(FLASH_MS, () => {
    void update($, view, v => {
      const f = v.flash[key]
      if (!f || f.id !== id) return v
      const rest = { ...v.flash }
      delete rest[key]

      return { ...v, flash: rest }
    })
  })
}

export async function clearFlash($: Engine, key: string): Promise<void> {
  await update($, view, v => {
    if (!(key in v.flash)) return v
    const rest = { ...v.flash }
    delete rest[key]

    return { ...v, flash: rest }
  })
}

export async function setError($: Engine, code: string, ctx: ErrorContext = {}): Promise<void> {
  await update($, error, () => friendlyError(code, ctx))
}

export const nameOf = (snap: AccountsSnapshot | null, label: string): string => snap?.accounts.find(a => a.label === label)?.name ?? label

export async function openPane($: Engine, tab: 'accounts' | 'settings' = 'accounts'): Promise<void> {
  await setView($, { tab })
  await $.ui.open({ id: PANE_ID, title: PANE_TITLE, focus: true, rows: 24, columns: 72 }).catch(() => undefined)
  void refreshList($)
}

// ---------- settings ----------

// Settings are shared between sessions through the store: re-read them, never trust a copy held across an await.
export async function loadSettings($: Engine): Promise<AccountsSettings> {
  const got = await $.store.get(sk(STORE_SETTINGS)).then(
    v => ({ ok: true as const, v }),
    () => ({ ok: false as const }),
  )
  const s = got.ok ? normalizeSettings(got.v) : await read($, settings)
  await update($, settings, () => s)

  return s
}

// Change applies at once: normalize, show, store, then say so next to the control.
export async function changeSettings($: Engine, patch: Partial<AccountsSettings>, flashKey: string, okText = 'Saved'): Promise<void> {
  const cur = await loadSettings($)
  const next = normalizeSettings({ ...cur, ...patch })
  await update($, settings, () => next)
  const stored = await $.store.set(sk(STORE_SETTINGS), next).then(
    () => true,
    () => false,
  )
  await flash($, flashKey, stored ? okText : 'Could not save this. Try again.', stored ? 'ok' : 'error')
  $.ui.invalidate('ui.render')
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

async function loadGate($: Engine): Promise<Gate> {
  const raw = await $.store.get(sk(STORE_GATE)).catch(() => undefined)
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}

  return { attemptAt: num(o.attemptAt), backoffUntil: num(o.backoffUntil) }
}

async function saveGate($: Engine, gate: Gate): Promise<void> {
  await $.store.set(sk(STORE_GATE), gate).catch(() => undefined)
}

async function loadHold($: Engine): Promise<Hold | null> {
  const raw = await $.store.get(sk(STORE_HOLD)).catch(() => undefined)
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>

  return typeof o.label === 'string' && typeof o.until === 'number' && Number.isFinite(o.until) ? { label: o.label, until: o.until } : null
}

// ---------- list, switch, tick ----------

export async function refreshList($: Engine): Promise<AccountsSnapshot | null> {
  const s = await loadSettings($)
  const r = await call($, ctx => ops.listAccounts(ctx))
  if (!r.ok) {
    await setError($, r.code)

    return null
  }
  const snap = toSnapshot(r.value, await $.clock.now())
  if (!snap) return null
  await update($, snapshot, () => snap)
  $.store.set(sk(STORE_SNAPSHOT), snap).catch(() => undefined)
  await update($, error, () => null)
  const dismissed = await $.store.get(sk(STORE_DISMISSED)).catch(() => null)
  const n = noticeFrom(r.value.lastSwitch, typeof dismissed === 'string' ? dismissed : null, label => nameOf(snap, label))
  await update($, notice, () => n)
  const at = snap.lastSwitch?.at ?? ''
  // A switch made elsewhere gets a toast, unless the notice already tells about it.
  if (seenInit && snap.lastSwitch && at > seenSwitchAt && s.notifyOnSwitch && n === null) {
    $.ui.toast(`Switched to ${nameOf(snap, snap.lastSwitch.to)}: ${snap.lastSwitch.reason} · running sessions follow within about 30 s`)
  }
  if (at > seenSwitchAt) seenSwitchAt = at
  seenInit = true

  return snap
}

export const markSeen = (at: string): void => {
  seenSwitchAt = at
  seenInit = true
}

const isoOf = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

export async function doSwitch($: Engine, label: string, opts: { auto?: boolean; reason?: string; expectFrom?: string; blockUntil?: number }): Promise<void> {
  if (switching) return
  switching = true
  try {
    const s = await loadSettings($)
    if (opts.auto && !s.auto) return
    await update($, busy, () => label)
    const r = await mutate(() =>
      call($, ctx =>
        ops.switchTo(ctx, label, {
          reason: (opts.reason ?? 'switched by hand').slice(0, 200),
          expectFrom: opts.expectFrom ?? null,
          auto: opts.auto === true,
          minGapSec: s.cooldownMinutes * 60,
          blockUntil: opts.blockUntil ? isoOf(opts.blockUntil) : null,
        }),
      ),
    )
    if (r.ok) {
      if (r.value.at > seenSwitchAt) seenSwitchAt = r.value.at
      const snap = await refreshList($)
      const cur = snap ?? (await read($, snapshot))
      const name = nameOf(cur, label)
      if (s.notifyOnSwitch) {
        if (opts.auto) $.ui.toast(`${r.value.from ? nameOf(cur, r.value.from) : 'The account'} is almost full. Switched to ${name}.`)
        else $.ui.toast(`Switched to ${name} · running sessions follow within about 30 s`)
      }
      if (!opts.auto) await flash($, `card-${label}`, `Switched to ${name}. Running sessions follow within about 30 s.`)
    } else {
      const ctx = { minutes: s.cooldownMinutes, isSwitch: true }
      await setError($, r.code, ctx)
      const isQuiet = opts.auto === true && (r.code === 'cooldown' || r.code === 'active_changed')
      if (opts.auto && !isQuiet) $.ui.toast(friendlyError(r.code, ctx))
      if (!opts.auto) await flash($, `card-${label}`, friendlyError(r.code, ctx), 'error')
    }
  } finally {
    switching = false
    await update($, busy, () => null)
  }
}

// Back to the account the automatic switch left. The account is then held: auto-switch leaves it
// alone until the block the switch set on it ends, unless it really hits its limit.
export async function undoSwitch($: Engine): Promise<void> {
  const n = await read($, notice)
  if (n === null || switching) return
  switching = true
  try {
    const snap = await read($, snapshot)
    const rec = snap?.lastSwitch ?? null
    await update($, busy, () => n.from)
    const r = await mutate(() => call($, ctx => ops.switchTo(ctx, n.from, { expectFrom: n.to, reason: 'Undo: back to ' + n.fromName })))
    if (!r.ok) {
      await flash($, 'notice', friendlyError(r.code, { isSwitch: true }), 'error')

      return
    }
    const now = await $.clock.now()
    const hold = rec !== null && rec.at === n.at ? holdFrom(rec, now) : { label: n.from, until: now + HOLD_FALLBACK_MS }
    await $.store.set(sk(STORE_HOLD), hold).catch(() => undefined)
    await $.store.set(sk(STORE_DISMISSED), n.at).catch(() => undefined)
    if (r.value.at > seenSwitchAt) seenSwitchAt = r.value.at
    await update($, notice, () => null)
    $.ui.toast(`Back on ${n.fromName}.`)
    await refreshList($)
  } finally {
    switching = false
    await update($, busy, () => null)
  }
}

export async function dismissSwitchNotice($: Engine): Promise<void> {
  const n = await read($, notice)
  if (n === null) return
  await $.store.set(sk(STORE_DISMISSED), n.at).catch(() => undefined)
  await update($, notice, () => null)
}

async function ruleInputs($: Engine, snap: AccountsSnapshot) {
  const now = await $.clock.now()
  const liveNow = await read($, live)
  const lastSwitchAtMs = snap.lastSwitch ? Date.parse(snap.lastSwitch.at) : undefined
  const switchedAt = Number.isFinite(lastSwitchAtMs) ? lastSwitchAtMs : undefined
  const usages = snap.accounts.map(a => usageOf(a, liveNow, a.label === snap.active, switchedAt, now))
  const blocked: Record<string, number> = {}
  for (const [k, v] of Object.entries(snap.blocked)) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) blocked[k] = t
  }

  return { now, switchedAt, usages, blocked }
}

// Only the lease holder runs background checks and auto-switches. Any session can check on demand.
// Any session with keychain access can still finish a pending switch.
export async function tick($: Engine, kind: Tick): Promise<void> {
  const t0 = await $.clock.now()
  // A click during a timer tick upgrades that check, even if it would otherwise skip probing.
  if (activeTick && t0 - activeTick.startedAt < TICK_WATCHDOG_MS) {
    if (kind === 'manual' && !activeTick.manual) {
      activeTick.manual = true
      await setView($, { checking: true })
    }

    return
  }
  const run = { startedAt: t0, manual: kind === 'manual' }
  activeTick = run
  try {
    if (run.manual) await setView($, { checking: true })
    const listed = await refreshList($)
    const s = await loadSettings($)
    const kcState = listed?.stores?.keychain ?? 'unknown'
    const canOpenKeychain = listed?.storeKind === 'keychain' && (kcState === 'present' || kcState === 'absent')
    const needsKeychainSync = !!listed?.pendingKeychainSync && canOpenKeychain
    const sessionId = await $.session.id()
    const lease = await call($, ctx => ops.lease(ctx, sessionId, Math.max(s.checkMinutes * 60 + 120, LEASE_TTL_MIN_SEC), false))
    const isLeader = lease.ok && lease.value.leader
    // Keep the saved copy of the active login current (tokens rotate; /login would lose the newest one).
    if (isLeader || run.manual || needsKeychainSync) await mutate(() => call($, ctx => ops.saveActive(ctx)))
    if (!isLeader && !run.manual) return

    const snap0 = await read($, snapshot)
    const now0 = await $.clock.now()
    const last = snap0?.lastProbeAt ? Date.parse(snap0.lastProbeAt) : NaN
    const gate = await loadGate($)
    const sinceAttempt = now0 - gate.attemptAt
    const checkMs = demo ? DEMO_TICK_MS : s.checkMinutes * 60000
    const isStale = !Number.isFinite(last) || now0 - last >= checkMs
    const isDue =
      run.manual ||
      (kind === 'timer' && isStale && sinceAttempt >= checkMs) ||
      (kind === 'live' && sinceAttempt >= MIN_FORCED_GAP_MS && now0 >= gate.backoffUntil)
    if (!isDue) return

    if (isLeader) await saveGate($, { ...gate, attemptAt: now0 })
    const probed = await call($, ctx => ops.probeAll(ctx))
    if (!probed.ok) {
      await setError($, probed.code)
      if (run.manual) $.ui.toast(friendlyError(probed.code))

      return
    }
    const snap = await refreshList($)
    if (run.manual) {
      const results = Object.values(probed.value.probes)
      const count = results.filter(p => p.ok).length
      if (!snap) $.ui.toast('Could not reload account limits.')
      else if (!results.length) $.ui.toast('No saved accounts to check.')
      else $.ui.toast(`Refreshed ${count} of ${results.length} accounts.` + (count < results.length ? ' See /accounts for details.' : ''))
    }
    if (!isLeader) return
    // The probe took a while: take the settings again, they may have changed meanwhile.
    const fresh = await loadSettings($)
    if (!snap || !fresh.auto) return

    const { now, switchedAt, usages, blocked } = await ruleInputs($, snap)
    // After Undo the account is held: no switch away from it until its block ends or it hits its limit.
    const current = usages.find(u => u.label === snap.active)
    if (holdKeeps(await loadHold($), snap.active, isLimitHit(current, now), now)) return
    const decision = decideSwitch({ now, active: snap.active, usages, settings: fresh, lastSwitchAtMs: switchedAt, blocked })
    if (decision.kind === 'switch') {
      await doSwitch($, decision.to, { auto: true, reason: decision.reason, expectFrom: snap.active ?? undefined, blockUntil: decision.blockFromUntil })
    } else if (decision.why === 'no account with room') {
      await saveGate($, { attemptAt: now0, backoffUntil: now + NO_ROOM_BACKOFF_MS })
    }
  } finally {
    if (activeTick === run) {
      activeTick = null
      if (run.manual) await setView($, { checking: false })
    }
  }
}

export function startTimers($: Engine, firstTickMs: number): void {
  $.clock.every(ADD_POLL_MS, () => void pollAdd($))
  $.clock.every(demo ? DEMO_TICK_MS : TICK_MS, () => void tick($, 'timer'))
  $.clock.after(firstTickMs, () => void tick($, 'timer'))
}

// A live reading over a threshold asks for a check at once, at most once a minute.
export async function maybeLiveTrigger($: Engine, isOver: boolean, now: number): Promise<void> {
  const snap = await read($, snapshot)
  if (snap?.active && isOver && now - lastLiveTrigger > LIVE_GAP_MS) {
    lastLiveTrigger = now
    $.clock.after(0, () => void tick($, 'live'))
  }
}

// ---------- account actions ----------

// Runs a core call for one card and shows what happened inside that card.
async function cardAction<T>($: Engine, label: string, fn: (ctx: Ctx) => Promise<T>, okText: string | null): Promise<boolean> {
  await clearFlash($, `card-${label}`)
  const r = await mutate(() => call($, fn))
  if (r.ok) {
    await refreshList($)
    if (okText !== null) await flash($, `card-${label}`, okText)

    return true
  }
  await flash($, `card-${label}`, friendlyError(r.code), 'error')

  return false
}

export async function renameAccount($: Engine, label: string, raw: string): Promise<void> {
  const name = validName(raw)
  if (name === null) {
    await setView($, { nameError: friendlyError('bad_name') })

    return
  }
  // The field stays open on any failure, with what was typed and the reason under it.
  const r = await mutate(() => call($, ctx => ops.rename(ctx, label, name)))
  if (!r.ok) {
    await setView($, { nameError: friendlyError(r.code) })

    return
  }
  await setView($, { renaming: null, nameError: null })
  await refreshList($)
  await flash($, `card-${label}`, 'Renamed')
}

export async function setAutoSwitch($: Engine, label: string, on: boolean): Promise<void> {
  await cardAction($, label, ctx => ops.setAuto(ctx, label, on), on ? 'Can be picked by auto-switch' : 'Left out of auto-switch')
}

export async function moveAccount($: Engine, label: string, delta: -1 | 1): Promise<void> {
  const snap = await read($, snapshot)
  if (!snap) return
  const labels = snap.accounts.map(a => a.label)
  const i = labels.indexOf(label)
  const j = i + delta
  const a = labels[i]
  const b = labels[j]
  if (i < 0 || a === undefined || b === undefined) return
  labels[i] = b
  labels[j] = a
  await cardAction($, label, ctx => ops.setOrder(ctx, labels), 'Moved')
}

export async function removeAccount($: Engine, label: string): Promise<void> {
  const name = nameOf(await read($, snapshot), label)
  await setView($, { removing: null, menu: null })
  const done = await cardAction($, label, ctx => ops.remove(ctx, label), null)
  if (done) await flash($, 'pane', `Removed ${name}. Its saved login and limit key were deleted.`)
}

// Saves the login Claude Code is signed in to, then gets its limit key right away.
export async function saveCurrent($: Engine): Promise<void> {
  await setView($, { saving: true })
  try {
    const r = await mutate(() => call($, ctx => ops.save(ctx)))
    if (!r.ok) {
      const snap = await read($, snapshot)
      await setError($, r.code, { name: snap?.accounts.find(a => a.isActive)?.name })

      return
    }
    await update($, error, () => null)
    if (!r.value.hasToken) void startToken($, r.value.label)
    const snap = await refreshList($)
    // Linux keeps saved logins in a plain file any program of yours can read: say so right away.
    if (snap?.storeKind === 'file') {
      await loadMirror($)
      await setView($, { secretsNote: true })
    }
  } finally {
    await setView($, { saving: false })
  }
}

// ---------- add account (one click) ----------

const addNow = (gen: number): boolean => gen === addGen

async function setAdd($: Engine, gen: number, patch: Partial<NonNullable<Awaited<ReturnType<typeof readAdd>>>>): Promise<void> {
  if (!addNow(gen)) return
  await update($, addFlow, f => (f ? { ...f, ...patch } : f))
}

async function readAdd($: Engine) {
  return read($, addFlow)
}

async function failAdd($: Engine, gen: number, code: string): Promise<void> {
  await setAdd($, gen, { phase: 'failed', errorCode: code })
}

// Claude's own /login, started by the mod. A plugin-submitted "/login" prompt is only text for the
// model; $.command.run is the call that runs a slash command. When that is not possible the mod puts
// "/login" in the prompt box and the person only presses Enter.
async function startLogin($: Engine, gen: number): Promise<void> {
  if (demo) return // demo mode never starts a real sign-in
  const fallback = async (): Promise<void> => {
    const r = await $.prompt.fill({ text: '/login' }).catch(() => ({ isFilled: false }))
    if (r.isFilled) await setAdd($, gen, { phase: 'press-enter' })
    else await failAdd($, gen, 'login_not_started')
  }
  const cmds = await $.command.list().catch(() => null)
  if (cmds !== null && cmds.some(c => c.name === 'login')) {
    // Not awaited: an interactive command may hold its promise until the dialog closes.
    void $.command.run({ command: 'login' }).catch(() => fallback())

    return
  }
  await fallback()
}

export async function addAccount($: Engine): Promise<void> {
  const cur = await readAdd($)
  if (cur !== null && cur.phase !== 'failed') return
  addGen += 1
  const gen = addGen
  const startedAt = await $.clock.now()
  const previous = cur
  await update($, addFlow, () => ({ phase: 'prepare' as const, startedAt, baselineUuid: null, label: null, errorCode: null }))
  // Keep the login Claude Code has now, so /login cannot lose it.
  const st = await call($, ctx => ops.status(ctx))
  if (!st.ok) return failAdd($, gen, st.code)
  // Try again after a failure past the sign-in: the new login is already the signed-in one and not saved
  // yet. Go on from there; a second /login would wait for a login that never changes.
  const failedAfterLogin = previous !== null && previous.errorCode !== 'login_timeout' && previous.errorCode !== 'login_not_started'
  if (failedAfterLogin && st.value.signedIn && !st.value.isSaved && st.value.accountUuid !== previous.baselineUuid) {
    await finishAdd($, gen)

    return
  }
  if (st.value.signedIn) {
    const isSaved = st.value.isSaved
    const kept = await mutate(() => call($, async ctx => (isSaved ? await ops.saveActive(ctx) : await ops.save(ctx))))
    if (!kept.ok) return failAdd($, gen, kept.code)
    await refreshList($)
  }
  if (!addNow(gen)) return
  await setAdd($, gen, { baselineUuid: st.value.accountUuid, phase: 'signin' })
  await startLogin($, gen)
}

// Every 2 seconds while the sign-in runs: has a new login appeared?
async function pollAdd($: Engine): Promise<void> {
  if (addPolling) return
  const f = await readAdd($)
  if (f === null || (f.phase !== 'signin' && f.phase !== 'press-enter')) return
  addPolling = true
  const gen = addGen
  try {
    const now = await $.clock.now()
    const st = await call($, ctx => ops.status(ctx))
    const step = nextAddStep(f, st.ok ? st.value : null, now)
    if (step.kind === 'wait' || !addNow(gen)) return
    if (step.kind === 'timeout') return await failAdd($, gen, 'login_timeout')
    if (step.kind === 'already-saved') {
      const r = await mutate(() => call($, ctx => ops.saveActive(ctx)))
      await update($, addFlow, cur => (addNow(gen) ? null : cur))
      await refreshList($)
      if (r.ok) await flash($, 'pane', 'That account was already saved. You are using it now.')

      return
    }
    await finishAdd($, gen)
  } finally {
    addPolling = false
  }
}

// The new login is the signed-in one: save it, then get its limit key. Claude writes the config file
// and its credential stores separately, so for a moment the stores can still hold the old login:
// those answers are tried again a few times before the flow gives up.
const SAVE_RETRY_CODES = ['not_signed_in', 'login_mismatch', 'unsaved_active']
const SAVE_TRIES = 5
const SAVE_RETRY_MS = 1500

async function finishAdd($: Engine, gen: number): Promise<void> {
  await setAdd($, gen, { phase: 'saving' })
  let saved = await mutate(() => call($, ctx => ops.save(ctx)))
  for (let i = 1; !saved.ok && SAVE_RETRY_CODES.includes(saved.code) && i < SAVE_TRIES; i++) {
    await $.clock.sleep(SAVE_RETRY_MS)
    if (!addNow(gen)) return
    saved = await mutate(() => call($, ctx => ops.save(ctx)))
  }
  if (!saved.ok) return await failAdd($, gen, saved.code)
  await setAdd($, gen, { phase: 'key', label: saved.value.label })
  await refreshList($)
  if (!addNow(gen)) return
  // The limit key: a browser window opens; an error stays on the key card as always.
  await startToken($, saved.value.label)
  await update($, addFlow, cur => (addNow(gen) ? null : cur))
}

export async function cancelAddAccount($: Engine): Promise<void> {
  const f = await readAdd($)
  addGen += 1
  if (f !== null && f.phase === 'key') await cancelToken($)
  await update($, addFlow, () => null)
}

// ---------- limit key (browser sign-in run by the core) ----------

export async function startToken($: Engine, label: string): Promise<void> {
  if (tokenActive !== null) return
  tokenRunId += 1
  const id = tokenRunId
  tokenActive = id
  const isCancelled = () => id <= tokenCancelledUpTo
  const startedAt = await $.clock.now()
  await update($, tokenFlow, (): AccountsTokenFlow => ({ label, phase: 'starting', url: null, startedAt }))
  await setView($, { tokenError: null })
  let cancel: () => void = () => undefined
  const cancelled = new Promise<void>(resolve => {
    cancel = resolve
  })
  tokenCancel = cancel
  if (isCancelled()) cancel()
  const set = (phase: AccountsTokenFlow['phase'], url?: string) =>
    update($, tokenFlow, (f): AccountsTokenFlow | null => (f ? { ...f, phase, url: url ?? f.url } : f))
  let failCode: string | null = null
  try {
    const r = await call($, ctx =>
      runToken(ctx, label, {
        timeoutMs: TOKEN_TIMEOUT_MS,
        cancelled,
        onEvent: async ev => {
          if (isCancelled()) return
          if (ev.event === 'started') await set('starting')
          else if (ev.event === 'url' && isSignInUrl(ev.url)) await set('browser', ev.url)
          else if (ev.event === 'verifying') await set('verifying')
        },
      }),
    )
    if (!r.ok) failCode = r.code
  } finally {
    // A cancelled run may end after a newer one started: it must not touch the newer one.
    if (tokenActive === id) tokenActive = null
    if (tokenCancel === cancel) tokenCancel = null
  }
  if (isCancelled()) return
  await update($, tokenFlow, () => null)
  if (failCode === null) {
    await flash($, `card-${label}`, 'Limit key saved')
    await refreshList($)

    return
  }
  if (failCode === 'cancelled') return
  await setView($, { tokenError: { label, code: failCode } })
}

// Headless sign-in: the browser shows a code; the person pastes it in the pane and it goes to the
// running limit-key step. Feedback is a toast, so no state is kept for it.
export async function sendTokenCode($: Engine, code: string): Promise<void> {
  try {
    await sendCode(code)
    $.ui.toast('Code sent. Finishing the limit key…')
  } catch (e) {
    $.ui.toast(isHelperError(e) ? e.message : 'The code could not be sent. Try again.')
  }
}

export async function cancelToken($: Engine): Promise<void> {
  tokenCancelledUpTo = tokenRunId
  tokenActive = null
  const c = tokenCancel
  tokenCancel = null
  await update($, tokenFlow, () => null)
  await setView($, { tokenError: null })
  if (c !== null) c()
}

// ---------- advanced ----------

export async function loadDiagnostics($: Engine): Promise<void> {
  const r = await call($, ctx => ops.doctor(ctx))
  const d = r.ok ? toDoctor(r.value) : null
  await setView($, { doctor: d, doctorFailed: d === null })
}

const toDoctor = (d: DoctorResult) => ({
  version: d.version,
  platform: d.platform,
  storeKind: d.storeKind,
  claudeFound: d.claudeFound,
  keychain: d.stores.keychain,
  file: d.stores.file,
  mirror: d.mirror,
  leaseHolder: d.leaseHolder,
  journalPending: d.journalPending,
  accounts: d.accounts,
})

export async function loadMirror($: Engine): Promise<void> {
  const r = await call($, ctx => ops.mirror(ctx, 'status'))
  if (!r.ok) return
  await setView($, { denyRule: r.value.denyRule })
}

export async function setMirror($: Engine, on: boolean): Promise<void> {
  const r = await mutate(() => call($, ctx => ops.mirror(ctx, on ? 'on' : 'off')))
  if (!r.ok) {
    await flash($, 'mirror', friendlyError(r.code), 'error')

    return
  }
  await flash($, 'mirror', on ? 'On' : 'Off')
  await refreshList($)
  await loadMirror($)
  await loadDiagnostics($)
}

export async function releaseLease($: Engine, sessionId: string): Promise<void> {
  await call($, ctx => ops.lease(ctx, sessionId, 0, true))
}

export async function resetForSession($: Engine, s: AccountsSettings, snap: AccountsSnapshot | null): Promise<void> {
  await update($, settings, () => s)
  if (snap) await update($, snapshot, () => snap)
  await update($, tokenFlow, () => null)
  await update($, addFlow, () => null)
  await update($, notice, () => null)
  await update($, view, () => DEFAULT_VIEW)
}

export async function setLive($: Engine, l: AccountsLive): Promise<void> {
  if (demo) return // the real session's limits are not the mock accounts' limits
  await update($, live, () => l)
}

export async function clearError($: Engine): Promise<void> {
  await update($, error, () => null)
}

export async function readAll($: Engine): Promise<ReadAll> {
  return {
    snap: await read($, snapshot),
    liveNow: await read($, live),
    s: await read($, settings),
    busyLabel: await read($, busy),
    err: await read($, error),
    rt: await read($, runtime),
    flow: await read($, tokenFlow),
    v: await read($, view),
    add: await read($, addFlow),
    notice: await read($, notice),
  }
}

export const helperConstants: HelperConstants = { PANE_ID, PANE_TITLE, DEFAULT_VIEW }

export const helperApi: HelperExports = {
  openPane,
  readAll,
  setView,
  flash,
  clearFlash,
  clearError,
  nameOf,
  refreshList,
  tick,
  doSwitch,
  undoSwitch,
  dismissSwitchNotice,
  renameAccount,
  setAutoSwitch,
  moveAccount,
  removeAccount,
  saveCurrent,
  addAccount,
  cancelAddAccount,
  startToken,
  cancelToken,
  sendTokenCode,
  loadSettings,
  changeSettings,
  loadDiagnostics,
  loadMirror,
  setMirror,
  recheck,
  resetModuleState,
  resetForSession,
  markSeen,
  initRuntime,
  startTimers,
  maybeLiveTrigger,
  setLive,
  releaseLease,
}
