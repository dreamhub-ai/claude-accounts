// Shared contracts for Claude Accounts v2. Every lane codes against this file.
//
// hooks/core/*      the ported helper: stores, vault, journal, switch, probe, limit key.
//                   Pure logic over a Host, so tests run it on a fake machine (tests/fake-host.ts).
// hooks/core/host.ts the one real Host, over $.process.run / $.process.spawn / $.fs / $.http.
// hooks/helper.ts   the mod's actions and atoms; calls core directly. The UI imports only from it.
//
// Secrets (refresh tokens, setup-tokens, the keychain item) live in local variables of core
// functions only. They never go into an error message, a returned result, $.store, $.state,
// $.ui.log or a toast. They reach `security` and `sh` on stdin. One exception, as Claude Code
// does: a Claude Code login item over the `security -i` line limit, and the undo copy of it a
// switch keeps, are written in argv as hex (see core/keychain.ts). Nothing else goes in argv.
import type { EngineInterface } from 'claude-code'

import type {
  AccountsAddFlow,
  AccountsDoctor,
  AccountsLive,
  AccountsNotice,
  AccountsRuntime,
  AccountsSettings,
  AccountsSnapshot,
  AccountsTokenFlow,
  AccountsView,
} from '../../types'

// =====================================================================================
// Host: everything core needs from the machine. host.ts implements it; tests fake it.
// =====================================================================================

export type Platform = 'darwin' | 'linux' | 'other'
export type StoreKind = 'keychain' | 'file'

export type RunOptions = {
  // Text written to the child's stdin, then closed. The ONLY way a secret reaches a child.
  stdin?: string
  // Set over the host environment (cannot unset: use `/usr/bin/env -u NAME` in argv for that).
  env?: Record<string, string>
  // Default 30000; at most 600000 (the $.process.run cap).
  timeoutMs?: number
  cwd?: string
}

export type RunResult = { exitCode: number; stdout: string; stderr: string }

export type SpawnChunk = { stream: 'stdout' | 'stderr'; text: string }
export type SpawnEnd = { code: number | null; signal: string | null }

// A running child (only setup-token uses it). next() yields output pieces, then done with the end.
// stop() kills the child (and, for $.process.spawn, its loop); safe to call twice or after the end.
export interface SpawnHandle {
  next(): Promise<IteratorResult<SpawnChunk, SpawnEnd>>
  stop(): Promise<void>
}

// lstat-like facts of a path (never follows a final symlink).
export type FileInfo = {
  kind: 'file' | 'dir' | 'link' | 'other'
  mode: number // permission bits only, e.g. 0o600
  nlink: number
  uid: number
  ino: string // compared for equality only
  size: number
  mtimeMs: number
}

export type FetchInit = { method: 'POST' | 'GET'; headers: Record<string, string>; body?: string; timeoutMs?: number }
export type FetchResult = { status: number; headers: Record<string, string> }

export interface Host {
  readonly platform: Platform
  readonly home: string // absolute, no trailing slash
  // Set only in demo mode (CLAUDE_ACCOUNTS_DEMO): a folder of mock data that stands in for the home.
  readonly demoDir?: string
  readonly uid: number
  // $USER when it matches /^[a-zA-Z0-9._-]+$/, else null
  readonly user: string | null

  // A command by argv, no shell. Rejects only when it cannot start or times out.
  run(argv: readonly string[], opts?: RunOptions): Promise<RunResult>
  spawn(argv: readonly string[], opts?: { env?: Record<string, string>; cwd?: string }): SpawnHandle

  // Text of a file, or null when it does not exist. Rejects on other errors.
  readFile(path: string): Promise<string | null>
  lstat(path: string): Promise<FileInfo | null>
  exists(path: string): Promise<boolean>
  // Write a new temp file in the same folder, created exclusively (noclobber) with `mode`
  // (umask 077 first), then rename it over `path`. Creates missing folders 0700.
  // Text goes to the child on stdin, never argv.
  writeFileAtomic(path: string, text: string, mode: number): Promise<void>
  // unlink; a missing file is not an error. Never removes a directory.
  remove(path: string): Promise<void>
  // mkdir -p with mode for the LAST folder (parents 0700 when created).
  mkdirp(path: string, mode: number): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  // Names in a folder (no . or ..); [] when missing.
  list(dir: string): Promise<string[]>
  // Where a path lands (symlinks resolved); for a path that does not exist, its folder's real
  // path joined with its name.
  realpath(path: string): Promise<string>
  // Atomic mkdir of one folder: true when this call made it, false when it already exists.
  mkdirLock(path: string): Promise<boolean>
  // rmdir; false when not empty, missing or refused.
  unlock(path: string): Promise<boolean>
  rename(from: string, to: string): Promise<boolean>
  // Set mtime to now; ignore errors.
  touch(path: string): Promise<void>
  // macOS: the Time Machine exclusion xattr; elsewhere nothing.
  excludeFromBackup(path: string): Promise<void>

