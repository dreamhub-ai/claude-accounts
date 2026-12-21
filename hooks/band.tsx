// The band above the prompt: one compact row with a small room-left bar pair per account. A click opens the pane.
import type { RenderInput } from 'claude-code'

import type { AccountsAccount } from '../types'
import { ADD_PHASE, NOTICE_TEXT, SYNC_PENDING, friendlyError } from './copy'
import { dismissSwitchNotice, openPane, readAll, undoSwitch } from './helper'
import type { Engine } from './helper'
import type { RuleUsage } from './lib'
import { cellBar, isLimitHit, roomPct, roomTone, usageOf } from './lib'

const HINT = ' · click for details'
// Tries these in order: names shrink, the hint goes, then the bars get shorter.
const CELL_STEPS = [6, 4, 3]
const NAME_STEPS: { name: number; hint: boolean }[] = [
  { name: 12, hint: true },
  { name: 8, hint: true },
  { name: 8, hint: false },
  { name: 5, hint: false },
]

const short = (name: string, width: number): string => {
  const chars = Array.from(name)

  return chars.length > width ? `${chars.slice(0, Math.max(1, width - 1)).join('')}…` : name
}

// Returns null when the band has nothing to show and the next layer should draw.
export async function renderBand($: Engine, e: RenderInput<'AbovePrompt'>) {
  const { s, snap, rt, liveNow, busyLabel, err, add, notice } = await readAll($)
  if (e.props.hasSurvey || !s.showBand) return null

  const now = await $.clock.now()
  const { Button, Text, Box } = $.ui.resolve(e)
  const open = () => void openPane($, 'accounts').catch(() => undefined)
  const rows = e.props.maxRows
  const cols = e.props.bodyColumns - 1

  if (rt !== null && 'error' in rt) {
    return (
      <Button plain key="band-error" onPress={open}>
        <Text color="error">{friendlyError(rt.error)}</Text>
      </Button>
    )
  }
  if (!snap) return null
  if (rows < 1) return null

  const addRow =
    add === null ? null : (
      <Button plain key="band-add" onPress={open}>
        {add.phase === 'failed' ? (
          <Text color="error">{`Adding an account · ${friendlyError(add.errorCode ?? 'login_not_started')}`}</Text>
        ) : (
          <Text dimColor>{`Adding an account · ${ADD_PHASE[add.phase]}`}</Text>
        )}
      </Button>
    )

  if (snap.accounts.length === 0) {
    if (addRow !== null) return addRow
    if (snap.activeUnsaved) {
      return (
        <Button plain key="band-unsaved" onPress={open}>
          <Text color="warning">{`● ${snap.activeUnsaved.email ?? 'This login'} isn't saved · click to save`}</Text>
        </Button>
      )
    }

    return (
      <Button plain key="band-empty" onPress={open}>
        <Text dimColor>Claude Accounts · no accounts saved · click to set up</Text>
      </Button>
    )
  }

  const lastSwitchAtMs = snap.lastSwitch ? Date.parse(snap.lastSwitch.at) : undefined
  const usages = snap.accounts.map(a => usageOf(a, liveNow, a.label === snap.active, Number.isFinite(lastSwitchAtMs) ? lastSwitchAtMs : undefined, now))
  const usageFor = (label: string): RuleUsage | undefined => usages.find(u => u.label === label)

  // Room left of one window, or null with no reading. A hit limit counts as nothing left.
  const leftOf = (a: AccountsAccount, used: number | undefined): number | null => {
    if (used === undefined) return null
    if (isLimitHit(usageFor(a.label), now)) return 0

    return roomPct(used)
  }
  // The room left as a number after a bar, or nothing with no reading.
  const pctText = (a: AccountsAccount, used: number | undefined): string => {
    const left = leftOf(a, used)

    return left === null ? '' : ` ${left}%`
  }
  const pctWidth = (a: AccountsAccount): number => {
    const u = usageFor(a.label)

    return pctText(a, u?.fivePct).length + pctText(a, u?.weekPct).length
  }
  const widthOf = (list: AccountsAccount[], cells: number, nameW: number, hint: boolean, more: number, pct = false): number => {
    const body = list.map(a => 2 + Array.from(short(a.name, nameW)).length + 1 + cells + 1 + cells + (pct ? pctWidth(a) : 0))
    const sep = (list.length - 1) * 3

    return body.reduce((x, y) => x + y, 0) + sep + (more > 0 ? ` · +${more} more`.length : 0) + (hint ? HINT.length : 0)
  }

  const activeOnly = snap.accounts.filter(a => a.label === snap.active).slice(0, 1)
  let shown = snap.accounts
  let cells = 3
  let nameW = 5
  let hint = false
  let pct = false
  let found = false
  // Numbers first, while the hint still fits. Without room for both, the band falls back to bars only.
  for (const withPct of [true, false]) {
    for (const c of CELL_STEPS) {
      for (const step of NAME_STEPS) {
        if (withPct && !step.hint) continue
        if (!found && widthOf(snap.accounts, c, step.name, step.hint, 0, withPct) <= cols) {
          found = true
          cells = c
          nameW = step.name
          hint = step.hint
          pct = withPct
        }
      }
    }
  }
  if (!found) {
    shown = activeOnly.length > 0 ? activeOnly : snap.accounts.slice(0, 1)
    const more = snap.accounts.length - shown.length
    nameW = 8
    for (const w of [8, 5, 3]) {
      if (widthOf(shown, 3, w, false, more) <= cols) {
        nameW = w
        break
      }
      nameW = w
    }
  }
  const more = snap.accounts.length - shown.length

  const bars = (a: AccountsAccount, used: number | undefined) => {
    const left = leftOf(a, used)
    if (left === null) return <Text dimColor>{'▱'.repeat(cells)}</Text>

    return (
      <Text>
        <Text color={roomTone(left)}>{cellBar(left, cells)}</Text>
        {pct && <Text dimColor>{pctText(a, used)}</Text>}
      </Text>
    )
  }

  const parts = shown.map((a, i) => {
    const u = usageFor(a.label)

    return (
      <Text key={`band-${a.label}`}>
        {i > 0 && <Text dimColor> · </Text>}
        <Text color={a.isActive ? 'claude' : undefined} dimColor={!a.isActive}>{a.isActive ? '● ' : '○ '}</Text>
        <Text bold={a.isActive}>{short(a.name, nameW)}</Text>
        <Text> </Text>
        {bars(a, u?.fivePct)}
        <Text> </Text>
        {bars(a, u?.weekPct)}
        {busyLabel === a.label && <Text color="warning">…</Text>}
      </Text>
    )
  })

  const since = Date.parse(snap.pendingKeychainSync?.at ?? '')
  const mins = Number.isFinite(since) ? Math.max(0, Math.round((now - since) / 60000)) : undefined

  return (
    <Box flexDirection="column">
      {notice !== null && rows >= 2 && (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text color="warning">{NOTICE_TEXT(notice.fromName, notice.toName)}</Text>
          <Button key="band-undo" label="Undo" onPress={() => undoSwitch($)} />
          <Button key="band-dismiss" label="×" onPress={() => dismissSwitchNotice($)} />
        </Box>
      )}
      <Button plain key="band-row" onPress={open}>
        <Text>
          {parts}
          {more > 0 && <Text dimColor>{` · +${more} more`}</Text>}
          {hint && <Text dimColor>{HINT}</Text>}
        </Text>
      </Button>
      {addRow !== null && rows >= 2 && addRow}
      {snap.activeUnsaved && rows >= 2 && (
        <Button plain key="band-unsaved" onPress={open}>
          <Text color="warning">{`● ${snap.activeUnsaved.email ?? 'This login'} isn't saved · click to save`}</Text>
        </Button>
      )}
      {err !== null && rows >= 2 && (
        <Button plain key="band-error" onPress={open}>
          <Text color="error">{err}</Text>
        </Button>
      )}
      {snap.pendingKeychainSync && rows >= 2 && (
        <Button plain key="band-sync" onPress={open}>
          <Text color={mins !== undefined && mins >= 30 ? 'error' : 'warning'}>{SYNC_PENDING(mins)}</Text>
        </Button>
      )}
    </Box>
  )
}
