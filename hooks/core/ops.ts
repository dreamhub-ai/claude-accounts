// The account operations: list, switch, save, add, remove, probe, limit-key storage, settings.
// The account operations, over a Host. Results are plain non-secret data.
// Secrets (logins, keys) live in local variables only: never in a result, error message or log.
import type {
  AccountEntry,
  Ctx,
  DoctorResult,
  Json,
  JsonObject,
  Keychain,
  ListResult,
  ListedAccount,
  MirrorResult,
  Probe,
  SaveActiveResult,
  SaveResult,
  State,
  StoreName,
  StoreRead,
  StoresInfo,
  StatusResult,
  SwitchOptions,
  SwitchResult,
  TokenResult,
} from './types'
import { dumpConfig, LOGIN_KEYS, loginFp, loginHash, MAX_SECRET_FILE, mergeLogin, parseItem, readConfig, splitLogin, stableJson, swapAccount, writeAtomic } from './claudefiles'
import { faultAt } from './config'
import { fail, HelperError, SimulatedCrash } from './errors'
import { makeKeychain, vaultDir } from './filestore'
import * as journal from './journal'
import { fitsKeychain } from './keychain'
import { withClaudeLocks, withOwnLock } from './locks'
import { demoProbe, errorProbe, markRepeatedMatches, probeToken, probeTokenOrg } from './probe'
import { findClaude } from './setupToken'
import * as stateMod from './state'
import * as stores from './stores'
import { PREV, SAVED, TOKEN, Vault } from './vault'

export const VERSION = '2.0.8'

const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const TOKEN_DAYS = 365
const RECORD_TRIES = 3
const SWITCH_DEADLINE_MS = 60000
const NOT_SIGNED_IN = 'Claude Code is not signed in. Sign in first, then try again.'
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
const NAME_MAX = 40
const LABEL_BASE_MAX = 24

export function checkLabel(label: unknown): void {
  if (typeof label !== 'string' || !LABEL_RE.test(label)) fail('bad_label', 'A label is 1-32 characters: lowercase letters, digits, - and _.')
}

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)
const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const dump = (v: Json): string => JSON.stringify(v)
const loads = (raw: string | null | undefined): Json | null => {
  if (raw === null || raw === undefined) return null
  try {
    return JSON.parse(raw) as Json
  } catch {
    return null
  }
}
const sameJson = (a: Json | undefined | null, b: Json | undefined | null): boolean => stableJson((a ?? null) as Json) === stableJson((b ?? null) as Json)

// None also when the file is briefly unreadable
async function oauthAccount(ctx: Ctx): Promise<JsonObject | null> {
  try {
    const r = await readConfig(ctx, ctx.cfg.claudeJson)
    if (r === null) return null
    const oa = r.obj.oauthAccount

    return isObj(oa) ? oa : null
  } catch {
    return null
  }
}

type Ids = { accountUuid?: unknown; organizationUuid?: unknown }

function match(entry: Ids, oa: JsonObject): boolean {
  const a = s(entry.accountUuid)
  const b = s(oa.accountUuid)
  if (!a || !b || a !== b) return false
  const oe = s(entry.organizationUuid)
  const oo = s(oa.organizationUuid)
  if (oe && oo && oe !== oo) return false

  return true
}

function activeLabelOf(st: State, oa: JsonObject | null): string | null {
  if (!oa) return null
  for (const label of Object.keys(st.accounts).sort()) {
    const e = st.accounts[label]
    if (e && match(e, oa)) return label
  }

  return null
}

async function entryFrom(ctx: Ctx, oa: JsonObject, login: JsonObject, prev: AccountEntry | undefined): Promise<AccountEntry> {
  const p: Partial<AccountEntry> = prev ?? {}
  // Token data belongs to one account: carry it over only for the same account.
  const same = prev !== undefined && match(prev, oa)
  const ao = login.claudeAiOauth
  const sub = isObj(ao) ? s(ao.subscriptionType) : null
  const out: Record<string, unknown> = {
    accountUuid: s(oa.accountUuid),
    organizationUuid: s(oa.organizationUuid),
    email: s(oa.emailAddress),
    organizationName: s(oa.organizationName),
    subscription: sub,
    loginKeys: Object.keys(login),
    savedAt: stateMod.iso(await ctx.host.now()),
    hasToken: same ? Boolean(p.hasToken) : false,
    tokenCreatedAt: same ? (p.tokenCreatedAt ?? null) : null,
    tokenExpiresAt: same ? (p.tokenExpiresAt ?? null) : null,
    fp: await loginFp(login),
    hash: await loginHash(login),
    loginExpiresAt: stores.expires(login),
  }
  // What the user chose for a label (order, auto-switch, name) stays with the label.
  if (p.order !== undefined) out.order = p.order
  if (p.autoSwitch !== undefined) out.autoSwitch = p.autoSwitch
  if (same && p.name !== undefined) out.name = p.name

  return out as unknown as AccountEntry
}

type Snap = Awaited<ReturnType<Vault['snapshot']>>

// Save a login under a label. Only pieces that changed are written. The previous claudeAiOauth is
// kept as a backup piece until the next switch.
async function writeSaved(vault: Vault, label: string, login: JsonObject, oa: JsonObject, snap: Snap, extra?: Record<string, string | null>): Promise<void> {
  const pieces = snap.pieces
  const same = (piece: string, value: Json | undefined): boolean => {
    const raw = pieces[piece]
    if (raw === null || raw === undefined) return false
    try {
      return sameJson(JSON.parse(raw) as Json, value ?? null)
    } catch {
      return false
    }
  }
  const changes: Record<string, string | null> = {}
  const oldAo = pieces.claudeAiOauth
  if (oldAo !== null && oldAo !== undefined && 'claudeAiOauth' in login && !same('claudeAiOauth', login.claudeAiOauth)) changes[PREV] = oldAo
  for (const [k, v] of Object.entries(login)) {
    if (!same(k, v)) changes[k] = dump(v)
  }
  for (const k of LOGIN_KEYS) {
    if (!(k in login) && pieces[k] !== null && pieces[k] !== undefined) changes[k] = null
  }
  if (!same('oauthAccount', oa)) changes.oauthAccount = dump(oa)
  Object.assign(changes, extra ?? {})
  if (Object.keys(changes).length > 0) await vault.writeLabel(label, changes, snap)
}

const STORE_WORD: Record<string, string> = { keychain: 'keychain', file: 'credentials file' }

type Cand = [string, StoreName, JsonObject]

