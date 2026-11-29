// Everything the user reads that is not a label: plain sentences with the fix. No codes, ever.

export type ErrorContext = {
  email?: string | null
  name?: string | null
  minutes?: number | null
  // The failed call was a switch: a timeout there can leave the switch half done.
  isSwitch?: boolean
  // The failed call was the limit-key sign-in: nobody retries it on their own.
  isToken?: boolean
}

const GENERIC = 'Something went wrong. Press Check now. If it happens again, press Copy under Settings > Advanced > Diagnostics and share it.'
const NO_KEYCHAIN = 'Your saved accounts are in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.'

// Every code the helper and the mod can produce. The test walks this list.
export const ERROR_CODES = [
  'usage',
  'bad_label',
  'bad_name',
  'unknown_label',
  'label_exists',
  'duplicate_account',
  'target_incomplete',
  'not_auto_target',
  'unsafe_test_config',
  'locked',
  'active_changed',
  'cooldown',
  'keychain_error',
  'keychain_locked',
  'vault_locked',
  'rolled_back',
  'rollback_failed',
  'network',
  'probe_failed',
  'setup_token_failed',
  'token_not_allowed',
  'setup_token_timeout',
  'wrong_account',
  'unconfirmed_account',
  'no_claude',
  'cancelled',
  'unsupported',
  'not_signed_in',
  'unsaved_active',
  'sealed_login',
  'too_long',
  'login_mismatch',
  'mirror_not_needed',
  'internal',
  'token_missing',
  'token_locked',
  'token_expired',
  'token_invalid',
  'spawn',
  'login_timeout',
  'login_not_started',
  'already_saved',
] as const

export const friendlyError = (code: string, ctx: ErrorContext = {}): string => {
  switch (code) {
    case 'keychain_locked':
    case 'vault_locked':
    case 'token_locked':
      return NO_KEYCHAIN
    case 'not_signed_in':
      return 'Claude Code is not signed in. Press Add account to sign in.'
    case 'unsaved_active':
      return 'The account you are signed in to is not saved yet. Press Save this account first so its login is not lost.'
    case 'cooldown':
      return `Claude Accounts switched less than ${ctx.minutes ?? 10} minutes ago. Wait a few minutes${(ctx.minutes ?? 10) > 5 ? ', or lower Minimum gap in Settings' : ''}.`
    case 'locked':
      return 'Another Claude session is switching right now. Try again in a few seconds.'
    case 'rolled_back':
      return 'The switch did not finish, and everything was put back as it was.'
    case 'rollback_failed':
      return 'The switch failed and could not be fully undone. Press Add account to sign in again.'
    case 'network':
      return ctx.isToken === true
        ? 'Could not reach Anthropic, so no key was saved. Check your connection, then press Try again.'
        : 'Claude Accounts could not reach Anthropic. It tries again on its own.'
    case 'probe_failed':
      return ctx.isToken === true
        ? 'Anthropic did not accept the key. Sign in again and try once more.'
        : 'Claude Accounts could not reach Anthropic. It tries again on its own.'
    case 'unconfirmed_account':
      return `Claude Accounts could not confirm that the key belongs to ${ctx.email ?? 'this account'}, so nothing was saved. Press Try again and sign in to claude.ai as that account.`
    case 'token_missing':
      return 'No limit key yet. Press Get limit key so limits show.'
    case 'token_expired':
    case 'token_invalid':
      return 'The limit key no longer works. Press Get limit key.'
    case 'token_not_allowed':
      return 'Your organization does not allow long-lived keys, so limits for this account cannot be shown. Switching still works.'
    case 'wrong_account':
      return `That key is for a different account. In your browser, sign in to claude.ai as ${ctx.email ?? 'the account you are adding'} and try again.`
    case 'no_claude':
      return 'Claude Accounts could not find the claude program.'
    case 'sealed_login':
      return 'Claude stored this login in a form that cannot be copied safely. Press Add account to sign in again.'
    case 'duplicate_account':
      return `This login is already saved as ${ctx.name ?? 'another account'}.`
    case 'usage':
    case 'bad_label':
      return 'Claude Accounts could not understand that request. Press Check now and try again.'
    case 'bad_name':
      return 'A name has 1 to 40 characters.'
    case 'unknown_label':
      return 'That account is no longer saved. Press Check now to refresh the list.'
    case 'label_exists':
      return 'An account with that name is already saved.'
    case 'target_incomplete':
      return 'That account has no saved login yet. Press Add account and sign in as that account.'
    case 'not_auto_target':
      return 'That account is left out of auto-switch. Switch to it by hand, or turn its Auto-switch on.'
    case 'unsafe_test_config':
      return 'Claude Accounts refused to run with test settings. Restart Claude Code.'
    case 'active_changed':
      return 'Your login changed while Claude Accounts was working, so it stopped. Press Check now and try again.'
    case 'keychain_error':
      return 'Claude Accounts could not use the keychain. Unlock it, then press Check now.'
    case 'setup_token_failed':
      return 'Sign-in ended before a limit key was made. Press Get limit key to try again.'
    case 'setup_token_timeout':
      return 'Sign-in took too long and was stopped. Press Get limit key to try again.'
    case 'cancelled':
      return 'Sign-in was cancelled.'
    case 'unsupported':
      return 'Claude Accounts cannot do that on this system.'
    case 'too_long':
      return 'That is too long. Use a shorter value.'
    case 'login_mismatch':
      return 'The login in Claude Code changed while saving. Press Check now and try again.'
    case 'mirror_not_needed':
      return 'This system has no keychain. Saved logins already live in a private file.'
    case 'spawn':
      return ctx.isSwitch === true
        ? 'The switch may be incomplete. Open Claude Accounts to see which account is active.'
        : 'Claude Accounts could not run a system tool. Press Check now. If it happens again, press Copy under Settings > Advanced > Diagnostics and share it.'
    case 'login_timeout':
      return 'Sign-in did not finish in 10 minutes. Press Try again.'
    case 'login_not_started':
      return 'Claude Accounts could not start the sign-in. Press Try again.'
    case 'already_saved':
      return 'That account is already saved.'
    default:
      return GENERIC
  }
}