  now(): Promise<number> // ms since epoch
  sleep(ms: number): Promise<void>
  getenv(name: string): Promise<string | null>
  fetch(url: string, init: FetchInit): Promise<FetchResult> // rejects on network error
  sha256Hex(text: string): Promise<string> // lowercase hex of the UTF-8 bytes
  randomId(): string // for temp names
}

// =====================================================================================
// Errors (core/errors.ts)
// =====================================================================================

// Every code core can raise. Every error code core can raise.
export type ErrorCode =
  | 'usage' | 'bad_label' | 'unknown_label' | 'label_exists' | 'duplicate_account' | 'target_incomplete'
  | 'unsafe_test_config' | 'locked' | 'active_changed' | 'cooldown' | 'keychain_error' | 'keychain_locked'
  | 'vault_locked' | 'rolled_back' | 'rollback_failed' | 'network' | 'probe_failed' | 'unsupported'
  | 'not_signed_in' | 'unsaved_active' | 'sealed_login' | 'too_long' | 'login_mismatch' | 'bad_name'
  | 'not_auto_target' | 'mirror_not_needed' | 'setup_token_failed' | 'token_not_allowed'
  | 'setup_token_timeout' | 'wrong_account' | 'unconfirmed_account' | 'no_claude' | 'cancelled' | 'bad_code' | 'no_token_flow' | 'internal'

// Codes the add-account flow adds (helper.ts), shown through friendlyError too.
export type AddFlowErrorCode = 'login_timeout' | 'login_not_started' | 'already_saved'

// core/errors.ts exports:
//   class HelperError extends Error { code: ErrorCode; step: string | null; constructor(code, message, step?) }
//   function fail(code: ErrorCode, message: string, step?: string): never
//   class SimulatedCrash extends Error   // test faults "crash_after_<step>": skips every undo
//   function isHelperError(e: unknown): e is HelperError
export type ErrorsModule = {
  fail: (code: ErrorCode, message: string, step?: string) => never
}

// =====================================================================================
// Config (core/config.ts)
// =====================================================================================

export type Config = {
  keychain: string | null // explicit keychain file for every `security` call; null = default
  claudeService: string // "Claude Code-credentials"
  claudeAccount: string // host.user ?? "claude-code-user"
  storeService: string // "claude-accounts"
  claudeJson: string // ~/.claude.json
  claudeDir: string // ~/.claude
  stateDir: string // macOS ~/Library/Application Support/claude-accounts, else ~/.local/share/claude-accounts
  mirrorDir: string // <stateDir>/vault
  apiBase: string // "https://api.anthropic.com" outside test mode, always
  claudeBin: string | null // null = look it up (setupToken.findClaude)
  storeKind: StoreKind
  // resolveConfig() only: false until the first save writes the choice into store-kind.json; undefined in tests.
  storeChosen?: boolean
  // resolveConfig() only: the file store is chosen on macOS, and the Claude login item is still read and written
  // through /usr/bin/security when it answers. Undefined (false) in tests that build a Config by hand.
  claudeKeychain?: boolean
  // Tests only. resolveConfig() always gives false / null; tests build Config by hand.
  testMode: boolean
  // Test fault: a step name (throws internal at that step), "crash_after_<step>" (SimulatedCrash),
  // "kc_locked" (every security call answers exit 36).
  fault: string | null
}