// Group the live logins found in the stores by the saved label that owns them.
// A login without ids is only a guess (Claude stamps ids on a login at its next refresh). It is
// accepted for the active label when no store holds a login that is known by its ids or
// fingerprint. Otherwise it is dropped when it is not newer than what is saved, and reported as
// ambiguous when it is newer, because it could be the active account's newest login or another
// account's login and nothing may overwrite it blindly.
async function collect(reads: readonly StoreRead[], st: State, activeLabel: string | null): Promise<{ cands: Record<string, Cand[]>; unsaved: StoreName[]; ambiguous: StoreName[] }> {
  const cands: Record<string, Cand[]> = {}
  const unsaved: StoreName[] = []
  const guesses: [StoreName, JsonObject, string | null][] = []
  for (const r of reads) {
    if (r.state !== 'present') continue
    const login = stores.loginOf(r.item)
    if (login === null) continue
    const [kind, lab] = await stores.owner(login, st, activeLabel)
    if (kind === 'legacy') guesses.push([r.name, login, lab])
    else if (kind === 'unsaved' || lab === null || !(lab in st.accounts)) unsaved.push(r.name)
    else (cands[lab] ??= []).push([kind, r.name, login])
  }
  const ambiguous: StoreName[] = []
  for (const [name, login, lab] of guesses) {
    if (lab === null || !(lab in st.accounts)) unsaved.push(name)
    else if (Object.keys(cands).length === 0 && unsaved.length === 0) (cands[lab] ??= []).push(['legacy', name, login])
    else {
      let ref = Number(st.accounts[lab]?.loginExpiresAt ?? 0)
      for (const c of cands[lab] ?? []) ref = Math.max(ref, stores.expires(c[2]))
      if (stores.expires(login) > ref) ambiguous.push(name)
    }
  }

  return { cands, unsaved, ambiguous }
}

function unfixed(fromLabel: string | null, part: string): never {
  const tail = fromLabel ? ` Your previous login is saved as '${fromLabel}'; switch back to it to restore it.` : ''
  fail('rollback_failed', `The switch failed and could not be fully undone (${part}).${tail}`)
}

// Save the newest live login found in the stores under each label that owns it, and never over a
// newer saved copy. Nothing is written when this raises unsaved_active/login_mismatch.
// Returns the labels saved and the names of stores that hold an unsaved login.
export async function saveLogins(
  ctx: Ctx,
  vault: Vault,
  st: State,
  reads: readonly StoreRead[],
  activeLabel: string | null,
  oa: JsonObject | null,
  opts: { refuseUnsaved?: boolean; requireLabel?: string | null; fault?: boolean } = {},
): Promise<{ saved: string[]; unsaved: StoreName[] }> {
  const refuseUnsaved = opts.refuseUnsaved ?? true
  const { cands, unsaved, ambiguous } = await collect(reads, st, activeLabel)
  if (unsaved.length > 0 && refuseUnsaved) {
    const names = unsaved.map(n => STORE_WORD[n]).join(' and the ')
    fail('unsaved_active', `The ${names} holds a login that is not saved (email unknown). Save it first.`)
  }
  if (ambiguous.length > 0 && refuseUnsaved) {
    const names = ambiguous.map(n => STORE_WORD[n]).join(' and the ')
    fail('unsaved_active', `The ${names} holds a newer login without account details, so it cannot be told apart from another account's login. Nothing was overwritten.`)
  }
  const req = opts.requireLabel ?? null
  const labs = Object.keys(cands).sort()
  if (req && labs.length > 0 && !(req in cands)) {
    const other = labs[0]
    fail('login_mismatch', `The login in the stores belongs to '${other}', not '${req}'. Nothing was saved over '${req}'.`)
  }
  const plan: [string, JsonObject][] = []
  for (const lab of labs) {
    const lst = cands[lab] ?? []
    const pick = stores.bestLogin(lst.map(c => [c[1], c[2]] as [StoreName, JsonObject]))
    const e = st.accounts[lab]
    if (pick === null || e === undefined) continue
    const login = pick[1]
    if ((await loginHash(login)) === e.hash) continue
    if (stores.expires(login) < Number(e.loginExpiresAt ?? 0)) continue // never replace a saved copy with an older one
    plan.push([lab, login])
  }
  const undo: [string, Snap, AccountEntry][] = []
  const saved: string[] = []
  try {
    if (opts.fault) faultAt(ctx.cfg, 'save_outgoing')
    for (const [lab, login] of plan) {
      const cur = st.accounts[lab]
      if (cur === undefined) continue
      const snap = await vault.snapshot(lab, SAVED, cur.hash)
      const stored = loads(snap.pieces.oauthAccount)
      const poa = lab === activeLabel && oa ? oa : stored
      if (!isObj(poa)) continue
      undo.push([lab, snap, structuredClone(cur)])
      await writeSaved(vault, lab, login, poa, snap)
      await stateMod.txn(ctx, async s2 => {
        s2.accounts[lab] = await entryFrom(ctx, poa, login, s2.accounts[lab])
      })
      saved.push(lab)
    }
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
    let lastLab = ''
    try {
      for (const [lab, snap, ent] of [...undo].reverse()) {
        lastLab = lab
        await vault.restore(lab, snap)
        await stateMod.txn(ctx, s2 => {
          s2.accounts[lab] = ent
        })
      }
    } catch (e2) {
      if (e2 instanceof SimulatedCrash) throw e2
      unfixed(activeLabel, 'saved copy of ' + lastLab)
    }
    throw e
  }

  return { saved, unsaved }
}

// ---------------------------------------------------------------- list/status

async function storesInfo(ctx: Ctx, kc: Keychain): Promise<StoresInfo> {
  let k: string
  try {
    k = await kc.claudeItemState()
  } catch {
    k = 'unknown'
  }
  let f: string
  try {
    const ls = await ctx.host.lstat(stores.credPath(ctx.cfg))
    f = ls === null ? 'absent' : ls.kind === 'file' && ls.nlink === 1 ? 'present' : 'unreadable'
  } catch {
    f = 'unreadable'
  }

  return { keychain: k, file: f }
}

export async function listAccounts(ctx: Ctx, kc?: Keychain): Promise<ListResult> {
  const k = kc ?? makeKeychain(ctx)
  const st = await stateMod.load(ctx)
  const oa = await oauthAccount(ctx)
  const active = activeLabelOf(st, oa)
  const accounts: ListedAccount[] = []
  const labels = Object.keys(st.accounts).sort((a, b) => (st.accounts[a]?.order ?? 0) - (st.accounts[b]?.order ?? 0))
  for (const label of labels) {
    const e = st.accounts[label]
    if (e === undefined) continue
    accounts.push({
      label,
      name: e.name,
      autoSwitch: e.autoSwitch,
      order: e.order,
      email: s(e.email),
      accountUuid: s(e.accountUuid),
      organizationUuid: s(e.organizationUuid),
      organizationName: s(e.organizationName),
      subscription: s(e.subscription),
      isActive: label === active,
      hasLogin: (e.loginKeys ?? []).includes('claudeAiOauth'),
      hasToken: Boolean(e.hasToken),
      tokenExpiresAt: s(e.tokenExpiresAt),
      savedAt: s(e.savedAt),
      probe: st.probes[label] ?? null,
    })
  }
  const unsaved = oa !== null && active === null ? { email: s(oa.emailAddress) } : null

  return {
    storeKind: ctx.cfg.storeKind,
    active,
    activeUnsaved: unsaved,
    signedIn: oa !== null,
    accounts,
    lastSwitch: st.lastSwitch,
    lastProbeAt: st.lastProbeAt,
    blocked: st.blocked,
    lease: await stateMod.readLease(ctx),
    stores: await storesInfo(ctx, k),
    pendingKeychainSync: st.pendingKeychainSync ?? null,
    mirror: await new Vault(ctx, k).mirrorOn(),
  }
}