export const SYNC_PENDING = (minutes: number | undefined): string =>
  `Some Claude windows still use the old login${minutes !== undefined ? ` (${minutes} min)` : ''}. They follow the next time Claude Accounts can open the Mac keychain.`

export const EMPTY_INTRO = 'Claude Accounts shows the limits of each of your Claude accounts and switches to the one with the most room.'
export const NOT_SIGNED_IN = 'Claude Code is not signed in. Press Add account to sign in.'
export const EMPTY_LINE = 'See the limits of every Claude account you use and switch with one click.'
export const NOTICE_TEXT = (fromName: string, toName: string): string => `${fromName} is almost full. Switched to ${toName}.`
export const UNDO_LABEL = (fromName: string): string => `Undo: back to ${fromName}`
export const ADD_TITLE = '+ Add account'
export const ADD_HINT = "Sign in and you're done"
export const ADD_PHASE = {
  prepare: 'Saving your current account…',
  signin: 'Sign in in the window Claude opened.',
  'press-enter': 'Press Enter to sign in.',
  saving: 'Saving the new account…',
  key: 'Getting the limit key…',
} as const
export const REMOVE_TEXT = (name: string, isActive: boolean): string =>
  `Remove ${name}? Its saved login and limit key are deleted from this computer for good. You can save it again later by signing in to it.${isActive ? ' You stay signed in.' : ''}`
export const MIRROR_WARNING =
  'Some Claude windows cannot open the keychain. With this on, Claude Accounts keeps a private file copy of your saved logins so those windows can switch too. Any program that runs as you can read that file. Saved logins in the keychain can be read by any program that runs as you as well. Only Claude\'s own Read tool can be blocked.'
export const SAVE_NEXT = 'A browser window opens next, to get the limit key that lets Claude Accounts read your limits.'
export const SECRETS_NOTE =
  'Your saved logins and limit keys are in a private folder, but any program that runs as you can read them, an agent with shell access included. Only Claude\'s own Read tool can be blocked.'
export const FILE_STORE_WARNING =
  'On this system Claude Accounts keeps your saved logins and limit keys in a private folder. Any program that runs as you, an agent with shell access included, can read them. Only Claude\'s own Read tool can be blocked.'

export const STORE_LINE = (kind: 'keychain' | 'file' | null, mac = true): string | null =>
  kind === 'keychain' ? 'Saved logins: Mac keychain' : kind === 'file' ? `Saved logins: private file, only your ${mac ? 'Mac ' : ''}user can read it` : null
