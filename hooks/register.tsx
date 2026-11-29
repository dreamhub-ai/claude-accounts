import type { Register } from 'claude-code'

import { renderBand } from './band'
import {
  PANE_ID,
  changeSettings,
  doSwitch,
  initRuntime,
  isDemo,
  sk,
  loadSettings,
  markSeen,
  maybeLiveTrigger,
  openPane,
  resetModuleState,
  releaseLease,
  resetForSession,
  setLive,
  startTimers,
  tick,
} from './helper'
import { COMMAND_HINT, liveFromRateLimits, normalizeSettings, parseCommand, toSnapshot } from './lib'
import { renderPane } from './pane'

const STORE_SNAPSHOT = 'snapshot'
const STORE_SETTINGS = 'settings'
const FIRST_TICK_MS = 1500

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (!e.isInteractive) return started

    resetModuleState()
    await isDemo($)
    const s = normalizeSettings(await $.store.get(sk(STORE_SETTINGS)).catch(() => undefined))
    const snap = toSnapshot(await $.store.get(sk(STORE_SNAPSHOT)).catch(() => undefined), await $.clock.now())
    await resetForSession($, s, snap)
    markSeen(snap?.lastSwitch?.at ?? '')

    await $.command
      .register({
        name: 'accounts',
        description: 'Claude Accounts: limits, switch, settings',
        argumentHint: COMMAND_HINT,
        immediate: true,
      })
      .catch(err => $.ui.log(`account-switcher: could not register /accounts (${err instanceof Error ? err.message : 'error'})`, { to: 'debug' }))
    // Find what this machine offers first so the first check does not race the search.
    void initRuntime($).then(() => startTimers($, FIRST_TICK_MS))
    $.ui.invalidate('ui.render')

    return started
  })

  on('session.measure', async ($, e, next) => {
    const now = await $.clock.now()
    const l = liveFromRateLimits(e.rateLimits, now)
    if (l && !(await isDemo($))) {
      await setLive($, l)
      const s = await loadSettings($)
      const isOver = (l.fiveHour?.pct ?? 0) >= s.fiveHourPct || (l.week?.pct ?? 0) >= s.weekPct
      await maybeLiveTrigger($, isOver, now)
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason !== 'clear') void releaseLease($, e.sessionId).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'accounts' }, async ($, e) => {
    const cmd = parseCommand(e.args)
    if (cmd.kind === 'open') {
      await openPane($, 'accounts')

      return { text: 'Claude Accounts opened.', isTextDisplayOnly: true as const }
    }
    if (cmd.kind === 'auto') {
      await changeSettings($, { auto: cmd.on }, 'auto')

      return { text: `Auto-switch is ${cmd.on ? 'on' : 'off'}.` }
    }
    if (cmd.kind === 'refresh') {
      $.clock.after(0, () => void tick($, 'manual'))

      return { text: 'Checking every account now.' }
    }
    if (cmd.kind === 'switch') {
      const label = cmd.label
      $.clock.after(0, () => void doSwitch($, label, {}))

      return { text: `Switching to ${label}…` }
    }

    return { text: cmd.message }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const band = await renderBand($, e)

    return band === null ? next(e) : band
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => renderPane($, e))
}