// core/config.ts exports:
//   DEFAULT_CLAUDE_SERVICE, DEFAULT_STORE_SERVICE, PINNED_API_BASE, SECURITY_BIN = '/usr/bin/security'
//   resolveConfig(host): Promise<Config>   // refuses CLAUDE_CONFIG_DIR / CLAUDE_SECURESTORAGE_CONFIG_DIR
//                                          // (fail 'unsupported'); reads no CLAUDE_ACCOUNTS_* variable
//   platformStoreKind(host): Promise<StoreKind>   // darwin + /usr/bin/security exists -> keychain
//   faultAt(cfg, step): void
//   checkTestConfig(cfg, realHome): void   // the unsafe_test_config refusal, for tests that build Config
export type ConfigModule = {
  resolveConfig: (host: Host) => Promise<Config>
  faultAt: (cfg: Config, step: string) => void
}

// Everything a core function needs. One Ctx per helper call; kc made by makeKeychain(ctx).
export type Ctx = { host: Host; cfg: Config }

// =====================================================================================
// JSON values (claude files keep key order: plain objects, insertion order)
// =====================================================================================

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type JsonObject = { [k: string]: Json }

// =====================================================================================
// Keychain + file store (core/keychain.ts, core/filestore.ts)
// =====================================================================================

export type ItemState = 'present' | 'absent' | 'unreachable' | 'unknown' | 'unsupported'

// argvOverLimit: a value over the `security -i` line limit is written in argv instead of refused,
// and a JSON value's tab, newline and carriage return are written as spaces so it stays valid JSON.
// Only for the Claude Code login item and the undo copy of it.
export type WriteOptions = { argvOverLimit?: boolean }

// The macOS keychain over /usr/bin/security, or (storeKind 'file') the private vault files.
// Same surface for both.
export interface Keychain {
  readonly noKeychain: boolean
  // Called before every store call (keeps held Claude locks fresh). null when none.
  beforeCall: (() => Promise<void>) | null
  read(service: string, account: string): Promise<string | null>
  write(service: string, account: string, text: string, opts?: WriteOptions): Promise<void>
  delete(service: string, account: string): Promise<void>
  itemState(service: string, account: string): Promise<ItemState>
  claudeItemState(): Promise<ItemState>
  claudeItemRaw(): Promise<string | null>
  writeClaudeItemText(text: string): Promise<void>
  pieceReadRaw(label: string, piece: string): Promise<string | null>
  pieceWriteRaw(label: string, piece: string, text: string): Promise<void>
  pieceRead(label: string, piece: string): Promise<Json | null>
  pieceWrite(label: string, piece: string, value: Json): Promise<void>
  pieceDelete(label: string, piece: string): Promise<void>
}

// core/keychain.ts exports:
//   LINE_LIMIT = 4032
//   escapeAscii(text): string
//   buildAddLine(account, service, text, keychain: string | null): string
//   ARGV_HEX_LIMIT, buildAddArgv(...): string[], fitsKeychain(...): boolean
//   class SecurityKeychain implements Keychain   (constructor(ctx))
// core/filestore.ts exports:
//   vaultDir(cfg): string
//   dirOk(ctx, dir, create, what?): Promise<boolean>
//   class FileKeychain implements Keychain        (constructor(ctx))
//   makeKeychain(ctx): Keychain                    // FileKeychain when cfg.storeKind === 'file'
export type KeychainModule = {
  LINE_LIMIT: number
  escapeAscii: (text: string) => string
  buildAddLine: (account: string, service: string, text: string, keychain: string | null) => string
  makeKeychain: (ctx: Ctx) => Keychain
}

// =====================================================================================
// Claude files (core/claudefiles.ts)
// =====================================================================================

