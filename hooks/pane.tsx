// The pane: Overview and Settings tabs. Everything a person does with this mod is a click here.
import type { RenderInput } from 'claude-code'

import type { AccountsAccount } from '../types'
import { ADD_HINT, ADD_PHASE, ADD_TITLE, EMPTY_LINE, NOTICE_TEXT, REMOVE_TEXT, SECRETS_NOTE, UNDO_LABEL, SYNC_PENDING, friendlyError } from './copy'
import {
  addAccount,
  cancelAddAccount,
  cancelToken,
  sendTokenCode,
  clearError,
  clearFlash,
  dismissSwitchNotice,
  doSwitch,
  moveAccount,
  readAll,
  recheck,
  refreshList,
  removeAccount,
  renameAccount,
  saveCurrent,
  setAutoSwitch,
  setView,
  startToken,
  tick,
  undoSwitch,
} from './helper'
import type { Engine } from './helper'
import { accountChips, ago, bar, cellBar, freeText, needsKey, resetText, roomPct, roomTone, roomTotals, usageOf } from './lib'
import type { RuleUsage } from './lib'
import { renderSettings } from './settings'

const WIDE_COLUMNS = 110

const clampNum = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export async function renderPane($: Engine, e: RenderInput<'Pane'>) {
  const { snap, liveNow, s, busyLabel, err, rt, flow, v, add, notice } = await readAll($)
  const now = await $.clock.now()
  const sessionId = await $.session.id()
  const { Box, Text, Button, Input, Link, Progress } = $.ui.resolve(e)

  const accounts: AccountsAccount[] = snap?.accounts ?? []
  const lastSwitchAtMs = snap?.lastSwitch ? Date.parse(snap.lastSwitch.at) : undefined
  const usages = accounts.map(a => usageOf(a, liveNow, a.label === snap?.active, Number.isFinite(lastSwitchAtMs) ? lastSwitchAtMs : undefined, now))
  const usageFor = (label: string): RuleUsage | undefined => usages.find(u => u.label === label)
  const cols = e.props.bodyColumns

  // ---- a one-line-per-account view for the small widget seat: room left, as small bars
  if (e.props.placement === 'widget') {
    return (
      <Box flexDirection="column">
        {accounts.length === 0 && <Text dimColor>Claude Accounts · no accounts saved</Text>}
        {accounts.map(a => {
          const u = usageFor(a.label)
          const cell = (used: number | undefined) => {
            if (used === undefined) return <Text dimColor>▱▱▱▱▱</Text>
            const left = roomPct(used)

            return <Text color={roomTone(left)}>{cellBar(left, 5)}</Text>
          }

          return (
            <Text key={`w-${a.label}`} bold={a.isActive}>
              {`${a.isActive ? '● ' : '○ '}${a.name}  `}
              {cell(u?.fivePct)}
              {'  '}
              {cell(u?.weekPct)}
            </Text>
          )
        })}
      </Box>
    )
  }

  // ---- the system cannot do this: nothing else can work
  if (rt !== null && 'error' in rt) {
    return (
      <Box flexDirection="column" rowGap={1}>
        <Text color="error">{friendlyError(rt.error)}</Text>
        <Box flexDirection="row">
          <Button key="recheck" label="Check again" onPress={() => recheck($)} />
        </Box>
      </Box>
    )
  }

  if (!snap) {
    // The first list failed (for example a lock left by a crash): say so, with a way to try again.
    if (err !== null) {
      return (
        <Box flexDirection="column" rowGap={1}>
          <Text color="error">{err}</Text>
          <Box flexDirection="row">
            <Button key="recheck" label="Check again" onPress={() => recheck($)} />
          </Box>
        </Box>
      )
    }

    return <Text dimColor>Loading…</Text>
  }

  const flashLine = (key: string) => {
    const f = v.flash[key]

    if (!f) return null
    if (f.tone === 'ok') return <Text key={`flash-${key}`} color="success">{f.text}</Text>

    // An error stays until it is dismissed: it says what to do.
    return (
      <Box key={`flash-${key}`} flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text color="error">{f.text}</Text>
        <Button key={`flash-ok-${key}`} label="OK" onPress={() => clearFlash($, key)} />
      </Box>
    )
  }

  const checked = snap.lastProbeAt && Number.isFinite(Date.parse(snap.lastProbeAt)) ? `checked ${ago(Date.parse(snap.lastProbeAt), now)}` : 'not checked yet'
  // The selected tab is marked with a dot, not with the primary style: primary is for the one next action.
  const header = (
    <Box key="header" flexDirection="row" columnGap={1}>
      <Button key="tab-accounts" label={v.tab === 'accounts' ? '● Overview' : '○ Overview'} onPress={() => { void setView($, { tab: 'accounts' }); void refreshList($) }} />
      <Button key="tab-settings" label={v.tab === 'settings' ? '● Settings' : '○ Settings'} onPress={() => setView($, { tab: 'settings' })} />
    </Box>
  )

  if (v.tab === 'settings') {
    return (
      <Box flexDirection="column" rowGap={1}>
        {header}
        {renderSettings($, e, snap, s, v, rt, sessionId)}
      </Box>
    )
  }

  // ---- the auto-switch notice: names both accounts, Undo is a real switch back
  const noticeBox =
    notice === null ? null : (
      <Box key="notice" flexDirection="column">
        <Box borderStyle="round" borderColor="warning" paddingX={1} flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text>{NOTICE_TEXT(notice.fromName, notice.toName)}</Text>
          <Button key="notice-undo" label={UNDO_LABEL(notice.fromName)} onPress={() => undoSwitch($)} />
          <Button key="notice-dismiss" label="×" onPress={() => dismissSwitchNotice($)} />
        </Box>
        {flashLine('notice')}
      </Box>
    )

  // ---- the add-account flow: progress, or one line and Try again
  const addProgress =
    add === null ? null : add.phase === 'failed' ? (
      <Box key="add-failed" flexDirection="column" rowGap={1}>
        <Text color="error">{friendlyError(add.errorCode ?? 'login_not_started')}</Text>
        <Box flexDirection="row" columnGap={1}>
          <Button key="add-retry" label="Try again" variant="primary" onPress={() => addAccount($)} />
          <Button key="add-close" label="Close" onPress={() => cancelAddAccount($)} />
        </Box>
      </Box>
    ) : (
      <Box key="add-running" flexDirection="column" rowGap={1}>
        <Progress label={ADD_PHASE[add.phase]} />
        <Box flexDirection="row">
          <Button key="add-cancel" label="Cancel" onPress={() => cancelAddAccount($)} />
        </Box>
      </Box>
    )

  const errorLine =
    err === null ? null : (
      <Box key="error" flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text color="error">{err}</Text>
        <Button key="error-ok" label="OK" onPress={() => clearError($)} />
      </Box>
    )

  // ---- empty state: one primary action
  const isEmpty = accounts.length === 0 && flow === null && v.tokenError === null
  if (isEmpty) {
    const signedInUnsaved = snap.activeUnsaved !== null

    return (
      <Box flexDirection="column" rowGap={1}>
        {header}
        {noticeBox}
        <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1} rowGap={1}>
          <Text bold>Claude Accounts</Text>
          <Text>{EMPTY_LINE}</Text>
          {addProgress !== null ? (
            addProgress
          ) : v.saving ? (
            <Progress label="Saving this account" />
          ) : signedInUnsaved ? (
            <Box flexDirection="column">
              <Text dimColor>{`${snap.activeUnsaved?.email ?? 'Your account'} is signed in.`}</Text>
              <Box flexDirection="row">
                <Button key="save-current" label="Save this account" variant="primary" autoFocus onPress={() => saveCurrent($)} />
              </Box>
              <Text dimColor>A browser window opens next for the limit key.</Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              <Box flexDirection="row">
                <Button key="add-account" label="Add account" variant="primary" autoFocus onPress={() => addAccount($)} />
              </Box>
              <Text dimColor>{ADD_HINT}</Text>
            </Box>
          )}
        </Box>
        {errorLine}
      </Box>
    )
  }

  // ---- room across all accounts
  const totals = roomTotals(usages, now)
  const isWide = cols >= WIDE_COLUMNS && accounts.length >= 2
  const cardWidth = isWide ? Math.floor((cols - 1) / 2) : cols
  // Row: label 7, bar, "100% left" 9, "resets Wed 13:13" 16, three gaps, card border and padding 4.
  const barW = clampNum(cardWidth - 4 - 7 - 9 - 16 - 4, 6, 30)

  const roomBar = (left: number) => {
    const b = bar(left, barW)

    return (
      <Text color={roomTone(left)}>
        {b.whole}
        {b.part}
        <Text dimColor>{b.rest}</Text>
      </Text>
    )
  }
  const totalRow = (name: string, t: { left: number; of: number }) => {
    const share = t.of === 0 ? 0 : (100 * t.left) / t.of

    return (
      <Box key={`total-${name}`} flexDirection="row" columnGap={1}>
        <Text dimColor>{name.padEnd(7)}</Text>
        {t.of === 0 ? <Text dimColor>--</Text> : roomBar(share)}
        <Text>{freeText(t)}</Text>
      </Box>
    )
  }
  const roomBlock = (
    <Box key="room" flexDirection="column">
      <Text bold>Room across all accounts</Text>
      {totalRow('5-hour', totals.five)}
      {totalRow('Week', totals.week)}
    </Box>
  )

  // ---- account cards
  const gaugeRow = (name: string, used: number | undefined, reset: number | undefined, isWeek: boolean, a: AccountsAccount, showKey: boolean) => {
    if (used === undefined) {
      return (
        <Box key={`g-${a.label}-${name}`} flexDirection="row" columnGap={1}>
          <Text dimColor>{name.padEnd(7)}</Text>
          <Text dimColor>--</Text>
          {showKey && <Button key={`token-${a.label}-${name}`} label="Get limit key" onPress={() => startToken($, a.label)} />}
        </Box>
      )
    }
    const left = roomPct(used)

    return (
      <Box key={`g-${a.label}-${name}`} flexDirection="row" columnGap={1}>
        <Text dimColor>{name.padEnd(7)}</Text>
        {roomBar(left)}
        <Text>{`${left}% left`}</Text>
        {reset !== undefined && <Text dimColor>{resetText(reset, now, isWeek)}</Text>}
      </Box>
    )
  }

  const card = (a: AccountsAccount) => {
    const u = usageFor(a.label)
    const l = a.label
    const isBusy = busyLabel === l
    const chips = accountChips(a, u, now, isBusy)
    const probeError = a.probe?.error ?? null
    // Require a mutual match so removing a card or replacing its key clears both warnings.
    const matches = accounts.filter(other => other.label !== l && a.probe?.matchedLabels?.includes(other.label) && other.probe?.matchedLabels?.includes(l))
    const idx = accounts.findIndex(x => x.label === l)
    const many = accounts.length > 1
    const isRenaming = v.renaming === l
    const isRemoving = v.removing === l
    const menuOpen = v.menu === l
    const flowIsOn = flow !== null
    const keyNeeded = !flowIsOn && needsKey(a, u, now)
    const noReading = u?.fivePct === undefined && u?.weekPct === undefined

    let body
    if (isRenaming) {
      body = (
        <Box flexDirection="column">
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            <Input key={`name-${l}`} label="Name " value={a.name} autoFocus submitLabel="save" onSubmit={value => void renameAccount($, l, value)} />
            <Button key="rename-cancel" label="Cancel" onPress={() => setView($, { renaming: null, nameError: null })} />
          </Box>
          {v.nameError !== null && <Text color="error">{v.nameError}</Text>}
        </Box>
      )
    } else if (isRemoving) {
      body = (
        <Box flexDirection="column" rowGap={1}>
          <Text>{REMOVE_TEXT(a.name, a.isActive)}</Text>
          <Box flexDirection="row" columnGap={1}>
            <Button key={`remove-yes-${l}`} label="Yes, remove" variant="secondary" onPress={() => removeAccount($, l)} />
            <Button key="remove-cancel" label="Cancel" onPress={() => setView($, { removing: null })} />
          </Box>
        </Box>
      )
    } else {
      body = (
        <Box flexDirection="column">
          {gaugeRow('5-hour', u?.fivePct, u?.fiveResetsAt, false, a, keyNeeded && noReading)}
          {gaugeRow('Week', u?.weekPct, u?.weekResetsAt, true, a, false)}
          {chips.length > 0 && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
              {chips.map(c => (
                <Text key={c.text} color={c.tone === 'dim' ? undefined : c.tone} dimColor={c.tone === 'dim'}>
                  {c.text}
                </Text>
              ))}
            </Box>
          )}
          {matches.length > 0 && (
            <Text color="warning">{`Usage and resets matched ${matches.map(other => other.name).join(', ')} twice in a row. Check the browser login for this limit key.`}</Text>
          )}
          {probeError !== null && <Text dimColor>{friendlyError(probeError.code)}</Text>}
          {flashLine(`card-${l}`)}
          {keyNeeded && !noReading && (
            <Box flexDirection="row" marginTop={1}>
              <Button key={`token-${l}`} label="Get limit key" onPress={() => startToken($, l)} />
            </Box>
          )}
          {!a.isActive && a.hasLogin && busyLabel === null && (
            <Box flexDirection="row" marginTop={1}>
              <Button key={`switch-${l}`} label="Switch to this" onPress={() => doSwitch($, l, { expectFrom: snap.active ?? undefined })} />
            </Box>
          )}
          {menuOpen && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={1} marginTop={1}>
              <Button key={`rename-${l}`} label="Rename" onPress={() => setView($, { renaming: l, nameError: null, removing: null, menu: null })} />
              {many && idx > 0 && <Button key={`up-${l}`} label="Move up" onPress={() => moveAccount($, l, -1)} />}
              {many && idx < accounts.length - 1 && <Button key={`down-${l}`} label="Move down" onPress={() => moveAccount($, l, 1)} />}
              <Button key={`auto-${l}`} label={a.autoSwitch ? 'Leave out of auto-switch' : 'Include in auto-switch'} onPress={() => setAutoSwitch($, l, !a.autoSwitch)} />
              {a.hasToken && !flowIsOn && add === null && (
                <Button key={`replace-key-${l}`} label="Replace limit key" onPress={() => startToken($, l)} />
              )}
              <Button key={`remove-${l}`} label="Remove" variant="secondary" onPress={() => setView($, { removing: l, renaming: null, menu: null })} />
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box key={`card-${l}`} borderStyle="round" borderColor={a.isActive ? 'claude' : 'subtle'} paddingX={1} flexDirection="column" {...(isWide ? { width: cardWidth } : {})}>
        <Box flexDirection="row" columnGap={1}>
          <Text bold>{a.name}</Text>
          {a.isActive && <Text color="claude">● In use</Text>}
          {a.email && a.email !== a.name && <Text dimColor wrap="truncate-end">{a.email}</Text>}
          <Box flexGrow={1} />
          {!isRenaming && !isRemoving && <Button key={`menu-${l}`} label="…" onPress={() => setView($, { menu: menuOpen ? null : l })} />}
        </Box>
        {body}
      </Box>
    )
  }

  const cards = accounts.map(card)

  // ---- the signed-in login that is not saved yet
  const unsaved = snap.activeUnsaved ? (
    <Box key="card-unsaved" borderStyle="round" borderColor="warning" paddingX={1} flexDirection="column">
      <Text>{`${snap.activeUnsaved.email ?? 'This login'} is signed in but not saved.`}</Text>
      {v.saving ? (
        <Progress label="Saving this account" />
      ) : (
        <Box flexDirection="row">
          <Button key="save-current" label="Save this account" variant="primary" onPress={() => saveCurrent($)} />
        </Box>
      )}
    </Box>
  ) : null

  // ---- getting a limit key: the mod runs the browser sign-in, this card only shows it
  const flowLabel = flow?.label ?? v.tokenError?.label ?? null
  const flowAccount = accounts.find(a => a.label === flowLabel)
  const flowName = flowAccount?.name ?? flowLabel ?? ''
  const failedCode = flow === null ? (v.tokenError?.code ?? null) : null
  const flowCard =
    flowLabel === null ? null : (
      <Box key="card-token" borderStyle="round" borderColor="claude" paddingX={1} flexDirection="column" rowGap={1}>
        <Text bold>{`Getting a limit key for ${flowName}`}</Text>
        {flow !== null && flow.phase !== 'verifying' && (
          <Box flexDirection="column" rowGap={1}>
            <Text>{`Finish signing in in your browser. Use the claude.ai account ${flowAccount?.email ?? flowName}.`}</Text>
            {flowAccount?.hasToken && <Text dimColor>Your current key stays in place until the new key passes verification.</Text>}
            <Progress label="Waiting for the browser" />
            {flow.url !== null && (
              <Box flexDirection="column">
                <Text dimColor>Browser did not open?</Text>
                <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                  <Link href={flow.url} label="Open the sign-in page" />
                  <Button key="copy-link" label="Copy link" onPress={() => void $.ui.copy({ text: flow.url ?? '', surface: e.surface })} />
                </Box>
                <Text dimColor>On another computer? Open the link there. If the page shows a code, paste it here:</Text>
                <Input key="token-code" label="Code " value="" submitLabel="send" onSubmit={value => void sendTokenCode($, value)} />
              </Box>
            )}
          </Box>
        )}
        {flow !== null && flow.phase === 'verifying' && <Progress label="Checking the key…" />}
        {flow !== null && (
          <Box flexDirection="row">
            <Button key="token-cancel" label="Cancel" onPress={() => cancelToken($)} />
          </Box>
        )}
        {failedCode !== null && (
          <Box flexDirection="column" rowGap={1}>
            <Text color="error">{friendlyError(failedCode, { email: flowAccount?.email ?? null, name: flowName, isToken: true })}</Text>
            <Box flexDirection="row" columnGap={1}>
              <Button key="token-retry" label="Try again" variant="primary" onPress={() => startToken($, flowLabel)} />
              <Button key="token-dismiss" label="OK" onPress={() => setView($, { tokenError: null })} />
            </Box>
          </Box>
        )}
      </Box>
    )

  // ---- the dashed "Add account" card
  const addCard = (
    <Box key="card-add" borderStyle="dashed" borderColor="subtle" paddingX={1} flexDirection="column" {...(isWide ? { width: cardWidth } : {})}>
      <Text bold>{ADD_TITLE}</Text>
      {addProgress !== null ? (
        addProgress
      ) : (
        <Box flexDirection="column">
          <Box flexDirection="row" marginTop={1}>
            <Button key="add-account" label="Add account" variant="primary" onPress={() => addAccount($)} />
          </Box>
          <Text dimColor>{ADD_HINT}</Text>
        </Box>
      )}
    </Box>
  )

  // ---- footer
  const since = Date.parse(snap.pendingKeychainSync?.at ?? '')
  const mins = Number.isFinite(since) ? Math.max(0, Math.round((now - since) / 60000)) : undefined

  return (
    <Box flexDirection="column" rowGap={1}>
      {header}
      {noticeBox}
      {roomBlock}
      {isWide ? (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          {cards}
          {addCard}
        </Box>
      ) : (
        <Box flexDirection="column">
          {cards}
          {addCard}
        </Box>
      )}
      {unsaved}
      {flowCard}
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Button key="check-now" label="Check now" onPress={() => tick($, 'manual')} />
          {v.checking && <Text dimColor>Checking…</Text>}
        </Box>
        <Text dimColor>{`Auto-switch ${s.auto ? 'on' : 'off'} · ${checked}`}</Text>
      </Box>
      {flashLine('pane')}
      {v.secretsNote && v.denyRule !== null && (
        <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
          <Text color="warning">{SECRETS_NOTE}</Text>
          <Text>Add this rule to the deny list of your Claude Code permissions (permissions.deny in settings.json):</Text>
          <Text>{v.denyRule}</Text>
          <Box flexDirection="row" columnGap={1}>
            <Button key="copy-deny-note" label="Copy rule" onPress={() => void $.ui.copy({ text: v.denyRule ?? '', surface: e.surface })} />
            <Button key="deny-note-ok" label="OK" onPress={() => setView($, { secretsNote: false })} />
          </Box>
        </Box>
      )}
      {errorLine}
      {snap.pendingKeychainSync && <Text color={mins !== undefined && mins >= 30 ? 'error' : 'warning'}>{SYNC_PENDING(mins)}</Text>}
    </Box>
  )
}
