// Crash journal for a switch.
//
// Before a login store is changed, the switch writes a journal (state-dir/journal.json, no
// secrets: fingerprints only) and the original of each store it will touch: the keychain item
// goes to the keychain piece "_undo:item", the credentials file to state-dir/undo-credentials.json
// (0600). A switch that dies in the middle (killed, power loss) is undone by the next run that
// holds the Claude locks. The journal is removed after a clean commit or a clean undo.
import { dumpConfig, loginFp, readConfig, swapAccount, writeAtomic, writeSecretFile } from './claudefiles'
import { fail, HelperError, isHelperError, SimulatedCrash } from './errors'
import * as stores from './stores'
import type { Ctx, JournalRecord, JournalStore, JsonObject, Keychain, StoreRead } from './types'

export const UNDO_ACCOUNT = '_undo:item'

const journalPath = (ctx: Ctx): string => ctx.cfg.stateDir + '/journal.json'
export const undoFile = (ctx: Ctx): string => ctx.cfg.stateDir + '/undo-credentials.json'

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)

function sameAccount(a: unknown, b: unknown): boolean {
  const ua = isObj(a) ? a.accountUuid : null
  const ub = isObj(b) ? b.accountUuid : null

  return !!ua && ua === ub
}

export async function begin(ctx: Ctx, kc: Keychain, rec: JournalRecord, kRaw: string | null, fRaw: string | null): Promise<void> {
  await ctx.host.mkdirp(ctx.cfg.stateDir, 0o700)
  const s = rec.stores
  // The undo copy is the Claude Code login item itself, so it may be over the line limit too.
  if (s.keychain.touched && kRaw !== null) await kc.write(ctx.cfg.storeService, UNDO_ACCOUNT, kRaw, { argvOverLimit: true })
  if (s.file.touched && fRaw !== null) await writeSecretFile(ctx, undoFile(ctx), fRaw)
  await writeAtomic(ctx, journalPath(ctx), JSON.stringify(rec))
}

export async function clear(ctx: Ctx, kc: Keychain, kTouched = true): Promise<void> {
  await ctx.host.remove(journalPath(ctx))
  await ctx.host.remove(undoFile(ctx))
  if (kTouched) {
    try {
      await kc.delete(ctx.cfg.storeService, UNDO_ACCOUNT)
    } catch (e) {
      if (!isHelperError(e) || e.code !== 'keychain_locked') throw e
    }
  }
}

export async function pending(ctx: Ctx): Promise<JournalRecord | null> {
  let rec: unknown
  try {
    const text = await ctx.host.readFile(journalPath(ctx))
    if (text === null) return null
    rec = JSON.parse(text)
  } catch {
    return null
  }

  return isObj(rec) ? (rec as unknown as JournalRecord) : null
}

type Stores = { keychain?: Partial<JournalStore>; file?: Partial<JournalStore> }

function storesOf(rec: JournalRecord): Stores {
  const s = (rec as unknown as { stores?: unknown }).stores
  if (isObj(s)) return s as Stores
  // a journal from before the credentials file was handled: only the keychain item
  const old = rec as unknown as { origNone?: unknown; fromFp?: unknown }

  return { keychain: { touched: true, origNone: !!old.origNone, origFp: (old.fromFp as string | null | undefined) ?? null }, file: { touched: false } }
}

function uuidOf(item: JsonObject | null): string | null {
  const ao = item ? item.claudeAiOauth : null
  const u = isObj(ao) ? ao.accountUuid : null

  return typeof u === 'string' && u ? u : null
}

// What a touched store holds now, compared with the switch's two accounts:
// T0 = the target login as the switch wrote it, TR = the target account after a refresh,
// O = the original login (or nothing, as before), OR = the original account after a refresh,
// E = an ended login, U = a login that is neither account.
async function classify(r: StoreRead, s: Partial<JournalStore>, rec: JournalRecord): Promise<string> {
  const fp = r.item !== null ? await loginFp(r.item) : null
  if (fp !== null) {
    if (fp === rec.toFp) return 'T0'
    if (fp === s.origFp) return 'O'
    const u = uuidOf(r.item)
    if (u && sameAccount({ accountUuid: u }, rec.toOa)) return 'TR'
    if (u && sameAccount({ accountUuid: u }, rec.fromOa)) return 'OR'

    return 'U'
  }
  if (r.state === 'absent' || (s.origFp ?? null) === null) return 'O' // nothing there, and nothing to undo (or the original had no live login either)

  return 'E'
}