// core/claudefiles.ts exports:
//   LOGIN_KEYS (12 names), CACHE_KEYS, MAX_SECRET_FILE = 1048576
//   parseItem(raw): JsonObject                      // throws Error when not an object
//   splitLogin(item): [login, rest]
//   mergeLogin(item, login): JsonObject
//   isSealedLogin(item): boolean
//   readConfig(ctx, path): Promise<{ raw: string; obj: JsonObject } | null>   // null when missing; throws on bad JSON
//   swapAccount(cfgObj, oauthAccount): { obj: JsonObject; cleared: string[] }
//   dumpConfig(obj, like: string | null): string   // JSON.stringify(obj, null, 2) + "\n" when like ends with \n or is null
//   writeAtomic(ctx, path, text): Promise<void>     // keeps the old mode, else 0600
//   writeSecretFile(ctx, path, text): Promise<void> // refuses symlink / non-regular / nlink>1 / foreign uid ('unsupported', step 'file'); too_long over 1 MiB
//   loginFp(item): Promise<string | null>           // sha256(refreshToken) hex [:16]
//   loginHash(login): Promise<string>               // sha256(sorted-key ASCII JSON, v1-compatible) hex [:16]
//   stableJson(value): string                       // json.dumps(sort_keys=True, separators=(",",":")), ensure_ascii=True
export type ClaudeFilesModule = {
  LOGIN_KEYS: readonly string[]
  CACHE_KEYS: readonly string[]
  MAX_SECRET_FILE: number
  parseItem: (raw: string) => JsonObject
  splitLogin: (item: JsonObject) => [JsonObject, JsonObject]
  mergeLogin: (item: JsonObject, login: JsonObject) => JsonObject
  isSealedLogin: (item: JsonObject) => boolean
  swapAccount: (cfgObj: JsonObject, oauthAccount: JsonObject) => { obj: JsonObject; cleared: string[] }
  dumpConfig: (obj: JsonObject, like: string | null) => string
  loginFp: (item: JsonObject) => Promise<string | null>
  loginHash: (login: JsonObject) => Promise<string>
  stableJson: (value: Json) => string
}

// =====================================================================================
// Login stores (core/stores.ts)
// =====================================================================================

export type StoreName = 'keychain' | 'file'
export type StoreState = 'present' | 'absent' | 'unreachable' | 'unreadable' | 'sealed' | 'unsupported'

export type StoreRead = {
  name: StoreName
  state: StoreState
  raw: string | null
  item: JsonObject | null
  info: FileInfo | null // file store only
}

export type OwnerKind = 'exact' | 'fp' | 'legacy' | 'unsaved'

// core/stores.ts exports:
//   credPath(cfg): string                                  // <claudeDir>/.credentials.json
//   readKeychain(kc): Promise<StoreRead>
//   readFile(ctx): Promise<StoreRead>                       // lstat checks, read, lstat again (same ino, size)
//   dumpItem(obj): string                                   // compact JSON
//   writeFile(ctx, obj) / writeFileText(ctx, text) / deleteFile(ctx)
//   loginOf(item): JsonObject | null
//   expires(login): number
//   owner(login, st, activeLabel): Promise<[OwnerKind, string | null]>
//   newest(cands: [StoreName, JsonObject | null][]): [StoreName, JsonObject] | null
//   bestLogin(cands): [StoreName, JsonObject] | null
//   isEnded(item): boolean
export type StoresModule = {
  credPath: (cfg: Config) => string
  readKeychain: (kc: Keychain) => Promise<StoreRead>
  readFile: (ctx: Ctx) => Promise<StoreRead>
  loginOf: (item: JsonObject | null) => JsonObject | null
  expires: (login: JsonObject) => number
  owner: (login: JsonObject, st: State, activeLabel: string | null) => Promise<[OwnerKind, string | null]>
  bestLogin: (cands: [StoreName, JsonObject | null][]) => [StoreName, JsonObject] | null
  isEnded: (item: JsonObject) => boolean
}

// =====================================================================================
// Locks (core/locks.ts)
// =====================================================================================

// Claude Code's own mkdir locks, taken in this order and released in reverse:
// .oauth_refresh.lock, .design_oauth_refresh.lock, .cloud_sessions_oauth_refresh.lock,
// .hybrid_oauth_refresh.lock (stale 60 s), realpath(claudeDir)+".lock" (60), .storage-write.lock (15),
// realpath(claudeJson)+".lock" (10). Default wait 10 s.
export interface ClaudeLocks {
  touchAll(): Promise<void>
  release(): Promise<void>
}

// Our own mutexes replace file locks: mkdir locks in stateDir, "state.lock.d" (stale 15 s)
// and "switch.lock.d" (stale 150 s, touched while held). blocking=false fails at once with 'locked'.
export interface OwnLock {
  release(): Promise<void>
  touch(): Promise<void>
}