export async function status(ctx: Ctx, kc?: Keychain): Promise<StatusResult> {
  const k = kc ?? makeKeychain(ctx)
  const st = await stateMod.load(ctx)
  const oa = await oauthAccount(ctx)
  const active = activeLabelOf(st, oa)

  return {
    active,
    signedIn: oa !== null,
    email: oa ? s(oa.emailAddress) : null,
    accountUuid: oa ? s(oa.accountUuid) : null,
    isSaved: active !== null,
    stores: await storesInfo(ctx, k),
  }
}

// ---------------------------------------------------------------- tokens

// Ask the API about a token before anything is stored. Returns the probe.
// An unchecked token is never stored, so every doubt raises. With strict (the in-pane sign-in,
// where the browser may be signed in as the wrong account) the key must also prove which
// organization it belongs to and the saved account must say which one it expects: no proof, no key.
// The API tells only the organization, never the seat, so two seats of one team look the same.
export async function checkToken(ctx: Ctx, tok: string, orgUuid: string | null, email: string | null, strict = false): Promise<Probe> {
  const [pr, org] = await probeTokenOrg(ctx, tok)
  const err = pr.error?.code
  if (err === 'token_invalid') fail('probe_failed', 'Anthropic refused that key. Sign in again and try once more.')
  if (err === 'network') fail('network', 'Could not reach Anthropic to check the key, so nothing was stored. Check your connection and try again.')
  if (strict && !(org && orgUuid)) {
    fail('unconfirmed_account', `Claude Accounts could not confirm that this key belongs to ${email || 'the account you are saving'}, so nothing was stored.`)
  }
  if (org && orgUuid && org !== orgUuid) {
    fail('wrong_account', `That key belongs to a different account. In your browser, sign in to claude.ai as ${email || 'the account you are saving'} and try again.`)
  }

  return pr
}

// The key was made after a browser sign-in that took minutes: wait longer for a switch to finish than a click does.
const TOKEN_LOCK_WAIT_MS = 45000

type Expect = { accountUuid: string | null; organizationUuid: string | null; email: string | null }

// Store a checked key. With expect (the identity the key was checked against) the entry must still
// be that account: a label can be reused by another account while a browser sign-in waits.
export async function commitToken(ctx: Ctx, vault: Vault, label: string, tok: string, pr: Probe, expect: Expect | null = null): Promise<TokenResult> {
  const now = await ctx.host.now()
  const created = stateMod.iso(now)
  const expires = stateMod.iso(now + TOKEN_DAYS * 86400000)

  return withOwnLock(ctx, 'switch', true, async () => {
    const st = await stateMod.load(ctx)
    const cur = st.accounts[label]
    if (cur === undefined) fail('unknown_label', 'No saved account with that label.')
    if (expect !== null) {
      const same = s(cur.accountUuid) === expect.accountUuid && s(cur.organizationUuid) === expect.organizationUuid && s(cur.email) === expect.email
      if (!same) fail('unknown_label', 'That account changed while you were signing in, so nothing was stored.')
    }
    const snap = await vault.snapshot(label, [TOKEN])
    await vault.writeLabel(label, { [TOKEN]: dump({ token: tok, createdAt: created, expiresAt: expires }) }, snap)
    await stateMod.txn(ctx, s2 => {
      const e = s2.accounts[label]
      if (e !== undefined) {
        e.hasToken = true
        e.tokenCreatedAt = created
        e.tokenExpiresAt = expires
        s2.probes[label] = pr
        s2.lastProbeAt = pr.at
      }
    })

    return { label, tokenExpiresAt: expires, probe: pr }
  }, TOKEN_LOCK_WAIT_MS)
}

// The one path a limit key takes into the vault: check, then store.
export async function storeToken(
  ctx: Ctx,
  label: string,
  orgUuid: string | null,
  token: string,
  email: string | null,
  strict: boolean,
  expect: Expect | null,
  kc?: Keychain,
): Promise<TokenResult> {
  const vault = new Vault(ctx, kc ?? makeKeychain(ctx))
  const pr = await checkToken(ctx, token, orgUuid, email, strict)

  return commitToken(ctx, vault, label, token, pr, expect)
}

// ---------------------------------------------------------------- add

// Live logins in the stores that can be the signed-in account's login.
// A login without ids is a guess, accepted only when no store holds a login that carries another
// account's ids (a store whose old login is only known by its fingerprint does not count: that is
// the stale copy a switch from a locked session leaves behind). Returns [candidates, another label owns one].
async function addCandidates(reads: readonly StoreRead[], st: State, label: string, oa: JsonObject): Promise<[[StoreName, JsonObject][], string | null]> {
  const exact: [StoreName, JsonObject][] = []
  const mineFp: [StoreName, JsonObject][] = []
  const legacy: [StoreName, JsonObject][] = []
  let other: string | null = null
  let foreign = false
  for (const r of reads) {
    if (r.state !== 'present') continue
    const login = stores.loginOf(r.item)
    if (login === null) continue
    const ao = login.claudeAiOauth as JsonObject
    const au = s(ao.accountUuid)
    if (au) {
      const probe = { accountUuid: au, organizationUuid: s(ao.organizationUuid) ?? s(login.organizationUuid) }
      if (match(probe, oa)) exact.push([r.name, login])
      else foreign = true
      continue
    }
    const fp = await loginFp(login)
    const ownerLabel = Object.keys(st.accounts).sort().find(k => fp && st.accounts[k]?.fp === fp) ?? null
    if (ownerLabel && ownerLabel !== label) {
      other = ownerLabel
      continue
    }
    ;(ownerLabel ? mineFp : legacy).push([r.name, login])
  }
  if (exact.length > 0) return [exact, other]
  if (mineFp.length > 0) return [mineFp, other]

  return [foreign ? [] : legacy, other]
}

