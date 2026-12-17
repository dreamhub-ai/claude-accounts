export type AccountsWindow = { pct: number; resetsAt: string | null; status: string | null }

export type AccountsProbe = {
  at: string
  ok: boolean
  httpStatus: number | null
  status: string | null
  fiveHour: AccountsWindow | null
  week: AccountsWindow | null
  matchedLabels?: string[]
  representativeClaim: string | null
  resetsAt: string | null
  error: { code: string; message: string } | null
}

export type AccountsAccount = {
  label: string
  name: string
  autoSwitch: boolean
  order: number
  email: string | null
  accountUuid: string | null
  organizationUuid: string | null
  organizationName: string | null
  subscription: string | null
  isActive: boolean
  hasLogin: boolean
  hasToken: boolean
  tokenExpiresAt: string | null
  savedAt: string | null
  probe: AccountsProbe | null
}

// blockFromUntil: the time the auto-switch blocked the account it left (ISO), when it set one.
export type AccountsSwitchRecord = { at: string; from: string | null; to: string; reason: string; auto: boolean; blockFromUntil?: string | null }

export type AccountsSnapshot = {
  active: string | null
  activeUnsaved: { email: string | null } | null
  signedIn: boolean
  accounts: AccountsAccount[]
  lastSwitch: AccountsSwitchRecord | null
  lastProbeAt: string | null
  blocked: Record<string, string>
  stores: { keychain: string | null; file: string | null } | null
  storeKind: 'keychain' | 'file' | null
  mirror: boolean
  pendingKeychainSync: { label: string | null; at: string | null } | null
  fetchedAt: number
}

export type AccountsLive = {
  fiveHour: { pct: number; resetsAt: string | null } | null
  week: { pct: number; resetsAt: string | null } | null
  at: number
}

export type AccountsSettings = {
  auto: boolean
  fiveHourPct: number
  weekPct: number
  checkMinutes: number
  cooldownMinutes: number
  notifyOnSwitch: boolean
  showBand: boolean
}

// What this machine offers, found once per session. `error` is a code friendlyError knows
// (for example 'unsupported' for a custom CLAUDE_CONFIG_DIR).
export type AccountsRuntime = { platform: string; storeKind: 'keychain' | 'file'; claudeFound: boolean } | { error: string }

export type AccountsTokenFlow = {
  label: string
  phase: 'starting' | 'browser' | 'verifying'
  url: string | null
  startedAt: number
}

export type AccountsFlash = { text: string; tone: 'ok' | 'error'; id: number }

export type AccountsDoctor = {
  version: string
  platform: string
  storeKind: 'keychain' | 'file'
  claudeFound: boolean
  keychain: string | null
  file: string | null
  mirror: boolean
  leaseHolder: string | null
  journalPending: boolean
  accounts: number
}

// What the pane shows besides the data: which tab, which card is in rename or remove mode, short messages.
export type AccountsView = {
  tab: 'accounts' | 'settings'
  renaming: string | null
  nameError: string | null
  removing: string | null
  // The card whose "…" menu (Rename, Move, Auto-switch, Remove) is open, or null.
  menu: string | null
  saving: boolean
  checking: boolean
  advanced: boolean
  tokenError: { label: string; code: string } | null
  flash: Record<string, AccountsFlash>
  doctor: AccountsDoctor | null
  denyRule: string | null
  doctorFailed: boolean
  confirmReset: boolean
  secretsNote: boolean
}

// The one-click "Add account" flow. phase:
// 'prepare'      saving the login Claude Code has now, so /login cannot lose it
// 'signin'       Claude's own /login runs (started by the mod); waiting for a new login to appear
// 'press-enter'  the mod could not start /login itself and put "/login" in the prompt box: press Enter
// 'saving'       a new login appeared; saving it
// 'key'          saved; the limit-key step runs (tokenFlow holds its progress)
// 'failed'       stopped; errorCode says why (friendlyError), the pane shows "Try again"
export type AccountsAddFlow = {
  phase: 'prepare' | 'signin' | 'press-enter' | 'saving' | 'key' | 'failed'
  startedAt: number
  // accountUuid signed in when the flow started; a different one means the new login is there
  baselineUuid: string | null
  // label of the account saved by this flow, once known
  label: string | null
  errorCode: string | null
}

// The notice after an automatic switch: "<fromName> is almost full. Switched to <toName>." [Undo]
// Stays until Undo, dismiss (x) or the next switch.
export type AccountsNotice = {
  from: string
  to: string
  fromName: string
  toName: string
  at: string
  reason: string
}

declare module 'claude-code' {
  interface PluginState {
    'account-switcher': {
      snapshot: Shaped<AccountsSnapshot | null>
      live: AccountsLive | null
      settings: Shaped<AccountsSettings>
      busy: string | null
      error: string | null
      runtime: AccountsRuntime | null
      tokenFlow: AccountsTokenFlow | null
      view: AccountsView
      addFlow: AccountsAddFlow | null
      notice: AccountsNotice | null
    }
  }
}
