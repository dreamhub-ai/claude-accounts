import { fail, SimulatedCrash } from './errors'
import type { Config, Ctx, Host, StoreKind } from './types'

export const DEFAULT_CLAUDE_SERVICE = 'Claude Code-credentials'
export const DEFAULT_STORE_SERVICE = 'claude-accounts'
export const PINNED_API_BASE = 'https://api.anthropic.com'
export const SECURITY_BIN = '/usr/bin/security'

// Lines for the debug log (security exit code and stderr, never a secret). helper.ts plugs in the sink.
let diagSink: ((text: string) => void) | null = null
export const setDiagSink = (fn: ((text: string) => void) | null): void => {
  diagSink = fn
}
export function diag(text: string): void {
  try {
    diagSink?.(text.slice(0, 400))
  } catch {
    // logging never breaks a call
  }
}

// The keychain answers like this when nobody can click a prompt.
export const isLockedAnswer = (exitCode: number, stderr: string): boolean =>
  exitCode === 36 || /interaction|user interaction is not allowed/i.test(stderr || '')

// Can this process save to the keychain? An attribute lookup is not enough: it answers even when the
// keychain is locked or nobody can click a prompt, and then every real save fails with exit 36. So
// write a throwaway item under our own service (the value is not a secret), then delete it.
export const PROBE_ACCOUNT = 'write-check'
export async function keychainReachable(host: Host, service = DEFAULT_STORE_SERVICE): Promise<boolean> {
  try {
    const add = await host.run([SECURITY_BIN, 'add-generic-password', '-U', '-a', PROBE_ACCOUNT, '-s', service, '-w', 'ok'], { timeoutMs: 10000 })
    if (add.exitCode !== 0) {
      diag(`keychain write check: security exit ${add.exitCode}: ${(add.stderr || '').trim()}`)

      return false
    }
    const del = await host.run([SECURITY_BIN, 'delete-generic-password', '-a', PROBE_ACCOUNT, '-s', service], { timeoutMs: 10000 })
    if (del.exitCode !== 0 && del.exitCode !== 44) diag(`keychain write check cleanup: security exit ${del.exitCode}`)

    return true
  } catch (e) {
    diag('keychain write check: security did not run: ' + (e instanceof Error ? e.message : 'error'))

    return false
  }
}

const KIND_FILE = 'store-kind.json'

async function savedChoice(host: Host, stateDir: string): Promise<StoreKind | null> {
  try {
    const text = await host.readFile(`${stateDir}/${KIND_FILE}`)
    if (text === null) return null
    const o = JSON.parse(text) as { kind?: unknown }

    return o.kind === 'keychain' || o.kind === 'file' ? o.kind : null
  } catch {
    return null
  }
}

// Saved accounts from before this choice existed live in the keychain (2.0.0 had no other store on a Mac).
async function hasLegacyAccounts(host: Host, stateDir: string): Promise<boolean> {
  try {
    const text = await host.readFile(`${stateDir}/state.json`)
    if (text === null) return false
    const o = JSON.parse(text) as { accounts?: unknown }

    return typeof o.accounts === 'object' && o.accounts !== null && Object.keys(o.accounts).length > 0
  } catch {
    return false
  }
}

// The store for this machine. A saved choice wins, so every session sees the same accounts.
// No choice yet: the keychain when this process can open it, else the private file.
export async function platformStoreKind(host: Host, stateDir?: string): Promise<{ kind: StoreKind; chosen: boolean }> {
  const mac = host.platform === 'darwin' && (await host.exists(SECURITY_BIN))
  if (stateDir !== undefined) {
    const saved = await savedChoice(host, stateDir)
    if (saved !== null) return { kind: saved === 'keychain' && !mac ? 'file' : saved, chosen: true }
  }
  if (!mac) return { kind: 'file', chosen: false }
  if (stateDir !== undefined && (await hasLegacyAccounts(host, stateDir))) return { kind: 'keychain', chosen: false }

  return { kind: (await keychainReachable(host)) ? 'keychain' : 'file', chosen: false }
}