// Adds an account without the limit-key step: the mod runs the limit-key step separately (runToken).
export async function add(ctx: Ctx, label: string, replace: boolean, kc?: Keychain): Promise<SaveResult> {
  checkLabel(label)
  const k = kc ?? makeKeychain(ctx)
  const vault = new Vault(ctx, k)
  let outStores: Record<string, string> = {}
  let email: string | null = null
  await withOwnLock(ctx, 'switch', true, async () => {
    let oa = await oauthAccount(ctx)
    if (oa === null || !s(oa.accountUuid)) fail('not_signed_in', NOT_SIGNED_IN)
    const st = await stateMod.load(ctx)
    for (const [other, e] of Object.entries(st.accounts)) {
      if (other !== label && match(e, oa)) fail('duplicate_account', `This account is already saved as '${other}'.`)
    }
    const existing = label in st.accounts
    if (existing && !replace) fail('label_exists', 'That label is already used.')
    await withClaudeLocks(ctx, async locks => {
      k.beforeCall = () => locks.touchAll()
      try {
        await journal.recover(ctx, k)
        const rK = await stores.readKeychain(k)
        const rF = await stores.readFile(ctx)
        oa = await oauthAccount(ctx)
        if (oa === null) fail('not_signed_in', NOT_SIGNED_IN)
        const [cands, other] = await addCandidates([rK, rF], st, label, oa)
        if (cands.length === 0) {
          if (other) fail('login_mismatch', `The login in the stores belongs to '${other}', not '${label}'. Nothing was saved.`)
          if ([rK, rF].some(r => r.state === 'sealed')) fail('sealed_login', 'The login is stored in a sealed overflow item; it cannot be saved.')
          if ([rK, rF].some(r => r.state === 'unreadable')) {
            const bad = rK.state === 'unreadable' ? 'keychain' : 'file'
            fail('unsupported', `The Claude Code login in the ${STORE_WORD[bad]} has an unknown format.`, bad)
          }
          fail('not_signed_in', 'No Claude Code login was found in the keychain or the credentials file.')
        }
        const best = stores.bestLogin(cands)
        if (best === null) fail('not_signed_in', 'No Claude Code login was found in the keychain or the credentials file.')
        const login = best[1]
        const prevEntry = st.accounts[label]
        const sameAccount = existing && prevEntry !== undefined && match(prevEntry, oa)
        const snap = await vault.snapshot(label, [...SAVED, TOKEN], prevEntry?.hash ?? null)
        const oaNow = oa
        try {
          let extra: Record<string, string | null> | undefined
          if (existing && !sameAccount) {
            // A different account now owns this label: the old token and backup are not its.
            extra = { [TOKEN]: null, [PREV]: null }
          }
          await writeSaved(vault, label, login, oaNow, snap, extra)
          await stateMod.txn(ctx, async s2 => {
            s2.accounts[label] = await entryFrom(ctx, oaNow, login, s2.accounts[label])
            if (existing && !sameAccount) {
              delete s2.probes[label]
              delete s2.blocked[label]
            }
          })
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e
          try {
            await vault.restore(label, snap)
          } catch (e2) {
            if (e2 instanceof SimulatedCrash) throw e2
            fail('rollback_failed', 'Saving the login failed and the old copy could not be fully restored. Try saving the account again.')
          }
          throw e
        }
        try {
          await vault.backfill(await stateMod.load(ctx))
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e
        }
        outStores = { keychain: rK.state, file: rF.state, vault: vault.where() }
        email = s(oaNow.emailAddress)
      } finally {
        k.beforeCall = null
      }
    })
  })
  const st = await stateMod.load(ctx)
  const e = st.accounts[label]
  if (e === undefined) fail('internal', 'The account was not saved.')

  return {
    label,
    name: e.name,
    email,
    hasToken: Boolean(e.hasToken),
    tokenExpiresAt: s(e.tokenExpiresAt),
    alreadySaved: false,
    stores: outStores,
  }
}

// ---------------------------------------------------------------- probe

async function probeLabel(ctx: Ctx, vault: Vault, label: string): Promise<Probe> {
  if (ctx.host.demoDir !== undefined) return demoProbe(ctx, label)
  const now = await ctx.host.now()
  const raw = await vault.readPiece(label, TOKEN)
  const piece = loads(raw)
  if (!isObj(piece) || typeof piece.token !== 'string') {
    if (raw === null && vault.kcState !== 'ok') return errorProbe(now, 'token_locked', 'The setup-token is in the keychain, which this session cannot open.')

    return errorProbe(now, 'token_missing', 'No setup-token is saved for this account.')
  }
  const exp = stateMod.parseIso(piece.expiresAt)
  if (exp !== null && exp <= now) return errorProbe(now, 'token_expired', 'The setup-token has expired.')

  return probeToken(ctx, piece.token)
}

export async function probeOne(ctx: Ctx, label: string, kc?: Keychain): Promise<{ label: string; probe: Probe }> {
  checkLabel(label)
  const st = await stateMod.load(ctx)
  if (!(label in st.accounts)) fail('unknown_label', 'No saved account with that label.')
  const pr = await probeLabel(ctx, new Vault(ctx, kc ?? makeKeychain(ctx)), label)
  await stateMod.txn(ctx, s2 => {
    if (label in s2.accounts) s2.probes[label] = pr
    s2.lastProbeAt = pr.at
  })

  return { label, probe: pr }
}

export async function probeAll(ctx: Ctx, kc?: Keychain): Promise<{ probes: Record<string, Probe>; lastProbeAt: string }> {
  const st = await stateMod.load(ctx)
  const vault = new Vault(ctx, kc ?? makeKeychain(ctx))
  const probes: Record<string, Probe> = {}
  for (const label of Object.keys(st.accounts).sort()) probes[label] = await probeLabel(ctx, vault, label)
  const now = stateMod.iso(await ctx.host.now())
  await stateMod.txn(ctx, s2 => {
    const fresh: Record<string, Probe> = {}
    for (const [label, pr] of Object.entries(probes)) {
      // Another session may have refreshed this account or replaced its key during the batch.
      const saved = s2.probes[label]
      const account = s2.accounts[label]
      if (!account || account.tokenCreatedAt !== st.accounts[label]?.tokenCreatedAt) continue
      if (!saved || saved.at <= pr.at) fresh[label] = pr
    }
    markRepeatedMatches(s2.probes, fresh)
    Object.assign(s2.probes, fresh)
    if (!s2.lastProbeAt || s2.lastProbeAt < now) s2.lastProbeAt = now
  })

  return { probes, lastProbeAt: now }
}

// ---------------------------------------------------------------- switch

