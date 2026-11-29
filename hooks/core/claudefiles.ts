import { fail } from './errors'
import type { Ctx, Json, JsonObject } from './types'

export const LOGIN_KEYS: readonly string[] = [
  'claudeAiOauth', 'organizationUuid', 'trustedDeviceToken',
  'trustedDeviceEnrolledAfterRefusalAtMs', 'enterpriseGateway', 'designOauth',
  'chatHistoryOauth', 'cloudSessionsOauth', 'cloudSessionsSignInEnded',
  'hybridOauth', 'hybridGatewayAuth', 'hybridGatewayIdp',
]

export const CACHE_KEYS: readonly string[] = [
  'additionalModelOptionsCache', 'additionalModelOptionsAnsweredAt',
  'additionalModelCostsCache', 'modelAccessCache', 'orgModelDefaultCache',
  'clientDataCache', 'clientDataCacheSlots', 'autoCompactWindowsCache',
  'cachedUsageUtilization', 'metricsStatusCache', 'metricsStatusCacheByPrincipal',
  'unusedLimitResetStatusCache', 'cachedArtifactRoster', 'artifactRosterDenied',
  // Added from the Claude Code 2.1.332 strings (account or org keyed, next to oauthAccount).
  // Re-check this list on each Claude Code update.
  'cachedExtraUsageDisabledReason', 'passesEligibilityCache', 'groveConfigCache',
  'apiCreditLinkStatusCache', 'penguinModeOrgEnabled', 'privacyCheckupCache',
  'subscriptionNoticeCount',
]

export const MAX_SECRET_FILE = 1048576 // Claude refuses to read a credentials file larger than 1 MiB

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseItem(raw: string): JsonObject {
  const obj: unknown = JSON.parse(raw)
  if (!isObj(obj)) throw new Error('not an object')

  return obj
}

export function splitLogin(item: JsonObject): [JsonObject, JsonObject] {
  const login: JsonObject = {}
  for (const k of LOGIN_KEYS) if (k in item) login[k] = item[k] as Json
  const rest: JsonObject = {}
  for (const k of Object.keys(item)) if (!LOGIN_KEYS.includes(k)) rest[k] = item[k] as Json

  return [login, rest]
}

export function mergeLogin(item: JsonObject, login: JsonObject): JsonObject {
  const [, rest] = splitLogin(item)
  const out: JsonObject = { ...rest }
  for (const k of LOGIN_KEYS) if (k in login) out[k] = login[k] as Json

  return out
}

export function isSealedLogin(item: JsonObject): boolean {
  return 'keychainOverflow' in item && !('claudeAiOauth' in item)
}

export async function readConfig(ctx: Ctx, path: string): Promise<{ raw: string; obj: JsonObject } | null> {
  const raw = await ctx.host.readFile(path)
  if (raw === null) return null

  return { raw, obj: parseItem(raw) }
}

export function swapAccount(cfgObj: JsonObject, oauthAccount: JsonObject): { obj: JsonObject; cleared: string[] } {
  const obj: JsonObject = {}
  const cleared: string[] = []
  let placed = false
  for (const k of Object.keys(cfgObj)) {
    if (k === 'oauthAccount') {
      obj[k] = oauthAccount
      placed = true
    } else if (CACHE_KEYS.includes(k)) {
      cleared.push(k)
    } else {
      obj[k] = cfgObj[k] as Json
    }
  }
  if (!placed) obj.oauthAccount = oauthAccount

  return { obj, cleared }
}

export function dumpConfig(obj: JsonObject, like: string | null): string {
  let s = JSON.stringify(obj, null, 2)
  if (like === null || like.endsWith('\n')) s += '\n'

  return s
}

const utf8Len = (s: string): number => new TextEncoder().encode(s).length

// Keeps the old file mode, else 0600. A symlinked file (a dotfiles setup) is written through to its
// target, so the link stays; the mode is the target's, never the link's, and never wider than 0666.
export async function writeAtomic(ctx: Ctx, path: string, text: string): Promise<void> {
  let target = path
  let old = await ctx.host.lstat(path)
  if (old !== null && old.kind === 'link') {
    target = await ctx.host.realpath(path)
    old = target === path ? null : await ctx.host.lstat(target)
  }
  const mode = old !== null && old.kind === 'file' ? old.mode & 0o666 : 0o600
  await ctx.host.writeFileAtomic(target, text, mode)
}

// A file that holds secrets, written the way Claude Code writes its credentials file:
// a new exclusive temp file at exactly 0600, then a rename. Refuses a symlink, a non-regular
// file, a hard-linked file and a foreign owner.
export async function writeSecretFile(ctx: Ctx, path: string, text: string): Promise<void> {
  const old = await ctx.host.lstat(path)
  if (old !== null && (old.kind !== 'file' || old.nlink !== 1 || old.uid !== ctx.host.uid)) {
    fail('unsupported', 'The credentials file is not a plain file owned by you; it was not changed.', 'file')
  }
  if (utf8Len(text) > MAX_SECRET_FILE) fail('too_long', 'The file is too long to write safely.')
  await ctx.host.writeFileAtomic(path, text, 0o600)
}

export async function loginFp(item: JsonObject): Promise<string | null> {
  const ao = item.claudeAiOauth
  const rt = isObj(ao) ? ao.refreshToken : null
  if (typeof rt !== 'string' || rt === '') return null

  return (await sha256(rt)).slice(0, 16)
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('')
}

const ESCAPES: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' }

function pyString(s: string): string {
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string
    const c = s.charCodeAt(i)
    const esc = ESCAPES[ch]
    if (esc !== undefined) out += esc
    else if (c < 0x20 || c > 0x7e) out += '\\u' + c.toString(16).padStart(4, '0')
    else out += ch
  }

  return out + '"'
}

// Code point order.
const cpCompare = (a: string, b: string): number => {
  const x = Array.from(a)
  const y = Array.from(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i] as string).codePointAt(0)! - (y[i] as string).codePointAt(0)!
    if (d !== 0) return d
  }

  return x.length - y.length
}

// Sorted-key compact JSON with ASCII escapes, so v1
// hashes still match. Integers are digits. A non-integer uses JS String(n): a mismatch there
// (a v1 hash of 1.0 differs from JS 1) only causes one extra save.
export function stableJson(value: Json): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return pyString(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'

  return '{' + Object.keys(value).sort(cpCompare).map(k => pyString(k) + ':' + stableJson(value[k] as Json)).join(',') + '}'
}

export async function loginHash(login: JsonObject): Promise<string> {
  return (await sha256(stableJson(login))).slice(0, 16)
}