// Called by the first vault write: records the choice so later sessions use the same store.
export async function persistStoreChoice(ctx: Ctx): Promise<void> {
  const cfg = ctx.cfg
  if (cfg.storeChosen !== false) return
  await ctx.host.mkdirp(cfg.stateDir, 0o700)
  await ctx.host.writeFileAtomic(`${cfg.stateDir}/${KIND_FILE}`, JSON.stringify({ version: 1, kind: cfg.storeKind }), 0o600)
  cfg.storeChosen = true
}

const BAD_CHARS = /["\\\n\r\0]/

export async function resolveConfig(host: Host): Promise<Config> {
  // Not under ~/.claude: every Claude Code session and agent reads that tree freely.
  const demo = host.demoDir !== undefined
  const stateDir = demo
    ? `${host.home}/state`
    : host.platform === 'darwin'
      ? `${host.home}/Library/Application Support/claude-accounts`
      : `${host.home}/.local/share/claude-accounts`
  const choice = demo ? { kind: 'file' as const, chosen: true } : await platformStoreKind(host, stateDir)
  const cfg: Config = {
    keychain: null,
    claudeService: DEFAULT_CLAUDE_SERVICE,
    claudeAccount: host.user ?? 'claude-code-user',
    storeService: DEFAULT_STORE_SERVICE,
    claudeJson: `${host.home}/.claude.json`,
    claudeDir: `${host.home}/.claude`,
    stateDir,
    mirrorDir: stateDir + '/vault',
    apiBase: PINNED_API_BASE,
    claudeBin: null,
    storeKind: choice.kind,
    storeChosen: choice.chosen,
    claudeKeychain: !demo && choice.kind === 'file' && host.platform === 'darwin' && (await host.exists(SECURITY_BIN)),
    testMode: false,
    fault: null,
  }
  if (!demo && ((await host.getenv('CLAUDE_CONFIG_DIR')) || (await host.getenv('CLAUDE_SECURESTORAGE_CONFIG_DIR')))) {
    fail('unsupported', 'Claude Accounts does not support a custom CLAUDE_CONFIG_DIR yet.')
  }
  validateConfig(cfg)

  return cfg
}

// These values go into the `security -i` line: no quote, backslash, newline or NUL.
function validateConfig(cfg: Config): void {
  const names: [string, string | null][] = [
    ['claude-service', cfg.claudeService],
    ['claude-account', cfg.claudeAccount],
    ['store-service', cfg.storeService],
    ['keychain', cfg.keychain],
  ]
  for (const [name, v] of names) {
    if (v !== null && (v === '' || BAD_CHARS.test(v))) fail('usage', 'Invalid characters in ' + name + '.')
  }
}

const under = (path: string, base: string): boolean => path === base || path.startsWith(base.replace(/\/+$/, '') + '/')

// The unsafe_test_config refusal, for tests that build a Config by hand.
export function checkTestConfig(cfg: Config, realHome: string): void {
  const problems: string[] = []
  if (cfg.storeKind === 'keychain' && !cfg.keychain) problems.push('--keychain is not set')
  if (cfg.claudeService === DEFAULT_CLAUDE_SERVICE) problems.push('the real Claude service name is in use')
  if (cfg.storeService === DEFAULT_STORE_SERVICE) problems.push('the real store service name is in use')
  const paths: [string, string][] = [
    ['claude-json', cfg.claudeJson],
    ['claude-dir', cfg.claudeDir],
    ['state-dir', cfg.stateDir],
    ['mirror-dir', cfg.mirrorDir],
  ]
  for (const [name, p] of paths) if (under(p, realHome)) problems.push(name + ' is under the real home')
  if (problems.length > 0) fail('unsafe_test_config', 'Test mode refused: ' + problems.join('; ') + '.')
}

export function faultAt(cfg: Config, step: string): void {
  if (cfg.testMode && cfg.fault === step) fail('internal', 'injected fault at ' + step)
  if (cfg.testMode && cfg.fault === 'crash_after_' + step) throw new SimulatedCrash(step)
}