export async function switchTo(ctx: Ctx, label: string, opts: SwitchOptions, kc?: Keychain): Promise<SwitchResult> {
  const { host } = ctx
  checkLabel(label)
  if (opts.reason !== undefined && opts.reason !== null && opts.reason.length > 200) fail('usage', 'The reason is at most 200 characters.')
  if (opts.blockUntil !== undefined && opts.blockUntil !== null && !ISO_RE.test(opts.blockUntil)) {
    fail('usage', 'The block time must look like 2026-01-31T12:00:00Z.')
  }
  const k = kc ?? makeKeychain(ctx)
  const auto = opts.auto === true
  const minGap = opts.minGapSec ?? 600
  let st = await stateMod.load(ctx)
  let entry = st.accounts[label]
  if (entry === undefined) fail('unknown_label', 'No saved account with that label.')
  if (auto && entry.autoSwitch === false) fail('not_auto_target', 'That account is left out of automatic switching.')
  if (!(entry.loginKeys ?? []).includes('claudeAiOauth')) fail('target_incomplete', 'The saved login for that account is incomplete.')
  const deadline = (await host.now()) + SWITCH_DEADLINE_MS

  return withOwnLock(ctx, 'switch', false, async () => {
    st = await stateMod.load(ctx)
    entry = st.accounts[label]
    if (entry === undefined) fail('unknown_label', 'No saved account with that label.')
    const ls = st.lastSwitch
    if (auto && ls) {
      const ts = stateMod.parseIso(ls.at)
      if (ts !== null && ((await host.now()) - ts) / 1000 < minGap) fail('cooldown', `A switch happened less than ${minGap} seconds ago.`)
    }
    const vault = new Vault(ctx, k)
    // Read our own saved pieces before taking Claude's locks: fewer keychain calls inside them.
    const pieces = await vault.readLabel(label, entry)
    const targetLogin: JsonObject = {}
    for (const key of LOGIN_KEYS) {
      if ((entry.loginKeys ?? []).includes(key)) {
        const v = loads(pieces[key])
        if (v === null) fail('target_incomplete', 'The saved login for that account is incomplete.')
        targetLogin[key] = v
      }
    }
    if (!('claudeAiOauth' in targetLogin)) fail('target_incomplete', 'The saved login for that account is incomplete.')
    const targetOa = loads(pieces.oauthAccount)
    if (!isObj(targetOa)) fail('target_incomplete', 'The saved login for that account is incomplete.')

    return withClaudeLocks(ctx, async locks => {
      k.beforeCall = () => locks.touchAll()
      try {
        return await switchLocked(ctx, k, vault, locks, label, opts, [targetLogin, targetOa], deadline)
      } finally {
        k.beforeCall = null
      }
    })
  })
}

async function verifyK(kc: Keychain, newItem: JsonObject): Promise<void> {
  const back = await kc.claudeItemRaw()
  if (back === null) fail('keychain_error', 'The login item did not read back as written.')
  let item: JsonObject
  try {
    item = parseItem(back)
  } catch {
    fail('keychain_error', 'The login item did not read back as written.')
  }
  if (!sameJson(item, newItem)) fail('keychain_error', 'The login item did not read back as written.')
}

async function verifyF(ctx: Ctx, newItem: JsonObject): Promise<void> {
  const r = await stores.readFile(ctx)
  if (r.state !== 'present' || !sameJson(r.item, newItem) || r.info?.mode !== 0o600) fail('keychain_error', 'The credentials file did not read back as written.')
}

type Locks = Parameters<Parameters<typeof withClaudeLocks>[1]>[0]

