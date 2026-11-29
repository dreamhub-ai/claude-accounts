import { expect, test } from 'claude-code/testing'

import type { AccountsAccount, AccountsSettings } from '../types'
import { ERROR_CODES, friendlyError } from '../hooks/copy'
import {
  DEFAULT_SETTINGS,
  FIVE_HOUR_MS,
  cellBar,
  decideSwitch,
  freeText,
  isSignInUrl,
  liveFromRateLimits,
  normalizeSettings,
  parseCommand,
  roomPct,
  roomTone,
  roomTotals,
  runOutAt,
  toSnapshot,
  usageOf,
  validName,
} from '../hooks/lib'
import type { RuleUsage } from '../hooks/lib'

const NOW = Date.parse('2026-11-25T12:00:00Z')
const MIN = 60000
const S: AccountsSettings = { ...DEFAULT_SETTINGS }

const u = (label: string, over: Partial<RuleUsage> = {}): RuleUsage => ({
  label,
  autoSwitch: true,
  rank: 0,
  fivePct: 10,
  fiveResetsAt: NOW + 3 * 3600000,
  weekPct: 10,
  weekResetsAt: NOW + 3 * 86400000,
  at: NOW - MIN,
  hasLogin: true,
  hasToken: true,
  ...over,
})

const decide = (usages: RuleUsage[], extra: Partial<Parameters<typeof decideSwitch>[0]> = {}) =>
  decideSwitch({ now: NOW, active: 'work', usages, settings: S, blocked: {}, ...extra })

test('decideSwitch stays under the limits', () => {
  expect(decide([u('work', { fivePct: 89, weekPct: 94 }), u('home')])).toEqual({ kind: 'stay', why: 'under limits' })
  expect(decideSwitch({ now: NOW, active: null, usages: [u('home')], settings: S, blocked: {} })).toEqual({ kind: 'stay', why: 'no active saved account' })
})

test('5-hour at 91 picks the account with the most room and says why', () => {
  const d = decide([u('work', { fivePct: 91 }), u('a', { fivePct: 20, weekPct: 30 }), u('b', { fivePct: 50, weekPct: 5 }), u('c', { fivePct: 10, weekPct: 60 })])
  expect(d.kind).toBe('switch')
  if (d.kind === 'switch') {
    expect(d.to).toBe('a')
    expect(d.reason).toContain('91%')
    expect(d.reason).toContain('5-hour')
    expect(d.reason).toMatch(/resets \d\d:\d\d/)
  }
})

test('the weekly limit triggers a switch', () => {
  const d = decide([u('work', { weekPct: 95 }), u('home')])
  expect(d.kind).toBe('switch')
  if (d.kind === 'switch') expect(d.reason).toContain('weekly limit')
})

test('a rejected status triggers even at a low percent', () => {
  const d = decide([u('work', { fivePct: 3, status: 'rejected', statusResetsAt: NOW + 2 * 3600000 }), u('home')])
  expect(d.kind).toBe('switch')
  if (d.kind === 'switch') {
    expect(d.reason).toContain('hit its limit')
    expect(d.blockFromUntil).toBe(NOW + 2 * 3600000)
  }
})

test('candidates that cannot be used are skipped', () => {
  const work = u('work', { fivePct: 95 })
  const none = { kind: 'stay', why: 'no account with room' }
  expect(decide([work, u('x', { status: 'rejected', statusResetsAt: NOW + 3600000 })])).toEqual(none)
  expect(decide([work, u('x', { hasToken: false })])).toEqual(none)
  expect(decide([work, u('x', { tokenExpiresAt: NOW - 1 })])).toEqual(none)
  expect(decide([work, u('x')], { blocked: { x: NOW + MIN } })).toEqual(none)
  expect(decide([work, u('x', { at: NOW - 31 * MIN })])).toEqual(none)
  expect(decide([work, u('x', { fivePct: 92 })])).toEqual(none)
  expect(decide([work, u('x', { weekPct: 96 })])).toEqual(none)
  expect(decide([work, u('x', { status: 'rejected', statusResetsAt: NOW - 1 })]).kind).toBe('switch')
})