const CUT_SHORT = 'An earlier switch was cut short and could not be cleaned up. Check which account is signed in, then try again.'

// Call with the Claude locks held. Returns true when a leftover journal was handled.
//
// Each touched store is judged by which account it holds, never by its fingerprint alone:
// - every store at the target and the config naming the target: the switch committed, only the
//   journal is left (a kill after the config write, or a failed journal removal);
// - every store at the target and the config not yet written: undone;
// - a store that Claude refreshed as the target account: the switch is finished forward (config
//   names the target), and the stores that are behind are brought up by the next save-active or
//   switch, which first saves any newer login it finds under its own account;
// - otherwise (some store is still, or went back to, the original account): the stores still at
//   the written target are put back and the config names the original account.
// A store that Claude refreshed or ended in the meantime is never overwritten here.
export async function recover(ctx: Ctx, kc: Keychain): Promise<boolean> {
  const rec = await pending(ctx)
  if (rec === null) return false
  const cfg = ctx.cfg
  const sd = storesOf(rec)
  const kTouched = !!sd.keychain?.touched
  try {
    const status: Record<string, string> = {}
    for (const name of ['keychain', 'file'] as const) {
      const s = sd[name] ?? {}
      if (!s.touched) continue
      const r = name === 'keychain' ? await stores.readKeychain(kc) : await stores.readFile(ctx)
      if (r.state === 'unreachable') fail('keychain_locked', 'An earlier switch is not finished, and Claude Accounts cannot open the Mac keychain to finish it right now. Nothing was changed.')
      if (r.state === 'unreadable' || r.state === 'sealed') fail('rollback_failed', CUT_SHORT)
      status[name] = await classify(r, s, rec)
    }
    let data: string | null = null
    let obj: JsonObject = {}
    try {
      const c = await readConfig(ctx, cfg.claudeJson)
      if (c) {
        data = c.raw
        obj = c.obj
      }
    } catch {
      data = null
      obj = {}
    }
    const oa = obj.oauthAccount
    const toOa = rec.toOa as JsonObject | null
    const fromOa = rec.fromOa as JsonObject | null
    const configTo = sameAccount(oa, toOa)
    const vals = Object.values(status)
    const allTarget = vals.every(v => v === 'T0' || v === 'TR')
    const anyTr = vals.includes('TR')
    let restore: string[] = []
    let forward: boolean
    if (allTarget && (configTo || anyTr)) forward = true // committed, or finished forward
    else if (anyTr) forward = true
    else {
      forward = false
      restore = (['keychain', 'file'] as const).filter(n => status[n] === 'T0')
    }
    if (forward) {
      if (!configTo && isObj(toOa)) {
        const { obj: next } = swapAccount(obj, toOa)
        await writeAtomic(ctx, cfg.claudeJson, dumpConfig(next, data))
      }
    } else {
      for (const name of restore) {
        // keychain first: the file's new mtime is the signal that sessions re-read
        const s = sd[name as 'keychain' | 'file'] ?? {}
        if (name === 'keychain') {
          if (s.origNone) {
            await kc.delete(cfg.claudeService, cfg.claudeAccount)
          } else {
            const orig = await kc.read(cfg.storeService, UNDO_ACCOUNT)
            if (orig === null) fail('rollback_failed', 'An earlier switch was cut short and its saved copy is missing.')
            await kc.writeClaudeItemText(orig)
          }
        } else if (s.origNone) {
          await stores.deleteFile(ctx)
        } else {
          let orig: string | null = null
          try {
            orig = await ctx.host.readFile(undoFile(ctx))
          } catch {
            orig = null
          }
          if (orig === null) fail('rollback_failed', 'An earlier switch was cut short and its saved copy is missing.')
          await writeSecretFile(ctx, stores.credPath(cfg), orig)
        }
      }
      if (configTo && isObj(fromOa)) {
        const { obj: next } = swapAccount(obj, fromOa)
        await writeAtomic(ctx, cfg.claudeJson, dumpConfig(next, data))
      }
    }
    await clear(ctx, kc, kTouched)
  } catch (e) {
    if (e instanceof HelperError || e instanceof SimulatedCrash) throw e

    return fail('rollback_failed', CUT_SHORT)
  }

  return true
}