async function switchLocked(ctx: Ctx, kc: Keychain, vault: Vault, locks: Locks, label: string, opts: SwitchOptions, target: [JsonObject, JsonObject], deadline: number): Promise<SwitchResult> {
  const { host, cfg } = ctx
  const [targetLogin, targetOa] = target
  const auto = opts.auto === true
  const reason = opts.reason ?? null
  const blockUntil = opts.blockUntil ?? null
  const expectFrom = opts.expectFrom ?? null
  await journal.recover(ctx, kc)
  // b. read current state
  let origRaw: string | null = null
  let cfgObj: JsonObject = {}
  try {
    const r = await readConfig(ctx, cfg.claudeJson)
    if (r !== null) {
      origRaw = r.raw
      cfgObj = r.obj
    }
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
    fail('unsupported', 'The Claude config file could not be read.')
  }
  const oa = isObj(cfgObj.oauthAccount) ? cfgObj.oauthAccount : null
  const rK = await stores.readKeychain(kc)
  const rF = await stores.readFile(ctx)
  const st = await stateMod.load(ctx)
  const live = [rK, rF].filter(r => r.state === 'present' && stores.loginOf(r.item) !== null)
  // c. who is active
  let fromLabel: string | null = null
  if (oa) {
    fromLabel = activeLabelOf(st, oa)
    if (fromLabel === null) fail('unsaved_active', 'The current login is not saved. Save it first.')
  } else if (live.length > 0) {
    fail('unsaved_active', `The ${STORE_WORD[live[0]?.name ?? 'keychain']} holds a login that is not saved. Save it first.`)
  }
  if (expectFrom !== null && expectFrom !== fromLabel) fail('active_changed', `The active account is not '${expectFrom}' any more.`)
  if (fromLabel === label) {
    return { from: fromLabel, to: label, unchanged: true, at: stateMod.iso(await host.now()), reason: reason || 'already active', clearedConfigKeys: [] }
  }
  // d. refuse before any write
  if (rK.state === 'sealed') fail('sealed_login', 'The login is stored in a sealed overflow item; it cannot be switched safely.')
  for (const r of [rK, rF]) {
    if (r.state === 'unreadable') fail('unsupported', `The Claude Code login in the ${STORE_WORD[r.name]} has an unknown format.`, r.name)
  }
  // With the file store a missing credentials file is no dead end: Claude reads the file where it cannot
  // open the keychain, so the switch creates it. Only the keychain store has nowhere to write.
  const fileStore = cfg.storeKind === 'file'
  if (rK.state === 'unreachable' && rF.state === 'absent' && !fileStore) {
    fail('keychain_locked', 'Claude keeps its login in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.')
  }
  if (fromLabel && live.length === 0 && !(fileStore && rK.state === 'unreachable')) fail('not_signed_in', 'No Claude Code login was found in the keychain or the credentials file.')
  // e. which stores get the target login
  const writeK = rK.state === 'present' || (rK.state === 'absent' && rF.state === 'absent')
  const writeF = rF.state === 'present' || ((rK.state === 'unsupported' || (fileStore && rK.state === 'unreachable')) && rF.state === 'absent')
  let newK: JsonObject | null = null
  let newF: JsonObject | null = null
  let kText = ''
  if (writeK) {
    newK = mergeLogin(rK.state === 'present' && rK.item ? rK.item : {}, targetLogin)
    kText = stores.dumpItem(newK)
    const undoFits = rK.state !== 'present' || fitsKeychain(journal.UNDO_ACCOUNT, cfg.storeService, rK.raw ?? '', cfg.keychain)
    if (!fitsKeychain(cfg.claudeAccount, cfg.claudeService, kText, cfg.keychain) || !undoFits) fail('too_long', 'The combined login is too long to write safely to the keychain.')
  }
  if (writeF) {
    newF = mergeLogin(rF.state === 'present' && rF.item ? rF.item : {}, targetLogin)
    if (new TextEncoder().encode(stores.dumpItem(newF)).length > MAX_SECRET_FILE) fail('too_long', 'The combined login is too long to write safely to the credentials file.')
  }
  // f. save what is about to be overwritten
  if (fromLabel) {
    try {
      await saveLogins(ctx, vault, st, [rK, rF], fromLabel, oa, { refuseUnsaved: true, requireLabel: fromLabel, fault: true })
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      if (e instanceof HelperError && ['rollback_failed', 'unsaved_active', 'login_mismatch'].includes(e.code)) throw e
      throw new HelperError('rolled_back', 'The switch failed and was undone (saving the outgoing login).', 'save_outgoing')
    }
  }
  // g. journal: a switch that is cut short is undone by the next run
  const kFp = rK.state === 'present' && rK.item ? await loginFp(rK.item) : null
  const fFp = rF.state === 'present' && rF.item ? await loginFp(rF.item) : null
  const rec = {
    at: stateMod.iso(await host.now()),
    from: fromLabel,
    to: label,
    toFp: await loginFp(targetLogin),
    fromOa: oa,
    toOa: targetOa,
    stores: {
      keychain: { touched: writeK, origNone: rK.state !== 'present', origFp: kFp },
      file: { touched: writeF, origNone: rF.state !== 'present', origFp: fFp },
    },
  }
  await journal.begin(ctx, kc, rec, writeK && rK.state === 'present' ? rK.raw : null, writeF ? rF.raw : null)
  // h. writes: keychain, then file (its new mtime makes sessions drop their keychain cache), then config
  let step = 'item_write'
  let cleared: string[] = []
  const late = async (): Promise<void> => {
    if ((await host.now()) > deadline) fail('internal', 'The switch took too long.')
  }
  try {
    if (writeK && newK) {
      await late()
      faultAt(cfg, 'item_write')
      await kc.writeClaudeItemText(kText)
      step = 'item_verify'
      faultAt(cfg, 'item_verify')
      await verifyK(kc, newK)
      await locks.touchAll()
    }
    if (writeF && newF) {
      step = 'file_write'
      await late()
      faultAt(cfg, 'file_write')
      await stores.writeFile(ctx, newF)
      step = 'file_verify'
      faultAt(cfg, 'file_verify')
      await verifyF(ctx, newF)
      await locks.touchAll()
    }
    step = 'json_write'
    await late()
    const sw = swapAccount(cfgObj, targetOa)
    cleared = sw.cleared
    faultAt(cfg, 'json_write')
    await writeAtomic(ctx, cfg.claudeJson, dumpConfig(sw.obj, origRaw))
    step = 'json_verify'
    faultAt(cfg, 'json_verify')
    const after = await readConfig(ctx, cfg.claudeJson)
    if (after === null || !sameJson(after.obj.oauthAccount, targetOa)) fail('keychain_error', 'The config file did not read back as written.')
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
    await rollback(ctx, kc, rK, rF, writeK, writeF, origRaw, fromLabel, step)
  }
  // Committed. Nothing below may undo it or be cut short.
  try {
    await journal.clear(ctx, kc, writeK)
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
  }
  try {
    await vault.backfill(await stateMod.load(ctx))
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
  }
  // record (best effort after the commit: a failure here must not hide that the login changed)
  const now = await host.now()
  const kOut = rK.state === 'unreachable' ? 'unreachable' : rK.state === 'unsupported' ? 'unsupported' : !writeK ? 'absent' : rK.state === 'present' ? 'written' : 'created'
  const outStores: Record<string, string> = { keychain: kOut, file: writeF ? 'written' : 'absent', vault: vault.where() }
  const record = { at: stateMod.iso(now), from: fromLabel, to: label, reason: reason || 'switched by hand', auto, stores: outStores, blockFromUntil: blockUntil }
  let warning: string | null = null
  for (let attempt = 0; attempt < RECORD_TRIES; attempt++) {
    try {
      await stateMod.txn(ctx, s2 => {
        s2.lastSwitch = record
        if (rK.state === 'unreachable' && !fileStore) s2.pendingKeychainSync = { label, at: stateMod.iso(now) }
        else if (writeK) s2.pendingKeychainSync = null
        if (blockUntil && fromLabel) s2.blocked[fromLabel] = blockUntil
        for (const key of Object.keys(s2.blocked)) {
          if (String(s2.blocked[key]) <= stateMod.iso(now)) delete s2.blocked[key]
        }
      })
      warning = null
      break
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      warning = 'The switch worked, but the record of it could not be saved.'
      await host.sleep(300)
    }
  }
  const out: SwitchResult = { from: fromLabel, to: label, unchanged: false, at: record.at, reason: record.reason, clearedConfigKeys: cleared, stores: outStores }
  if (rK.state === 'unreachable' && !fileStore) {
    const w = 'Switched the credentials file only. Windows that read the Mac keychain keep the old login until Claude Accounts can open the keychain.'
    warning = !warning ? w : w + ' ' + warning
  }
  if (warning) out.warning = warning

  return out
}

