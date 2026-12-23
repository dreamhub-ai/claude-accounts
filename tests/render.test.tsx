import { expect, test } from 'claude-code/testing'

import type { AccountsAccount, AccountsAddFlow, AccountsNotice, AccountsSettings, AccountsSnapshot, AccountsTokenFlow } from '../types'
import { DEFAULT_VIEW } from '../hooks/helper'
import { DEFAULT_SETTINGS } from '../hooks/lib'

declare const console: { log: (text: string) => void }

type Node = string | { type: string; props?: Record<string, unknown>; children?: Node[] }

// Turns a drawn tree into plain text: Box columns stack, Box rows join, a Button shows its label or its text children.
let COLS = 100
const toText = (n: Node): string => {
  if (typeof n === 'string') return n
  const kids = (n.children ?? []) as Node[]
  const props = n.props ?? {}
  if (n.type === 'Text') return kids.map(toText).join('')
  if (n.type === 'Button') {
    const inner = kids.map(toText).join('')

    return inner !== '' ? inner : `[ ${String(props.label ?? '')} ]`
  }
  if (n.type === 'Progress') return `${String(props.label ?? '')} ${String(props.valueText ?? '')}`.trim()
  if (n.type === 'Input') return `[ ${String(props.value ?? '') || String(props.placeholder ?? '')} ]`
  if (n.type === 'Select') return `< ${String(props.value ?? '')} >`
  const parts = kids.map(toText).filter(t => t !== '')
  if (props.flexDirection !== 'row') return parts.join('\n')
  if (!parts.some(t => t.includes('\n'))) return parts.join(' ')
  // Tall blocks in a row stand side by side and wrap to the next line when the row is full.
  const blocks = parts.map(t => t.split('\n'))
  const out: string[] = []
  let group: string[][] = []
  const flush = () => {
    if (group.length === 0) return
    const widths = group.map(b => Math.max(...b.map(l => [...l].length)))
    const height = Math.max(...group.map(b => b.length))
    for (let i = 0; i < height; i++) out.push(group.map((b, c) => (b[i] ?? '').padEnd(widths[c] ?? 0)).join(' ').trimEnd())
    group = []
  }
  for (const b of blocks) {
    const w = (g: string[][]) => g.reduce((sum, x) => sum + Math.max(...x.map(l => [...l].length)) + 1, 0)
    if (group.length > 0 && w([...group, b]) - 1 > COLS) flush()
    group.push(b)
  }
  flush()

  return out.join('\n')
}

const ago = (ms: number, now: number) => new Date(now + ms).toISOString()

const account = (o: Partial<AccountsAccount> & { label: string; name: string; order: number }, now: number): AccountsAccount => ({
  autoSwitch: true,
  email: `${o.label}@example.com`,
  accountUuid: null,
  organizationUuid: null,
  organizationName: null,
  subscription: 'max',
  isActive: false,
  hasLogin: true,
  hasToken: true,
  tokenExpiresAt: ago(200 * 86400000, now),
  savedAt: ago(-86400000, now),
  probe: null,
  ...o,
})

const probe = (now: number, five: number, week: number) => ({
  at: ago(-60000, now),
  ok: true,
  httpStatus: 200,
  status: 'allowed',
  fiveHour: { pct: five, resetsAt: ago(2 * 3600000, now), status: 'allowed' },
  week: { pct: week, resetsAt: ago(3 * 86400000, now), status: 'allowed' },
  representativeClaim: 'five_hour',
  resetsAt: null,
  error: null,
})

const snapshotOf = (accounts: AccountsAccount[], active: string | null, now: number, extra: Partial<AccountsSnapshot> = {}): AccountsSnapshot => ({
  active,
  activeUnsaved: null,
  signedIn: true,
  accounts,
  lastSwitch: null,
  lastProbeAt: ago(-60000, now),
  blocked: {},
  stores: { keychain: 'ok', file: 'ok' },
  storeKind: 'keychain',
  mirror: false,
  pendingKeychainSync: null,
  fetchedAt: now,
  ...extra,
})

const BAND = {
  plugin: 'account-switcher',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { bodyColumns: 100, maxRows: 8, hasSurvey: false, isCollapsed: false, isWorking: false, scroll: { offset: 0, bodyRows: 8 }, view: {} },
} as const

const PANE = (bodyColumns: number, placement: 'dock' | 'inline') =>
  ({
    plugin: 'account-switcher',
    component: 'Pane',
    requestId: 'claude-accounts',
    props: { title: 'Claude Accounts', isFocused: true, bodyColumns, placement, scroll: { offset: 0, bodyRows: 60 }, view: {} },
  }) as const

const NOW = Date.parse('2026-01-15T10:00:00Z')
const store: Record<string, unknown> = {}
const SHAPES: Record<string, string> = { settings: 'settings-2', snapshot: 'snapshot-2' }