// core/locks.ts exports:
//   LOCK_TIMEOUT_MS = 10000
//   class DirLock { constructor(ctx, path, staleMs); acquire(deadlineMs): Promise<void>; touch(); release() }
//   takeClaudeLocks(ctx, timeoutMs?): Promise<ClaudeLocks>
//   withClaudeLocks<T>(ctx, fn: (locks) => Promise<T>, timeoutMs?): Promise<T>
//   takeOwnLock(ctx, name: 'state' | 'switch', blocking: boolean, timeoutMs?): Promise<OwnLock>
//   withOwnLock<T>(ctx, name, blocking, fn, timeoutMs?): Promise<T>
export type LocksModule = {
  withClaudeLocks: <T>(ctx: Ctx, fn: (locks: ClaudeLocks) => Promise<T>, timeoutMs?: number) => Promise<T>
  withOwnLock: <T>(ctx: Ctx, name: 'state' | 'switch', blocking: boolean, fn: (lock: OwnLock) => Promise<T>, timeoutMs?: number) => Promise<T>
}

// =====================================================================================
// State (core/state.ts) — the same state.json / lease.json as v1, so saved accounts carry over
// =====================================================================================

export type ProbeWindow = { pct: number | null; resetsAt: string | null; status: string | null }

export type Probe = {
  at: string
  ok: boolean
  httpStatus: number | null
  status: string | null
  fiveHour: ProbeWindow | null
  week: ProbeWindow | null
  matchedLabels?: string[]
  representativeClaim: string | null
  resetsAt: string | null
  error: { code: string; message: string } | null
}

export type AccountEntry = {
  accountUuid: string | null
  organizationUuid: string | null
  email: string | null
  organizationName: string | null
  subscription: string | null
  loginKeys: string[]
  savedAt: string
  hasToken: boolean
  tokenCreatedAt: string | null
  tokenExpiresAt: string | null
  fp: string | null
  hash: string
  loginExpiresAt: number
  order: number
  autoSwitch: boolean
  name: string
}

export type SwitchRecord = {
  at: string
  from: string | null
  to: string
  reason: string
  auto: boolean
  stores?: Record<string, string>
  blockFromUntil?: string | null // NEW in v2: the block set on `from`, for Undo's hold
}

export type State = {
  version: 1
  accounts: Record<string, AccountEntry>
  probes: Record<string, Probe>
  lastSwitch: SwitchRecord | null
  lastProbeAt: string | null
  blocked: Record<string, string>
  pendingKeychainSync: { label: string; at: string } | null
}

export type LeaseResult = { leader: boolean; holder: string | null; expiresAt: string | null }

// core/state.ts exports:
//   iso(ms): string ("2026-01-31T12:00:00Z", whole seconds)   parseIso(s): number | null (ms)
//   defaultState(): State     normalize(st): State
//   load(ctx): Promise<State>                       // under the state lock
//   save(ctx, st): Promise<void>
//   txn<T>(ctx, fn: (st: State) => Promise<T> | T): Promise<T>   // read-modify-write under the state lock
//   readLease(ctx): Promise<{ holder: string; expiresAt: string } | null>
//   lease(ctx, holder, ttlSec, release): Promise<LeaseResult>
export type StateModule = {
  iso: (ms: number) => string
  parseIso: (s: unknown) => number | null
  load: (ctx: Ctx) => Promise<State>
  txn: <T>(ctx: Ctx, fn: (st: State) => Promise<T> | T) => Promise<T>
  lease: (ctx: Ctx, holder: string, ttlSec: number, release: boolean) => Promise<LeaseResult>
}

// =====================================================================================
// Vault (core/vault.ts) and journal (core/journal.ts)
// =====================================================================================

export type Pieces = Record<string, string | null>
export type MirrorCopy = { hash: string | null; pieces: Record<string, string>; dirty: string[] }
export type VaultSnapshot = { label: string; pieces: Pieces; kc: Pieces | null; file: string | null }