// Undo in the reverse of the forward order's meaning: keychain first, then the credentials
// file (rewritten even when unchanged, so its new mtime makes sessions drop their keychain
// cache AFTER the keychain is back), then the config file. journal.recover uses the same order.
async function rollback(ctx: Ctx, kc: Keychain, rK: StoreRead, rF: StoreRead, writeK: boolean, writeF: boolean, origRaw: string | null, fromLabel: string | null, step: string): Promise<never> {
  const { cfg, host } = ctx
  const parts: string[] = []
  if (writeK) {
    try {
      let ok: boolean
      if (rK.state !== 'present') {
        await kc.delete(cfg.claudeService, cfg.claudeAccount)
        ok = (await kc.claudeItemRaw()) === null
      } else {
        await kc.writeClaudeItemText(rK.raw ?? '')
        // the keychain keeps non-ASCII as \uXXXX, so the text can differ: compare the parsed login,
        // and count a readback that is not valid JSON as not restored
        const back = await kc.claudeItemRaw()
        let restored: JsonObject | null = null
        try {
          restored = back === null ? null : parseItem(back)
        } catch {
          restored = null
        }
        ok = restored !== null && (rK.item ? sameJson(restored, rK.item) : back === rK.raw)
      }
      if (!ok) parts.push('login item')
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      parts.push('login item')
    }
  }
  if (writeF && rF.state !== 'present') {
    try {
      await stores.deleteFile(ctx)
      if ((await stores.readFile(ctx)).state !== 'absent') parts.push('credentials file')
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      parts.push('credentials file')
    }
  } else if (writeF) {
    try {
      await stores.writeFileText(ctx, rF.raw ?? '')
      const back = await stores.readFile(ctx)
      if (back.state !== 'present' || back.raw !== rF.raw || back.info?.mode !== 0o600) parts.push('credentials file')
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      parts.push('credentials file')
    }
  }
  try {
    let ok: boolean
    if (origRaw === null) {
      if (await host.lstat(cfg.claudeJson)) await host.remove(cfg.claudeJson)
      ok = (await host.lstat(cfg.claudeJson)) === null
    } else {
      await writeAtomic(ctx, cfg.claudeJson, origRaw)
      ok = (await host.readFile(cfg.claudeJson)) === origRaw
    }
    if (!ok) parts.push('config file')
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
    parts.push('config file')
  }
  // The journal stays: the next run tries again.
  if (parts.length > 0) unfixed(fromLabel, parts.join(' and '))
  try {
    await journal.clear(ctx, kc, writeK)
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e
  }

  throw new HelperError('rolled_back', `The switch failed at step ${step} and was fully undone.`, step)
}

// ---------------------------------------------------------------- save-active

// Bring a store that is behind to the active account's newest login. A store that holds a
// DIFFERENT account (a switch that could only reach the file) or an ENDED login is rewritten.
// A store that holds a live login of the SAME account is never rewritten when its refresh token
// differs: it is an independent chain that a running session refreshes by itself, and writing
// the other chain over it would make both kinds of session share one refresh token.
async function sync(ctx: Ctx, kc: Keychain, st: State, label: string, rK: StoreRead, rF: StoreRead, deadline: number): Promise<string[]> {
  const { cfg, host } = ctx
  if (!(rK.state === 'present' && rF.state === 'present')) return []
  const { cands } = await collect([rK, rF], st, label)
  const mine = cands[label]
  if (!mine || mine.length === 0) return []
  const best = stores.bestLogin(mine.map(c => [c[1], c[2]] as [StoreName, JsonObject]))
  if (best === null) return []
  const aLogin = best[1]
  const ah = await loginHash(aLogin)
  const aFp = await loginFp(aLogin)
  const todo: StoreRead[] = []
  for (const r of [rK, rF]) {
    const login = stores.loginOf(r.item)
    if (login === null) {
      if (r.item && stores.isEnded(r.item)) todo.push(r) // the login ended here: only this repairs it
      continue
    }
    if ((await loginHash(login)) === ah) continue
    const [kind, lab] = await stores.owner(login, st, label)
    if (kind === 'unsaved' || lab === null) continue // never overwrite a login that is not saved
    if (lab === label) {
      if ((await loginFp(login)) !== aFp) continue // an independent live chain of the same account, or an unconfirmed guess
      todo.push(r) // the same chain with other pieces
      continue
    }
    const e = st.accounts[lab]
    const kept = e?.hash === (await loginHash(login)) || stores.expires(login) <= Number(e?.loginExpiresAt ?? 0)
    if (!kept) continue // a newer login of another account: never overwrite it
    todo.push(r)
  }
  const synced: string[] = []
  for (const r of todo) {
    if (!r.item) continue
    const newItem = mergeLogin(r.item, aLogin)
    try {
      if ((await host.now()) > deadline) fail('internal', 'The switch took too long.')
      if (r.name === 'keychain') {
        const text = stores.dumpItem(newItem)
        if (!fitsKeychain(cfg.claudeAccount, cfg.claudeService, text, cfg.keychain)) continue
        await kc.writeClaudeItemText(text)
        await verifyK(kc, newItem)
      } else {
        await stores.writeFile(ctx, newItem)
        await verifyF(ctx, newItem)
      }
      synced.push(r.name)
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      try {
        if (r.name === 'keychain') await kc.writeClaudeItemText(r.raw ?? '')
        else await stores.writeFileText(ctx, r.raw ?? '')
      } catch (e2) {
        if (e2 instanceof SimulatedCrash) throw e2
        fail('rollback_failed', 'Syncing the login stores failed and the old copy could not be fully restored.')
      }
      throw new HelperError('rolled_back', 'Syncing the login stores failed and was undone.', 'sync')
    }
  }

  return synced
}

// Keep the saved copy of the active account current. Claude Code rotates refresh tokens,
// and /login or a sign-out over an account would otherwise lose its latest login. Also keeps
// the keychain item and the credentials file on the same login.
export async function saveActive(ctx: Ctx, kc?: Keychain): Promise<SaveActiveResult> {
  const k = kc ?? makeKeychain(ctx)
  const vault = new Vault(ctx, k)
  const deadline = (await ctx.host.now()) + SWITCH_DEADLINE_MS

  return withOwnLock(ctx, 'switch', false, () =>
    withClaudeLocks(ctx, async locks => {
      k.beforeCall = () => locks.touchAll()
      try {
        await journal.recover(ctx, k)
        let st = await stateMod.load(ctx)
        const oa = await oauthAccount(ctx)
        const label = activeLabelOf(st, oa)
        const rK = await stores.readKeychain(k)
        const rF = await stores.readFile(ctx)
        const outStores: Record<string, string> = { keychain: rK.state, file: rF.state }
        if (label === null) return { saved: false, label, synced: [], stores: { ...outStores, vault: vault.where() } }
        const { saved } = await saveLogins(ctx, vault, st, [rK, rF], label, oa, { refuseUnsaved: false })
        st = await stateMod.load(ctx)
        const synced = await sync(ctx, k, st, label, rK, rF, deadline)
        if (st.pendingKeychainSync) {
          const cur = await stores.readKeychain(k)
          const held = cur.state === 'present' && cur.item !== null ? stores.loginOf(cur.item) : null
          if (held !== null) {
            const [kind, lab] = await stores.owner(held, st, label)
            if (lab === label && (kind === 'exact' || kind === 'fp')) {
              await stateMod.txn(ctx, s2 => {
                s2.pendingKeychainSync = null
              })
            }
          }
        }
        try {
          await vault.backfill(await stateMod.load(ctx))
        } catch (e) {
          if (e instanceof SimulatedCrash) throw e
        }

        return { saved: saved.length > 0, label, synced, stores: { ...outStores, vault: vault.where() } }
      } finally {
        k.beforeCall = null
      }
    }),
  )
}

// ---------------------------------------------------------------- remove / lease / mirror