const seed = async (_$: unknown, snap: AccountsSnapshot | null, view0: Partial<typeof DEFAULT_VIEW> = {}, s: AccountsSettings = DEFAULT_SETTINGS, flow: AccountsTokenFlow | null = null, addFlow: AccountsAddFlow | null = null, notice: AccountsNotice | null = null) => {
  store.runtime = { platform: 'darwin', storeKind: 'keychain', claudeFound: true }
  store.settings = s
  store.snapshot = snap
  store.tokenFlow = flow
  store.addFlow = addFlow
  store.notice = notice
  store.view = { ...DEFAULT_VIEW, ...view0 }
}

test('renders the band and the pane with fake data', async ($, on) => {
  on('state.get', (_, e) => {
    const k = (e as { key: string }).key
    const v = store[k]

    return { value: { value: v === null || v === undefined ? undefined : SHAPES[k] ? { shape: SHAPES[k], value: v } : v, version: v === undefined || v === null ? 0 : 1 } }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.id', () => ({ value: 'test-session' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'accounts' } }))
  const now = NOW
  const accounts = [
    account({ label: 'work', name: 'Work', order: 0, isActive: true, probe: probe(now, 62, 41) }, now),
    account({ label: 'home', name: 'Home', order: 1, probe: probe(now, 8, 20) }, now),
    account({ label: 'spare', name: 'Spare', order: 2, hasToken: false, autoSwitch: false }, now),
  ]
  const out: string[] = []

  await seed($, snapshotOf(accounts, 'work', now))
  COLS = 100
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const bandText = toText((await band.drawn()) as Node)
  expect(bandText).toContain('Work')
  expect(bandText).toContain('click for details')
  expect(await band.findAll({ type: 'Button' })).not.toHaveLength(0)
  out.push('=== BAND ===', bandText)
  await band.unmount()

  // With rows to spare, each account gets its own line with its limits spelled out.
  const bandLines = bandText.split('\n')
  for (const [name, usage] of [['Work', 'Session 38% left · Weekly 59% left'], ['Home', 'Session 92% left · Weekly 80% left'], ['Spare', 'Session -- · Weekly --']]) {
    expect(bandLines.some(line => line.includes(name!) && line.includes(usage!))).toBe(true)
  }

  // With one row, a wide band keeps the labels on one line.
  await seed($, snapshotOf(accounts, 'work', now))
  COLS = 140
  const wide = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 140, maxRows: 1 }, surface: 'terminal' })
  const wideText = toText((await wide.drawn()) as Node)
  expect(wideText.split('\n')).toHaveLength(1)
  for (const usageLabel of ['Session 38% left · Weekly 59% left', 'Session 92% left · Weekly 80% left', 'Session -- · Weekly --']) expect(wideText).toContain(usageLabel)
  expect([...wideText].length).toBeLessThanOrEqual(140)
  out.push('=== BAND wide one row ===', wideText)
  await wide.unmount()

  // With one row and little width, the band falls back to the bars.
  await seed($, snapshotOf(accounts, 'work', now))
  COLS = 80
  const tight = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: 80, maxRows: 1 }, surface: 'terminal' })
  const tightText = toText((await tight.drawn()) as Node)
  expect(tightText).toContain('▰')
  expect(tightText).not.toContain('Session')
  out.push('=== BAND tight one row ===', tightText)
  await tight.unmount()

  // The band is one line per account at any width: no line may be wider than the dock.
  for (const cols of [50, 60, 70, 80]) {
    await seed($, snapshotOf(accounts, 'work', now))
    COLS = cols
    const narrow = await $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns: cols }, surface: 'terminal' })
    const lines = toText((await narrow.drawn()) as Node).split('\n')
    for (const l of lines) expect([...l].length).toBeLessThanOrEqual(cols)
    expect(lines.some(l => l.includes('Work'))).toBe(true)
    await narrow.unmount()
  }

  for (const [cols, placement] of [[68, 'dock'], [120, 'inline']] as const) {
    await seed($, snapshotOf(accounts, 'work', now))
    COLS = cols
    const pane = await $.ui.mount({ ...PANE(cols, placement), surface: 'terminal' })
    const t = toText((await pane.drawn()) as Node)
    for (const w of ['Overview', 'Settings', 'Room across all accounts', 'In use', 'Switch to this', '% left', 'Add account', "Sign in and you're done"]) expect(t).toContain(w)
    expect(t).not.toContain('/login')
    out.push(`=== PANE accounts ${cols} ${placement} ===`, t)
    await pane.unmount()
  }

  await seed($, snapshotOf(accounts, 'work', now), { menu: 'home' })
  const mn = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const mnText = toText((await mn.drawn()) as Node)
  for (const w of ['Rename', 'Replace limit key', 'Remove']) expect(mnText).toContain(w)
  out.push('=== PANE menu 68 ===', mnText)
  await mn.unmount()

  const matched = accounts.map((a, i) => ({
    ...a,
    probe: i < 2 ? { ...probe(now, 28, 65), matchedLabels: [i === 0 ? 'home' : 'work'] } : null,
  }))
  await seed($, snapshotOf(matched, 'work', now))
  const warning = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const text = toText((await warning.drawn()) as Node)
  expect(text).toContain('Usage and resets matched Home twice in a row')
  expect(text).toContain('Usage and resets matched Work twice in a row')
  await warning.unmount()
  await seed($, snapshotOf([matched[0]!, accounts[1]!], 'work', now))
  const replaced = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  expect(toText((await replaced.drawn()) as Node)).not.toContain('Usage and resets matched')
  await replaced.unmount()

  const notice: AccountsNotice = { from: 'work', to: 'home', fromName: 'Work', toName: 'Home', at: new Date(now).toISOString(), reason: 'Work is at 91%' }
  await seed($, snapshotOf(accounts, 'home', now), {}, DEFAULT_SETTINGS, null, null, notice)
  const nt = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const ntText = toText((await nt.drawn()) as Node)
  for (const w of ['is almost full', 'Undo: back to']) expect(ntText).toContain(w)
  out.push('=== PANE notice 68 ===', ntText)
  await nt.unmount()
  const nb = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const nbText = toText((await nb.drawn()) as Node)
  for (const w of ['is almost full', 'Undo']) expect(nbText).toContain(w)
  out.push('=== BAND notice ===', nbText)
  await nb.unmount()

  // Three accounts and the notice need four rows. With three, the accounts share one line, so the notice stays.
  for (const [maxRows, ownLines] of [[4, true], [3, false]] as const) {
    await seed($, snapshotOf(accounts, 'home', now), {}, DEFAULT_SETTINGS, null, null, notice)
    const nr = await $.ui.mount({ ...BAND, props: { ...BAND.props, maxRows }, surface: 'terminal' })
    const nrText = toText((await nr.drawn()) as Node)
    expect(nrText).toContain('Undo')
    expect(nrText.split('\n').filter(line => /Work|Home|Spare/.test(line) && !line.includes('Undo')).length).toBe(ownLines ? 3 : 1)
    await nr.unmount()
  }

  const flowSeed = (phase: AccountsAddFlow['phase'], errorCode: string | null): AccountsAddFlow => ({ phase, startedAt: now, baselineUuid: null, label: null, errorCode })
  await seed($, snapshotOf(accounts, 'work', now), {}, DEFAULT_SETTINGS, null, flowSeed('signin', null))
  const as = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const asText = toText((await as.drawn()) as Node)
  expect(asText).toContain('Sign in in the window Claude opened.')
  out.push('=== PANE add signin 68 ===', asText)
  await as.unmount()
  await seed($, snapshotOf(accounts, 'work', now), {}, DEFAULT_SETTINGS, null, flowSeed('failed', 'login_timeout'))
  const af = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const afText = toText((await af.drawn()) as Node)
  for (const w of ['Try again', 'did not finish in 10 minutes']) expect(afText).toContain(w)
  out.push('=== PANE add failed 68 ===', afText)
  await af.unmount()

  await seed($, snapshotOf(accounts, 'work', now, { activeUnsaved: null }), { removing: 'home' })
  const rm = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  expect(toText((await rm.drawn()) as Node)).toContain('Yes, remove')
  await rm.unmount()

  await seed($, snapshotOf(accounts, 'work', now), {}, DEFAULT_SETTINGS, { label: 'home', phase: 'browser', url: 'https://claude.ai/oauth/authorize?x=1', startedAt: now })
  const tf = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  out.push('=== PANE token flow 68 ===', toText((await tf.drawn()) as Node))
  await tf.unmount()

  await seed($, snapshotOf(accounts, 'work', now), { tab: 'settings', flash: { auto: { text: 'Saved', tone: 'ok', id: 1 } } })
  const st = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const stText = toText((await st.drawn()) as Node)
  expect(stText).toContain('Saved')
  out.push('=== PANE settings 68 ===', stText)
  await st.unmount()

  await seed($, snapshotOf([], null, now, { activeUnsaved: { email: 'me@example.com' } }))
  const un = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const unText = toText((await un.drawn()) as Node)
  expect(unText).toContain('Save this account')
  out.push('=== PANE unsaved 68 ===', unText)
  await un.unmount()

  await seed($, snapshotOf([], null, now))
  const em = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const emText = toText((await em.drawn()) as Node)
  expect(emText).not.toContain('Check now')
  expect(emText).toContain('Add account')
  out.push('=== PANE empty 68 ===', emText)
  await em.unmount()

  // No snapshot yet and the first list failed: the pane says so and offers a retry, never "Loading" forever.
  await seed($, null)
  store.error = 'Another accounts command is running. Try again in a moment.'
  const bad = await $.ui.mount({ ...PANE(68, 'dock'), surface: 'terminal' })
  const badText = toText((await bad.drawn()) as Node)
  expect(badText).toContain('Another accounts command is running')
  expect(badText).toContain('Check again')
  expect(badText).not.toContain('Loading')
  await bad.unmount()
  store.error = null

  console.log(out.join('\n'))
})