// core/vault.ts exports: PIECES, PREV = 'prevClaudeAiOauth', SAVED, TOKEN = 'setupToken', ALL,
// MIRROR_PIECES, hashPieces(pieces): Promise<string>, and class Vault implementing:
export interface Vault {
  kcState: 'ok' | 'unreachable'
  readonly wrote: Set<string>
  dir(): string
  mirrorOn(): Promise<boolean>
  enableMirror(): Promise<void>
  disableMirror(): Promise<void>
  fileCopy(label: string): Promise<MirrorCopy | null>
  readLabel(label: string, entry: AccountEntry): Promise<Pieces> // fail vault_locked when unreachable
  readPiece(label: string, piece: string): Promise<string | null>
  hasAny(label: string): Promise<boolean>
  snapshot(label: string, names: readonly string[], hash?: string | null): Promise<VaultSnapshot>
  restore(label: string, snap: VaultSnapshot): Promise<void>
  writeLabel(label: string, changes: Pieces, snap?: VaultSnapshot | null): Promise<void>
  deleteLabel(label: string, existed: boolean): Promise<void>
  where(): string
  kcReachable(): Promise<boolean>
  backfill(st: State): Promise<void>
}

export type JournalStore = { touched: boolean; origNone?: boolean; origFp?: string | null }
export type JournalRecord = {
  at: string
  from: string | null
  to: string
  toFp: string | null
  fromOa: JsonObject | null
  toOa: JsonObject
  stores: { keychain: JournalStore; file: JournalStore }
}

// core/journal.ts exports:
//   UNDO_ACCOUNT = '_undo:item'
//   begin(ctx, kc, rec, kRaw: string | null, fRaw: string | null): Promise<void>
//   clear(ctx, kc, kTouched?): Promise<void>
//   pending(ctx): Promise<JournalRecord | null>
//   recover(ctx, kc): Promise<boolean>              // call with Claude locks held
export type JournalModule = {
  begin: (ctx: Ctx, kc: Keychain, rec: JournalRecord, kRaw: string | null, fRaw: string | null) => Promise<void>
  clear: (ctx: Ctx, kc: Keychain, kTouched?: boolean) => Promise<void>
  pending: (ctx: Ctx) => Promise<JournalRecord | null>
  recover: (ctx: Ctx, kc: Keychain) => Promise<boolean>
}

// =====================================================================================
// Probe (core/probe.ts)
// =====================================================================================

// core/probe.ts exports:
//   parseHeaders(status: number | null, headers: Record<string,string>, nowMs): Probe
//   errorProbe(nowMs, code, message): Probe
//   probeToken(ctx, token): Promise<Probe>
//   probeTokenOrg(ctx, token): Promise<[Probe, string | null]>   // via host.fetch to `${apiBase}/v1/messages`
export type ProbeModule = {
  parseHeaders: (status: number | null, headers: Record<string, string>, nowMs: number) => Probe
  errorProbe: (nowMs: number, code: string, message: string) => Probe
  probeTokenOrg: (ctx: Ctx, token: string) => Promise<[Probe, string | null]>
}

// =====================================================================================
// Ops (core/ops.ts) — results are plain non-secret data
// =====================================================================================

export type StoresInfo = { keychain: string; file: string }

export type ListedAccount = {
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
  probe: Probe | null
}

// The list result. lib.toSnapshot(result, now) reads it.
export type ListResult = {
  storeKind: StoreKind
  active: string | null
  activeUnsaved: { email: string | null } | null
  signedIn: boolean
  accounts: ListedAccount[]
  lastSwitch: SwitchRecord | null
  lastProbeAt: string | null
  blocked: Record<string, string>
  lease: { holder: string; expiresAt: string } | null
  stores: StoresInfo
  pendingKeychainSync: { label: string; at: string } | null
  mirror: boolean
}

export type StatusResult = {
  active: string | null
  signedIn: boolean
  email: string | null
  accountUuid: string | null
  isSaved: boolean
  stores: StoresInfo
}

export type SwitchOptions = {
  expectFrom?: string | null
  auto?: boolean
  minGapSec?: number // default 600; used only with auto
  reason?: string | null // at most 200 characters
  blockUntil?: string | null // ISO "YYYY-MM-DDTHH:MM:SSZ"
}

export type SwitchResult = {
  from: string | null
  to: string
  unchanged: boolean
  at: string
  reason: string
  clearedConfigKeys: string[]
  stores?: Record<string, string>
  warning?: string
}

export type SaveResult = {
  label: string
  name: string
  email: string | null
  hasToken: boolean
  tokenExpiresAt: string | null
  alreadySaved: boolean
  stores: Record<string, string> | null
}

