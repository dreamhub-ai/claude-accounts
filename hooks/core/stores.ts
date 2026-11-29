// Claude Code keeps its login in two places: the keychain item (K) and the plaintext file
// <claude dir>/.credentials.json (F). Which one a running session reads depends on whether that
// session can open the keychain, so a switch has to keep both on the same account.
import { MAX_SECRET_FILE, LOGIN_KEYS, isSealedLogin, loginFp, parseItem, splitLogin, writeSecretFile } from './claudefiles'
import { isHelperError } from './errors'
import type { Config, Ctx, Json, JsonObject, Keychain, OwnerKind, State, StoreName, StoreRead } from './types'

export const credPath = (cfg: Config): string => `${cfg.claudeDir}/.credentials.json`

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)
const read = (name: StoreName, state: StoreRead['state'], extra: Partial<StoreRead> = {}): StoreRead => ({
  name, state, raw: null, item: null, info: null, ...extra,
})

export async function readKeychain(kc: Keychain): Promise<StoreRead> {
  // No keychain on this system: Claude keeps its login in the credentials file only.
  if (kc.noKeychain) return read('keychain', 'unsupported')
  let raw: string | null
  try {
    raw = await kc.claudeItemRaw()
  } catch (e) {
    if (isHelperError(e) && e.code === 'keychain_locked') return read('keychain', 'unreachable')
    throw e
  }
  if (raw === null) return read('keychain', 'absent')
  let item: JsonObject
  try {
    item = parseItem(raw)
  } catch {
    return read('keychain', 'unreadable')
  }
  if (isSealedLogin(item)) return read('keychain', 'sealed', { raw, item })

  return read('keychain', 'present', { raw, item })
}

export async function readFile(ctx: Ctx): Promise<StoreRead> {
  const host = ctx.host
  const path = credPath(ctx.cfg)
  let ls
  try {
    ls = await host.lstat(path)
  } catch {
    return read('file', 'unreadable')
  }
  if (ls === null) return read('file', 'absent')
  if (ls.kind !== 'file' || ls.nlink > 1 || ls.size > MAX_SECRET_FILE) return read('file', 'unreadable', { info: ls })
  let raw: string | null
  try {
    raw = await host.readFile(path)
  } catch {
    return read('file', 'unreadable', { info: ls })
  }
  if (raw === null) return read('file', 'absent')
  const after = await host.lstat(path)
  if (after === null || after.ino !== ls.ino || after.size !== ls.size) return read('file', 'unreadable', { info: after ?? ls })
  if (new TextEncoder().encode(raw).length > MAX_SECRET_FILE) return read('file', 'unreadable', { info: ls })
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    return read('file', 'unreadable', { info: ls })
  }
  if (obj === null) return read('file', 'absent', { info: ls })
  if (!isObj(obj)) return read('file', 'unreadable', { info: ls })

  return read('file', 'present', { raw, item: obj, info: ls })
}

export const dumpItem = (obj: JsonObject): string => JSON.stringify(obj)

export function writeFile(ctx: Ctx, obj: JsonObject): Promise<void> {
  return writeSecretFile(ctx, credPath(ctx.cfg), dumpItem(obj))
}

export function writeFileText(ctx: Ctx, text: string): Promise<void> {
  return writeSecretFile(ctx, credPath(ctx.cfg), text)
}

export function deleteFile(ctx: Ctx): Promise<void> {
  return ctx.host.remove(credPath(ctx.cfg))
}

// The login pieces of a store item, or null when there is no live login
// (an ended login keeps claudeAiOauth with an empty refreshToken).
export function loginOf(item: JsonObject | null): JsonObject | null {
  if (!isObj(item)) return null
  const ao = item.claudeAiOauth
  if (!isObj(ao)) return null
  const rt = ao.refreshToken
  if (typeof rt !== 'string' || rt === '') return null

  return splitLogin(item)[0]
}

export function expires(login: JsonObject): number {
  const ao = isObj(login) ? login.claudeAiOauth : null
  const v = isObj(ao) ? ao.expiresAt : null
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) return parseInt(v, 10)

  return 0
}

const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

// Which saved account a store login belongs to: exact / fp / legacy with a label, or unsaved.
export async function owner(login: JsonObject, st: State, activeLabel: string | null): Promise<[OwnerKind, string | null]> {
  const accounts = (st.accounts ?? {}) as Record<string, Record<string, unknown>>
  const labels = Object.keys(accounts).sort()
  const aoRaw = login.claudeAiOauth
  const ao: JsonObject = isObj(aoRaw) ? aoRaw : {}
  const au = s(ao.accountUuid)
  if (au) {
    const ou = s(ao.organizationUuid) ?? s(login.organizationUuid)
    for (const label of labels) {
      const e = accounts[label] as Record<string, unknown>
      if (s(e.accountUuid) !== au) continue
      const oe = s(e.organizationUuid)
      if (ou && oe && ou !== oe) continue

      return ['exact', label]
    }

    return ['unsaved', null]
  }
  const fp = await loginFp(login)
  if (fp) {
    for (const label of labels) if ((accounts[label] as Record<string, unknown>).fp === fp) return ['fp', label]
  }

  // A login without ids is taken to be the signed-in account: Claude stamps accountUuid on
  // logins only after its next refresh, so an older login has none.
  return ['legacy', activeLabel]
}

const rank = (name: string): number => (name === 'keychain' ? 1 : 0)

// The login that expires last; a tie prefers the keychain, because sessions that can open it
// read it. Ended logins are never candidates.
export function newest(cands: [StoreName, JsonObject | null][]): [StoreName, JsonObject] | null {
  let best: { e: number; r: number; name: StoreName; login: JsonObject } | null = null
  for (const [name, login] of cands) {
    if (login === null || loginOf(login) === null) continue
    const e = expires(login)
    const r = rank(name)
    if (best === null || e > best.e || (e === best.e && r > best.r)) best = { e, r, name, login }
  }

  return best ? [best.name, best.login] : null
}

// Like newest(), but per key: claudeAiOauth and the other pieces come from the newest login,
// and a piece it lacks (trustedDeviceToken, designOauth ...) comes from the next newest login
// that has it, so no store's extra piece is lost when the winner is saved or synced.
export function bestLogin(cands: [StoreName, JsonObject | null][]): [StoreName, JsonObject] | null {
  const pick = newest(cands)
  if (pick === null) return null
  const [name, base] = pick
  const others = cands
    .filter((c): c is [StoreName, JsonObject] => c[1] !== null && c[1] !== base && loginOf(c[1]) !== null)
    .map(([n, l]) => ({ e: expires(l), r: rank(n), l }))
    .sort((a, b) => b.e - a.e || b.r - a.r)
  const out: JsonObject = { ...base }
  for (const o of others) for (const k of LOGIN_KEYS) if (!(k in out) && k in o.l) out[k] = o.l[k] as Json
  const ordered: JsonObject = {}
  for (const k of LOGIN_KEYS) if (k in out) ordered[k] = out[k] as Json

  return [name, ordered]
}

// A login that ended: Claude keeps claudeAiOauth and writes an empty refreshToken.
export function isEnded(item: JsonObject): boolean {
  const ao = isObj(item) ? item.claudeAiOauth : null
  if (!isObj(ao)) return false
  const rt = ao.refreshToken

  return !(typeof rt === 'string' && rt !== '')
}