export async function remove(ctx: Ctx, label: string, kc?: Keychain): Promise<{ removed: string }> {
  checkLabel(label)
  const vault = new Vault(ctx, kc ?? makeKeychain(ctx))

  return withOwnLock(ctx, 'switch', true, async () => {
    const st = await stateMod.load(ctx)
    const known = label in st.accounts
    if (!known && !(await vault.hasAny(label))) fail('unknown_label', 'No saved account with that label.')
    // Pieces go even when the state has no entry (left over from a failed save).
    await vault.deleteLabel(label, known)
    await stateMod.txn(ctx, s2 => {
      delete s2.accounts[label]
      delete s2.probes[label]
      delete s2.blocked[label]
    })

    return { removed: label }
  })
}

export const lease = (ctx: Ctx, holder: string, ttlSec: number, release: boolean) => stateMod.lease(ctx, holder, ttlSec, release)

// The opt-in file copy of saved logins that lets a session without keychain access switch.
// It holds refresh tokens in plaintext (0600, 0700 folder outside ~/.claude, no backups).
export async function mirror(ctx: Ctx, action: 'on' | 'off' | 'status', kc?: Keychain): Promise<MirrorResult> {
  if (ctx.cfg.storeKind === 'file') {
    if (action === 'on') fail('mirror_not_needed', 'This system has no keychain. Saved logins already live in a private file.')
    const vdir = vaultDir(ctx.cfg)

    return { mirror: false, supported: false, dir: vdir, denyRule: `Read(${vdir}/**)` }
  }
  const k = kc ?? makeKeychain(ctx)
  const vault = new Vault(ctx, k)
  const deny = `Read(${vault.dir()}/**)`
  if (action === 'status') return { mirror: await vault.mirrorOn(), dir: vault.dir(), denyRule: deny }

  return withOwnLock(ctx, 'switch', true, async () => {
    if (action === 'off') {
      await vault.disableMirror()

      return { mirror: false, dir: vault.dir(), denyRule: deny }
    }
    if ((await ctx.host.lstat(stores.credPath(ctx.cfg))) === null && (await vault.kcReachable())) {
      fail('mirror_not_needed', 'Claude keeps its login in the keychain here, so no file backup is needed.')
    }
    await vault.enableMirror()
    try {
      await vault.backfill(await stateMod.load(ctx))
    } catch (e) {
      if (!(e instanceof HelperError)) throw e
    }

    return { mirror: true, dir: vault.dir(), denyRule: deny, note: 'Add the deny rule to your Claude Code permissions so agents cannot read the folder.' }
  })
}

// ---------------------------------------------------------------- account settings

export function makeLabel(email: string | null, taken: ReadonlySet<string>): string {
  const local = (email ?? '').split('@')[0]?.toLowerCase() ?? ''
  let base = local.replace(/[^a-z0-9_-]+/g, '-')
  base = base.replace(/^[^a-z0-9]+/, '').slice(0, LABEL_BASE_MAX).replace(/[-_]+$/, '')
  if (!base) base = 'account'
  if (!taken.has(base)) return base
  for (let n = 2; n < 100; n++) {
    const cand = `${base}-${n}`
    if (!taken.has(cand)) return cand
  }

  return fail('label_exists', 'There are too many saved accounts with a similar name.')
}

const BAD_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u

function checkName(name: unknown): string {
  if (typeof name !== 'string') fail('bad_name', `A name is 1 to ${NAME_MAX} characters.`)
  const t = name.trim()
  if (!t || [...t].length > NAME_MAX) fail('bad_name', `A name is 1 to ${NAME_MAX} characters.`)
  if (BAD_NAME_CHARS.test(t)) fail('bad_name', 'A name cannot contain control characters.')

  return t
}

function known(st: State, label: string): AccountEntry {
  const e = st.accounts[label]
  if (e === undefined) fail('unknown_label', 'No saved account with that label.')

  return e
}

export async function rename(ctx: Ctx, label: string, rawName: string): Promise<{ label: string; name: string }> {
  checkLabel(label)
  const name = checkName(rawName)
  await stateMod.txn(ctx, st => {
    known(st, label).name = name
  })

  return { label, name }
}

export async function setAuto(ctx: Ctx, label: string, on: boolean): Promise<{ label: string; autoSwitch: boolean }> {
  checkLabel(label)
  await stateMod.txn(ctx, st => {
    known(st, label).autoSwitch = Boolean(on)
  })

  return { label, autoSwitch: Boolean(on) }
}

export async function setOrder(ctx: Ctx, labels: string[]): Promise<{ order: string[] }> {
  const list = [...labels]
  await stateMod.txn(ctx, st => {
    const have = Object.keys(st.accounts)
    if (new Set(list).size !== list.length || list.length !== have.length || !list.every(l => l in st.accounts)) {
      fail('usage', 'The order must list every saved account exactly once.')
    }
    list.forEach((lab, i) => {
      known(st, lab).order = i
    })
  })

  return { order: list }
}

// Save the signed-in login under a label made from its email. When it is already saved,
// this only brings the saved copy up to date.
export async function save(ctx: Ctx, kc?: Keychain): Promise<SaveResult> {
  const k = kc ?? makeKeychain(ctx)
  const oa = await oauthAccount(ctx)
  if (oa === null || !s(oa.accountUuid)) fail('not_signed_in', NOT_SIGNED_IN)
  const st = await stateMod.load(ctx)
  for (const label of Object.keys(st.accounts).sort()) {
    const cur = st.accounts[label]
    if (cur && match(cur, oa)) {
      const r = await saveActive(ctx, k)
      const e = (await stateMod.load(ctx)).accounts[label] ?? cur

      return { label, name: e.name, email: s(e.email), hasToken: Boolean(e.hasToken), tokenExpiresAt: s(e.tokenExpiresAt), alreadySaved: true, stores: r.stores }
    }
  }
  const label = makeLabel(s(oa.emailAddress), new Set(Object.keys(st.accounts)))

  return add(ctx, label, false, k)
}

// ---------------------------------------------------------------- doctor

// Non-secret diagnostics. Keychain items are looked up by attributes only.
export async function doctor(ctx: Ctx, kc?: Keychain): Promise<DoctorResult> {
  const k = kc ?? makeKeychain(ctx)
  const st = await stateMod.load(ctx)
  const ls = await stateMod.readLease(ctx)

  return {
    version: VERSION,
    platform: ctx.host.platform,
    storeKind: ctx.cfg.storeKind,
    claudeFound: (await findClaude(ctx)) !== null,
    stores: await storesInfo(ctx, k),
    mirror: await new Vault(ctx, k).mirrorOn(),
    journalPending: (await journal.pending(ctx)) !== null,
    leaseHolder: ls ? ls.holder : null,
    stateDir: ctx.cfg.stateDir,
    accounts: Object.keys(st.accounts).length,
  }
}
