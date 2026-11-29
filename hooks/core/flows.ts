// Pure rules for the add-account flow and for Undo after an automatic switch. No engine, no disk:
// helper.ts feeds these the facts and acts on the answer. Tested in tests/core-ops.test.ts.
import type { AccountsAddFlow, AccountsNotice } from '../../types'
import type { StatusResult, SwitchRecord } from './types'

// The sign-in has this long to finish before the flow gives up.
export const ADD_TIMEOUT_MS = 10 * 60000
const HOLD_FALLBACK_MS = 5 * 3600000

export type AddStep = { kind: 'wait' } | { kind: 'save' } | { kind: 'already-saved'; label: string } | { kind: 'timeout' }

// status: core status() now (null when it failed this time).
// A new login is there when the signed-in account differs from the one the flow started with.
export function nextAddStep(flow: AccountsAddFlow, status: StatusResult | null, now: number): AddStep {
  if (now - flow.startedAt > ADD_TIMEOUT_MS) return { kind: 'timeout' }
  if (status === null || !status.signedIn || status.accountUuid === null) return { kind: 'wait' }
  if (status.accountUuid === flow.baselineUuid) return { kind: 'wait' }
  if (status.active !== null) return { kind: 'already-saved', label: status.active }

  return { kind: 'save' }
}

// The notice for the last switch, only when it was automatic, left an account and has not been dismissed.
export function noticeFrom(last: SwitchRecord | null, dismissedAt: string | null, nameOf: (label: string) => string): AccountsNotice | null {
  if (last === null || !last.auto || last.from === null || last.at === dismissedAt) return null

  return { from: last.from, to: last.to, fromName: nameOf(last.from), toName: nameOf(last.to), at: last.at, reason: last.reason }
}

// After Undo the account the person went back to is held: auto-switch leaves it alone until the
// block the switch set on it ends (or five hours without one), unless it really hits its limit.
export type Hold = { label: string; until: number }

export function holdFrom(last: SwitchRecord, now: number): Hold {
  const until = typeof last.blockFromUntil === 'string' ? Date.parse(last.blockFromUntil) : Number.NaN

  return { label: last.from ?? '', until: Number.isFinite(until) ? until : now + HOLD_FALLBACK_MS }
}

// true = do not auto-switch away
export function holdKeeps(hold: Hold | null, active: string | null, limitHit: boolean, now: number): boolean {
  return hold !== null && hold.label === active && now < hold.until && !limitHit
}