export type SaveActiveResult = { saved: boolean; label: string | null; synced: string[]; stores: Record<string, string> }
export type TokenResult = { label: string; tokenExpiresAt: string; probe: Probe }
export type MirrorResult = { mirror: boolean; supported?: boolean; dir: string; denyRule: string; note?: string }
export type DoctorResult = {
  version: string
  platform: string
  storeKind: StoreKind
  claudeFound: boolean
  stores: StoresInfo
  mirror: boolean
  journalPending: boolean
  leaseHolder: string | null
  stateDir: string
  accounts: number
}

// core/ops.ts exports these (kc optional: makeKeychain(ctx) when left out), plus checkLabel,
// makeLabel, saveLogins, VERSION = '2.0.8'. Every function throws HelperError on refusal.
export type OpsModule = {
  listAccounts: (ctx: Ctx, kc?: Keychain) => Promise<ListResult>
  status: (ctx: Ctx, kc?: Keychain) => Promise<StatusResult>
  probeOne: (ctx: Ctx, label: string, kc?: Keychain) => Promise<{ label: string; probe: Probe }>
  probeAll: (ctx: Ctx, kc?: Keychain) => Promise<{ probes: Record<string, Probe>; lastProbeAt: string }>
  switchTo: (ctx: Ctx, label: string, opts: SwitchOptions, kc?: Keychain) => Promise<SwitchResult>
  saveActive: (ctx: Ctx, kc?: Keychain) => Promise<SaveActiveResult>
  // Add without the limit-key step (the only add the mod uses).
  add: (ctx: Ctx, label: string, replace: boolean, kc?: Keychain) => Promise<SaveResult>
  save: (ctx: Ctx, kc?: Keychain) => Promise<SaveResult>
  remove: (ctx: Ctx, label: string, kc?: Keychain) => Promise<{ removed: string }>
  rename: (ctx: Ctx, label: string, name: string) => Promise<{ label: string; name: string }>
  setAuto: (ctx: Ctx, label: string, on: boolean) => Promise<{ label: string; autoSwitch: boolean }>
  setOrder: (ctx: Ctx, labels: string[]) => Promise<{ order: string[] }>
  lease: (ctx: Ctx, holder: string, ttlSec: number, release: boolean) => Promise<LeaseResult>
  mirror: (ctx: Ctx, action: 'on' | 'off' | 'status', kc?: Keychain) => Promise<MirrorResult>
  doctor: (ctx: Ctx, kc?: Keychain) => Promise<DoctorResult>
  // check (probe with org proof) then commit; strict = the in-pane flow
  storeToken: (
    ctx: Ctx,
    label: string,
    orgUuid: string | null,
    token: string,
    email: string | null,
    strict: boolean,
    expect: { accountUuid: string | null; organizationUuid: string | null; email: string | null } | null,
    kc?: Keychain,
  ) => Promise<TokenResult>
}

// =====================================================================================
// Limit key (core/setupToken.ts)
// =====================================================================================

export type TokenEvent = { event: 'started' } | { event: 'url'; url: string } | { event: 'verifying' }

// core/setupToken.ts exports:
//   findClaude(ctx): Promise<string | null>          // ~/.local/bin/claude, ~/.claude/local/claude,
//                                                    // /opt/homebrew/bin/claude, /usr/local/bin/claude; test mode: cfg.claudeBin only
//   setupTokenArgv(ctx, claude): string[]            // the `script` wrapper, see spec
//   clean(raw), findUrls(raw), findToken(text, final), validToken(t)
//   runToken(ctx, label, opts): Promise<TokenResult> // capture, check (strict), store; events via onEvent
export type SetupTokenOptions = {
  timeoutMs: number // 60000..900000
  onEvent: (ev: TokenEvent) => void | Promise<void>
  // Resolves when the person cancels; runToken then stops the child and fails 'cancelled'.
  cancelled?: Promise<void>
}
export type SetupTokenModule = {
  findClaude: (ctx: Ctx) => Promise<string | null>
  runToken: (ctx: Ctx, label: string, opts: SetupTokenOptions, kc?: Keychain) => Promise<TokenResult>
}

// =====================================================================================
// hooks/helper.ts — what the UI (pane.tsx, band.tsx, settings.tsx, register.tsx) may import.
// helper.ts ends with `export const helperApi: HelperExports = { ... }` so this stays true.
// =====================================================================================