test('the cooldown holds a switch back for ten minutes', () => {
  const usages = [u('work', { fivePct: 95 }), u('home')]
  expect(decide(usages, { lastSwitchAtMs: NOW - 9 * MIN })).toEqual({ kind: 'stay', why: 'cooldown' })
  expect(decide(usages, { lastSwitchAtMs: NOW - 11 * MIN }).kind).toBe('switch')
})

test('a tie goes to the lower order and the block ends at the trigger reset', () => {
  const d = decide([u('work', { fivePct: 92, fiveResetsAt: NOW + 7 * MIN }), u('abe', { rank: 2 }), u('zed', { rank: 1 })])
  expect(d.kind).toBe('switch')
  if (d.kind === 'switch') {
    expect(d.to).toBe('zed')
    expect(d.blockFromUntil).toBe(NOW + 7 * MIN)
  }
})

test('accounts left out of auto-switch are never picked, but the active one is still left', () => {
  const none = { kind: 'stay', why: 'no account with room' }
  expect(decide([u('work', { fivePct: 95 }), u('x', { autoSwitch: false })])).toEqual(none)
  const d = decide([u('work', { fivePct: 95, autoSwitch: false }), u('x', { autoSwitch: false }), u('y')])
  expect(d.kind === 'switch' ? d.to : null).toBe('y')
})

const account = (probe: AccountsAccount['probe']): AccountsAccount => ({
  label: 'work',
  name: 'Work',
  autoSwitch: true,
  order: 0,
  email: null,
  accountUuid: null,
  organizationUuid: null,
  organizationName: null,
  subscription: null,
  isActive: true,
  hasLogin: true,
  hasToken: true,
  tokenExpiresAt: null,
  savedAt: null,
  probe,
})
const probe = (at: number, fivePct: number): NonNullable<AccountsAccount['probe']> => ({
  at: new Date(at).toISOString(),
  ok: true,
  httpStatus: 200,
  status: 'allowed',
  fiveHour: { pct: fivePct, resetsAt: new Date(NOW + 3600000).toISOString(), status: 'allowed' },
  week: { pct: 20, resetsAt: new Date(NOW + 86400000).toISOString(), status: 'allowed' },
  representativeClaim: null,
  resetsAt: null,
  error: null,
})

test('live data wins for the active account only when newer than the switch and the probe', () => {
  const acc = account(probe(NOW - 10 * MIN, 40))
  const live = { fiveHour: { pct: 70, resetsAt: new Date(NOW + 3600000).toISOString() }, week: null, at: NOW - MIN }
  expect(usageOf(acc, live, true, undefined, NOW).fivePct).toBe(70)
  expect(usageOf(acc, live, false, undefined, NOW).fivePct).toBe(40)
  expect(usageOf(acc, live, true, NOW - 30 * 1000, NOW).fivePct).toBe(40)
  // readings from the first minute after a switch can still be the old login's
  expect(usageOf(acc, live, true, NOW - 90 * 1000, NOW).fivePct).toBe(40)
  expect(usageOf(acc, live, true, NOW - 3 * MIN, NOW).fivePct).toBe(70)
  expect(usageOf(acc, { ...live, at: NOW - 11 * MIN }, true, undefined, NOW).fivePct).toBe(40)
})

test('a window whose reset has passed counts as empty', () => {
  const acc = account(probe(NOW - 10 * MIN, 80))
  const got = usageOf(acc, null, false, undefined, NOW + 2 * 3600000)
  expect(got.fivePct).toBe(0)
  expect(got.fiveResetsAt).toBeUndefined()
  expect(got.weekPct).toBe(20)
})

