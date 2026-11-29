// The Settings tab: grouped controls, current value always visible, a change applies at once
// and says "Saved" next to the control.
import type { RenderChildren, RenderInput } from 'claude-code'

import type { AccountsRuntime, AccountsSettings, AccountsSnapshot, AccountsView } from '../types'
import { FILE_STORE_WARNING, MIRROR_WARNING, STORE_LINE } from './copy'
import { changeSettings, loadDiagnostics, loadMirror, recheck, setMirror, setView } from './helper'
import type { Engine } from './helper'
import { CHECK_MINUTES, COOLDOWN_MINUTES, DEFAULT_SETTINGS, diagLine, stepPct } from './lib'

const LABEL_W = 30

export function renderSettings($: Engine, e: RenderInput<'Pane'>, snap: AccountsSnapshot | null, s: AccountsSettings, v: AccountsView, rt: AccountsRuntime | null, sessionId: string) {
  const { Box, Text, Button, Select } = $.ui.resolve(e)
  const dim = !s.auto
  const storeKind = snap?.storeKind ?? (rt !== null && 'storeKind' in rt ? rt.storeKind : null)

  const flashOf = (key: string) => {
    const f = v.flash[key]

    return f ? <Text color={f.tone === 'ok' ? 'success' : 'error'}>{f.text}</Text> : null
  }
  const row = (key: string, label: string, control: RenderChildren, help?: string, isDim = false) => (
    <Box key={`row-${key}`} flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Box width={LABEL_W}>
          <Text dimColor={isDim}>{label}</Text>
        </Box>
        {control}
        {flashOf(key)}
      </Box>
      {help !== undefined && <Text dimColor>{help}</Text>}
    </Box>
  )
  // Two buttons: the dot shows the state, each button names the state it sets.
  const toggle = (key: string, field: 'auto' | 'notifyOnSwitch' | 'showBand', on: boolean) => (
    <Box key={key} flexDirection="row" columnGap={1}>
      <Button key={`${key}-on`} label={on ? '● On' : '○ On'} onPress={() => changeSettings($, { [field]: true }, key)} />
      <Button key={`${key}-off`} label={on ? '○ Off' : '● Off'} onPress={() => changeSettings($, { [field]: false }, key)} />
    </Box>
  )
  // Both buttons stay in place at every value, so the next click lands on the same control. Big steps first.
  const stepper = (field: 'fiveHourPct' | 'weekPct', key: string) => {
    const val = s[field]
    const by = (d: number) => () => changeSettings($, { [field]: stepPct(val, d) }, key)

    return (
      <Box flexDirection="row" columnGap={1}>
        <Button key={`${key}-dec5`} label="−5" dimColor={dim} onPress={by(-5)} />
        <Button key={`${key}-dec`} label="−1" dimColor={dim} onPress={by(-1)} />
        <Text dimColor={dim}>{`${val}%`}</Text>
        <Button key={`${key}-inc`} label="+1" dimColor={dim} onPress={by(1)} />
        <Button key={`${key}-inc5`} label="+5" dimColor={dim} onPress={by(5)} />
      </Box>
    )
  }

  const keyChain = storeKind === 'keychain'
  const diag = v.doctor ? `${diagLine(v.doctor, sessionId)} · ${v.doctor.accounts} ${v.doctor.accounts === 1 ? 'account' : 'accounts'}` : null

  return (
    <Box flexDirection="column" rowGap={1}>
      <Box flexDirection="column">
        <Text bold>Switching</Text>
        {row(
          'auto',
          'Auto-switch',
          toggle('set-auto', 'auto', s.auto),
          'Moves Claude Code to the account with the most room when the current one gets close to its limit.',
        )}
        {!s.auto && <Text dimColor>The settings below apply only when Auto-switch is on.</Text>}
        {row('five', 'Switch at 5-hour use', stepper('fiveHourPct', 'five'), undefined, dim)}
        {row('week', 'Switch at weekly use', stepper('weekPct', 'week'), undefined, dim)}
        {row(
          'check-every',
          'Check limits every',
          <Select
            key="check-every"
            options={CHECK_MINUTES.map(n => ({ value: String(n), label: `${n} min` }))}
            value={String(s.checkMinutes)}
            onSelect={value => void changeSettings($, { checkMinutes: Number(value) }, 'check-every')}
          />,
          undefined,
          dim,
        )}
        {row(
          'gap',
          'Minimum gap between switches',
          <Select
            key="gap"
            options={COOLDOWN_MINUTES.map(n => ({ value: String(n), label: `${n} min` }))}
            value={String(s.cooldownMinutes)}
            onSelect={value => void changeSettings($, { cooldownMinutes: Number(value) }, 'gap')}
          />,
          undefined,
          dim,
        )}
      </Box>
      <Box flexDirection="column">
        <Text bold>Display</Text>
        {row('notify', 'Note when switching', toggle('set-notify', 'notifyOnSwitch', s.notifyOnSwitch))}
        {row('band', 'Band above the prompt', toggle('set-band', 'showBand', s.showBand), 'When off, Claude Accounts is still in the command menu as /accounts.')}
      </Box>
      <Box flexDirection="column">
        <Button
          key="advanced"
          label={v.advanced ? 'Hide advanced' : 'Show advanced'}
          onPress={async () => {
            await setView($, { advanced: !v.advanced, confirmReset: false })
            if (!v.advanced) {
              await loadDiagnostics($)
              await loadMirror($)
            }
          }}
        />
        {v.advanced && (
          <Box flexDirection="column" rowGap={1} marginTop={1}>
            <Box flexDirection="column">
              <Text bold>Saved logins</Text>
              {STORE_LINE(storeKind, rt !== null && 'platform' in rt ? rt.platform === 'darwin' : true) !== null && (
                <Text dimColor>{STORE_LINE(storeKind, rt !== null && 'platform' in rt ? rt.platform === 'darwin' : true)}</Text>
              )}
              {keyChain &&
                row(
                  'mirror',
                  'File backup of saved logins',
                  <Box key="mirror-ctl" flexDirection="row" columnGap={1}>
                    <Button key="set-mirror-on" label={snap?.mirror ? '● On' : '○ On'} onPress={() => setMirror($, true)} />
                    <Button key="set-mirror-off" label={snap?.mirror ? '○ Off' : '● Off'} onPress={() => setMirror($, false)} />
                  </Box>,
                )}
              <Text color="warning">{keyChain ? MIRROR_WARNING : FILE_STORE_WARNING}</Text>
              {(!keyChain || snap?.mirror) && v.denyRule !== null && (
                <Box flexDirection="column">
                  <Text>Add this rule to the deny list of your Claude Code permissions (permissions.deny in settings.json) so Claude cannot read the folder:</Text>
                  <Text>{v.denyRule}</Text>
                  <Box flexDirection="row">
                    <Button key="copy-deny" label="Copy rule" onPress={() => void $.ui.copy({ text: v.denyRule ?? '', surface: e.surface })} />
                  </Box>
                </Box>
              )}
            </Box>
            <Box flexDirection="column">
              <Text bold>Diagnostics</Text>
              {diag !== null ? (
                <Text dimColor>{diag}</Text>
              ) : v.doctorFailed ? (
                <Text color="error">Could not read the diagnostics. Press Check again.</Text>
              ) : (
                <Text dimColor>Reading diagnostics…</Text>
              )}
              <Text dimColor>The line holds no secrets. It names this session by its id: remove that if you prefer before you share it.</Text>
              <Box flexDirection="row" columnGap={1}>
                {diag !== null && <Button key="copy-diag" label="Copy" onPress={() => void $.ui.copy({ text: diag, surface: e.surface })} />}
                <Button key="recheck" label="Check again" onPress={() => recheck($)} />
              </Box>
            </Box>
            <Box flexDirection="column">
              <Text bold>Reset</Text>
              <Text dimColor>Puts every setting on this page back to its default. Your saved accounts stay.</Text>
              {v.confirmReset ? (
                <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                  <Text>Reset all settings?</Text>
                  <Button
                    key="reset-yes"
                    label="Yes, reset"
                    variant="secondary"
                    onPress={async () => {
                      await setView($, { confirmReset: false })
                      await changeSettings($, DEFAULT_SETTINGS, 'reset', 'Defaults restored. The band above the prompt is on.')
                    }}
                  />
                  <Button key="reset-no" label="Cancel" onPress={() => setView($, { confirmReset: false })} />
                </Box>
              ) : (
                <Box flexDirection="row" columnGap={1}>
                  <Button key="reset" label="Reset to defaults" variant="secondary" onPress={() => setView($, { confirmReset: true })} />
                  {flashOf('reset')}
                </Box>
              )}
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  )
}