export type Engine = EngineInterface
export type Tick = 'timer' | 'live' | 'manual'

// Room left summed over accounts, for "Room across all accounts" (lib.ts computes it).
export type RoomTotals = {
  five: { left: number; of: number } // left = sum of (100 - pct)/100 over accounts with a reading
  week: { left: number; of: number }
}

export type ReadAll = {
  snap: AccountsSnapshot | null
  liveNow: AccountsLive | null
  s: AccountsSettings
  busyLabel: string | null
  err: string | null
  rt: AccountsRuntime | null
  flow: AccountsTokenFlow | null
  v: AccountsView
  add: AccountsAddFlow | null
  notice: AccountsNotice | null
}

export interface HelperExports {
  // pane
  openPane: ($: Engine, tab?: 'accounts' | 'settings') => Promise<void>
  readAll: ($: Engine) => Promise<ReadAll>
  setView: ($: Engine, patch: Partial<AccountsView>) => Promise<void>
  flash: ($: Engine, key: string, text: string, tone?: 'ok' | 'error') => Promise<void>
  clearFlash: ($: Engine, key: string) => Promise<void>
  clearError: ($: Engine) => Promise<void>
  nameOf: (snap: AccountsSnapshot | null, label: string) => string
  // data
  refreshList: ($: Engine) => Promise<AccountsSnapshot | null>
  tick: ($: Engine, kind: Tick) => Promise<void>
  // switching
  doSwitch: ($: Engine, label: string, opts: { auto?: boolean; reason?: string; expectFrom?: string; blockUntil?: number }) => Promise<void>
  undoSwitch: ($: Engine) => Promise<void>
  dismissSwitchNotice: ($: Engine) => Promise<void>
  // accounts
  renameAccount: ($: Engine, label: string, raw: string) => Promise<void>
  setAutoSwitch: ($: Engine, label: string, on: boolean) => Promise<void>
  moveAccount: ($: Engine, label: string, delta: -1 | 1) => Promise<void>
  removeAccount: ($: Engine, label: string) => Promise<void>
  saveCurrent: ($: Engine) => Promise<void>
  // the one-click add flow (state in the addFlow atom)
  addAccount: ($: Engine) => Promise<void>
  cancelAddAccount: ($: Engine) => Promise<void>
  // limit key
  startToken: ($: Engine, label: string) => Promise<void>
  cancelToken: ($: Engine) => Promise<void>
  sendTokenCode: ($: Engine, code: string) => Promise<void>
  // settings
  loadSettings: ($: Engine) => Promise<AccountsSettings>
  changeSettings: ($: Engine, patch: Partial<AccountsSettings>, flashKey: string, okText?: string) => Promise<void>
  loadDiagnostics: ($: Engine) => Promise<void>
  loadMirror: ($: Engine) => Promise<void>
  setMirror: ($: Engine, on: boolean) => Promise<void>
  recheck: ($: Engine) => Promise<void> // finds the runtime again, reloads diagnostics and list
  // session wiring (register.tsx)
  resetModuleState: () => void
  resetForSession: ($: Engine, s: AccountsSettings, snap: AccountsSnapshot | null) => Promise<void>
  markSeen: (at: string) => void
  initRuntime: ($: Engine) => Promise<AccountsRuntime>
  startTimers: ($: Engine, firstTickMs: number) => void
  maybeLiveTrigger: ($: Engine, isOver: boolean, now: number) => Promise<void>
  setLive: ($: Engine, l: AccountsLive) => Promise<void>
  releaseLease: ($: Engine, sessionId: string) => Promise<void> // was runHelper(['lease', ..., '--release'])
}

// Constants helper.ts keeps exporting: PANE_ID = 'claude-accounts', PANE_TITLE = 'Claude Accounts',
// DEFAULT_VIEW (AccountsView with menu: null), and the atoms snapshot, live, settings, busy, error,
// runtime, tokenFlow, view, addFlow, notice.
export type HelperConstants = { PANE_ID: string; PANE_TITLE: string; DEFAULT_VIEW: AccountsView }

// The doctor line the Settings tab shows comes from DoctorResult mapped to AccountsDoctor.
export type DoctorMap = (d: DoctorResult) => AccountsDoctor