test('toSnapshot drops bad accounts and non-finite numbers', () => {
  const snap = toSnapshot(
    {
      active: 'work',
      signedIn: true,
      accounts: [
        { label: 'work', isActive: true, hasLogin: true, hasToken: true, probe: { at: 'x', ok: true, fiveHour: { pct: 'a' }, week: { pct: 5, resetsAt: null, status: null } } },
        { label: 'Bad Label' },
        'nope',
        { label: 'home', probe: { at: 'y', ok: true, httpStatus: Number.NaN, fiveHour: { pct: Number.POSITIVE_INFINITY } } },
      ],
      blocked: { work: 'not a date', home: '2026-11-25T13:00:00Z' },
    },
    NOW,
  )
  expect(snap?.accounts.map(a => a.label)).toEqual(['work', 'home'])
  expect(snap?.accounts[0]?.probe?.fiveHour).toBeNull()
  expect(snap?.accounts[0]?.probe?.week?.pct).toBe(5)
  expect(snap?.accounts[1]?.probe?.httpStatus).toBeNull()
  expect(snap?.accounts[1]?.probe?.fiveHour).toBeNull()
  expect(snap?.blocked).toEqual({ home: '2026-11-25T13:00:00Z' })
  expect(toSnapshot('x', NOW)).toBeNull()
})

test('liveFromRateLimits maps five_hour and seven_day', () => {
  const got = liveFromRateLimits([{ kind: 'seven_day', percentUsed: 12, resetsAt: 'r' }, { kind: 'five_hour', percentUsed: 40 }], 5)
  expect(got).toEqual({ fiveHour: { pct: 40, resetsAt: null }, week: { pct: 12, resetsAt: 'r' }, at: 5 })
  expect(liveFromRateLimits([{ kind: 'spend_limit', percentUsed: 1 }], 5)).toBeNull()
})

test('runOutAt projects a run-out before the reset and null otherwise', () => {
  const reset = NOW + 2 * 3600000
  const out = runOutAt(80, reset, FIVE_HOUR_MS, NOW)
  expect(out).not.toBeNull()
  expect(out!).toBeLessThan(reset)
  expect(out!).toBeGreaterThan(NOW)
  expect(runOutAt(55, reset, FIVE_HOUR_MS, NOW)).toBeNull()
  expect(runOutAt(4, reset, FIVE_HOUR_MS, NOW)).toBeNull()
  expect(runOutAt(60, NOW - 1, FIVE_HOUR_MS, NOW)).toBeNull()
})

test('roomTotals sums room left and counts skipped accounts as 0 left', () => {
  const t = roomTotals([u('a', { fivePct: 0, weekPct: 20 }), u('b', { fivePct: 50, weekPct: 50 }), u('c', { fivePct: 0, tokenExpiresAt: NOW - 1 }), u('d', { fivePct: undefined, weekPct: undefined })], NOW)
  expect(t.five).toEqual({ left: 1.5, of: 3 })
  expect(t.week.of).toBe(3)
  expect(Math.round(t.week.left * 10)).toBe(13)
  const hit = roomTotals([u('a', { fivePct: 10, status: 'rejected', statusResetsAt: NOW + MIN })], NOW)
  expect(hit.five).toEqual({ left: 0, of: 1 })
})

test('freeText words the room across accounts', () => {
  expect(freeText({ left: 1.6, of: 2 })).toBe('1.6 of 2 accounts free')
  expect(freeText({ left: 1, of: 1 })).toBe('1 of 1 account free')
  expect(freeText({ left: 2, of: 3 })).toBe('2 of 3 accounts free')
  expect(freeText({ left: 0, of: 0 })).toBe('no readings yet')
})

test('room left maps to a tone and to cells', () => {
  expect(roomPct(38)).toBe(62)
  expect(roomPct(120)).toBe(0)
  expect(roomPct(-5)).toBe(100)
  expect(roomTone(30)).toBe('success')
  expect(roomTone(29)).toBe('warning')
  expect(roomTone(10)).toBe('warning')
  expect(roomTone(9)).toBe('error')
  expect(cellBar(50, 6)).toBe('▰▰▰▱▱▱')
  expect(cellBar(0, 4)).toBe('▱▱▱▱')
  expect(cellBar(100, 3)).toBe('▰▰▰')
})

test('parseCommand accepts every form and refuses the rest', () => {
  expect(parseCommand('')).toEqual({ kind: 'open' })
  expect(parseCommand('auto on')).toEqual({ kind: 'auto', on: true })
  expect(parseCommand('auto off')).toEqual({ kind: 'auto', on: false })
  expect(parseCommand('refresh')).toEqual({ kind: 'refresh' })
  expect(parseCommand('switch home-2')).toEqual({ kind: 'switch', label: 'home-2' })
  for (const bad of ['switch', 'switch Bad', 'switch a b', 'auto maybe', 'set five 85', 'wat']) {
    expect(parseCommand(bad).kind).toBe('error')
  }
})

test('normalizeSettings clamps, snaps and falls back on garbage', () => {
  expect(normalizeSettings({ auto: false, fiveHourPct: 10, weekPct: 500, checkMinutes: 0, cooldownMinutes: 999 })).toEqual({
    auto: false,
    fiveHourPct: 50,
    weekPct: 99,
    checkMinutes: 1,
    cooldownMinutes: 60,
    notifyOnSwitch: true,
    showBand: true,
  })
  expect(normalizeSettings({ checkMinutes: 7, cooldownMinutes: 12 })).toMatchObject({ checkMinutes: 5, cooldownMinutes: 10 })
  expect(normalizeSettings({ checkMinutes: 12, cooldownMinutes: 40 })).toMatchObject({ checkMinutes: 10, cooldownMinutes: 30 })
  expect(normalizeSettings({ auto: 'yes', fiveHourPct: 'x', weekPct: Number.NaN, notifyOnSwitch: 0, showBand: 'no' })).toEqual(DEFAULT_SETTINGS)
  expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS)
})

test('settings-1 objects read as settings-2', () => {
  expect(normalizeSettings({ auto: false, fiveHourPct: 85, weekPct: 90, checkMinutes: 5, cooldownMinutes: 10 })).toEqual({
    auto: false,
    fiveHourPct: 85,
    weekPct: 90,
    checkMinutes: 5,
    cooldownMinutes: 10,
    notifyOnSwitch: true,
    showBand: true,
  })
})

test('friendlyError gives a plain sentence for every code and shows no code', () => {
  for (const code of [...ERROR_CODES, 'something_new']) {
    const text = friendlyError(code, { email: 'me@example.com', name: 'Work', minutes: 10 })
    expect(text.length).toBeGreaterThan(10)
    expect(text).not.toMatch(/[a-z]+_[a-z]+/)
    expect(text.endsWith('.')).toBe(true)
    expect(text).not.toMatch(/\/login|terminal|background|daemon|\btype\b|\bhelper\b|python/i)
  }
  expect(friendlyError('keychain_locked')).toBe('Your saved accounts are in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.')
  expect(friendlyError('login_timeout')).toBe('Sign-in did not finish in 10 minutes. Press Try again.')
  expect(friendlyError('already_saved')).toBe('That account is already saved.')
  expect(friendlyError('cooldown', { minutes: 7 })).toContain('7 minutes')
  expect(friendlyError('wrong_account', { email: 'me@example.com' })).toContain('me@example.com')
  expect(friendlyError('duplicate_account', { name: 'Work' })).toContain('Work')
})

test('isSignInUrl accepts the four hosts over https only', () => {
  for (const host of ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com']) {
    expect(isSignInUrl(`https://${host}/oauth/authorize?x=1`)).toBe(true)
    expect(isSignInUrl(`https://${host}`)).toBe(true)
    expect(isSignInUrl(`http://${host}/a`)).toBe(false)
  }
  expect(isSignInUrl('https://claude.ai.evil.com/a')).toBe(false)
  expect(isSignInUrl('https://claude.ai' + '@' + 'evil.com/a')).toBe(false)
  expect(isSignInUrl('https://evil.com/claude.ai')).toBe(false)
  expect(isSignInUrl('javascript:alert(1)')).toBe(false)
  expect(isSignInUrl(`https://claude.ai/${'a'.repeat(2100)}`)).toBe(false)
})

test('validName trims and keeps 1 to 40 characters without control characters', () => {
  expect(validName('  Work  ')).toBe('Work')
  expect(validName('')).toBeNull()
  expect(validName('   ')).toBeNull()
  expect(validName('a'.repeat(40))).toBe('a'.repeat(40))
  expect(validName('a'.repeat(41))).toBeNull()
  expect(validName('a\nb')).toBeNull()
  expect(validName('a\u0007b')).toBeNull()
})
