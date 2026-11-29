// The saved-accounts store. Each saved login lives in the keychain (service claude-accounts,
// one item per piece), or, where there is no keychain, a private file per account (see filestore).
//
// A session that cannot open the keychain (a background session under `claude daemon`) can only
// switch when the user has opted in to the file copy ("mirror on"). The mirror holds a 0600 copy
// of the pieces a switch needs (the login pieces and oauthAccount) for each saved account, in a
// 0700 folder OUTSIDE ~/.claude (that tree is read freely by every session and agent), excluded
// from Time Machine. It never holds the setup-token or the backup login. A piece that was
// written to the mirror while the keychain was unreachable is listed in "dirty" and wins over the
// keychain copy until a session that can open the keychain writes it back. The mirror is removed
// when Claude no longer keeps a credentials file and the keychain can be opened.
import { LOGIN_KEYS, MAX_SECRET_FILE, loginHash, writeSecretFile } from './claudefiles'
import { fail, isHelperError } from './errors'
import { persistStoreChoice } from './config'
import { dirOk } from './filestore'
import { credPath } from './stores'
import type { AccountEntry, Ctx, Json, JsonObject, Keychain, MirrorCopy, Pieces, State, Vault as VaultApi, VaultSnapshot } from './types'

export const PIECES: readonly string[] = [...LOGIN_KEYS, 'oauthAccount']
export const PREV = 'prevClaudeAiOauth' // the saved login before the last overwrite, kept until the next switch
export const SAVED: readonly string[] = [...PIECES, PREV]
export const TOKEN = 'setupToken'
export const ALL: readonly string[] = [...SAVED, TOKEN]
export const MIRROR_PIECES: readonly string[] = PIECES // what a switch needs; never the setup-token or the backup login
const LOCKED_MSG = 'Your saved accounts are in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.'
const MIRROR_MARKER = 'mirror-enabled' // in the state dir: the user's opt-in

export async function hashPieces(pieces: Pieces): Promise<string> {
  const login: JsonObject = {}
  for (const k of LOGIN_KEYS) {
    const raw = pieces[k]
    if (raw !== null && raw !== undefined) {
      try {
        login[k] = JSON.parse(raw) as Json
      } catch {
        // a piece that is not JSON is left out
      }
    }
  }

  return loginHash(login)
}

// The one rule for what a saved account holds. kcp: keychain pieces, or null when the keychain
// is not reachable. fc: the mirror copy or null. h: the saved hash, when known.
async function effective(kcp: Pieces | null, fc: MirrorCopy | null, h: string | null | undefined): Promise<Pieces | null> {
  if (kcp === null) {
    if (fc === null) return null
    const out: Pieces = {}
    for (const p of ALL) out[p] = fc.pieces[p] ?? null

    return out
  }
  const eff: Pieces = { ...kcp }
  if (fc) {
    if (h && (await hashPieces(kcp)) !== h && fc.hash === h) {
      for (const p of MIRROR_PIECES) eff[p] = fc.pieces[p] ?? null // the keychain copy is stale: the mirror holds the saved login
    }
    for (const p of fc.dirty) if (MIRROR_PIECES.includes(p)) eff[p] = fc.pieces[p] ?? null // written while the keychain was unreachable
  }

  return eff
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export class Vault implements VaultApi {
  kcState: 'ok' | 'unreachable' = 'ok' // becomes 'unreachable' at the first keychain_locked
  readonly wrote = new Set<string>()

  constructor(private ctx: Ctx, private kc: Keychain) {}

  // ---- file copy (opt-in)
  dir(): string {
    return this.ctx.cfg.mirrorDir
  }

  private path(label: string): string {
    return `${this.dir()}/${label}.json`
  }

  private marker(): string {
    return this.ctx.cfg.stateDir + '/' + MIRROR_MARKER
  }

  async mirrorOn(): Promise<boolean> {
    if (this.ctx.cfg.storeKind === 'file') return false // the saved logins already live in a private file

    return (await this.ctx.host.lstat(this.marker())) !== null
  }

  // The mirror folder is a real folder of ours, mode 0700, never a symlink.
  private mirrorDirOk(create: boolean): Promise<boolean> {
    return dirOk(this.ctx, this.dir(), create, 'The folder for the file backup of saved logins')
  }

  async enableMirror(): Promise<void> {
    const host = this.ctx.host
    await host.mkdirp(this.ctx.cfg.stateDir, 0o700)
    await this.mirrorDirOk(true)
    if ((await host.lstat(this.marker())) === null) await host.writeFileAtomic(this.marker(), '', 0o600)
  }

  async disableMirror(): Promise<void> {
    const host = this.ctx.host
    if (this.ctx.cfg.storeKind === 'file') return // the folder is the primary store here: never touched
    const d = this.dir()
    try {
      const ls = await host.lstat(d)
      if (ls !== null && ls.kind === 'dir') {
        for (const n of await host.list(d)) {
          const info = await host.lstat(`${d}/${n}`)
          if (info !== null && (info.kind === 'file' || info.kind === 'link')) await host.remove(`${d}/${n}`)
        }
        await host.unlock(d)
      }
    } catch {
      // the folder stays
    }
    await host.remove(this.marker())
  }

  private async fileText(label: string): Promise<string | null> {
    const host = this.ctx.host
    if (this.ctx.cfg.storeKind === 'file' || !(await this.mirrorDirOk(false))) return null
    try {
      const info = await host.lstat(this.path(label))
      if (info === null || info.kind !== 'file') return null

      return await host.readFile(this.path(label))
    } catch {
      return null
    }
  }

  async fileCopy(label: string): Promise<MirrorCopy | null> {
    const text = await this.fileText(label)
    if (text === null || new TextEncoder().encode(text).length > MAX_SECRET_FILE) return null
    let obj: unknown
    try {
      obj = JSON.parse(text)
    } catch {
      return null
    }
    if (!isObj(obj) || !isObj(obj.pieces)) return null
    const pieces: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj.pieces)) if (typeof v === 'string' && MIRROR_PIECES.includes(k)) pieces[k] = v
    const dirtyRaw = Array.isArray(obj.dirty) ? obj.dirty : []
    const dirty = dirtyRaw.filter((k): k is string => typeof k === 'string' && MIRROR_PIECES.includes(k))

    return { hash: typeof obj.hash === 'string' ? obj.hash : null, pieces, dirty }
  }

  private async writeFile(label: string, pieces: Record<string, string>, dirty: Iterable<string> = []): Promise<void> {
    await this.mirrorDirOk(true)
    const kept: Record<string, string> = {}
    for (const [k, v] of Object.entries(pieces)) if (MIRROR_PIECES.includes(k)) kept[k] = v
    const obj = { version: 2, hash: await hashPieces(kept), pieces: kept, dirty: [...dirty].sort() }
    await writeSecretFile(this.ctx, this.path(label), JSON.stringify(obj))
  }

  private async removeFile(label: string): Promise<void> {
    if (this.ctx.cfg.storeKind === 'file') return
    if (await this.mirrorDirOk(false)) await this.ctx.host.remove(this.path(label))
  }

  // ---- keychain access: the first keychain_locked turns the keychain off for this run
  private async kcCall<T>(fn: () => Promise<T>): Promise<T> {
    if (this.kcState !== 'ok') fail('keychain_locked', LOCKED_MSG)
    try {
      return await fn()
    } catch (e) {
      if (isHelperError(e) && e.code === 'keychain_locked') this.kcState = 'unreachable'
      throw e
    }
  }

  private async kcPieces(label: string, names: readonly string[]): Promise<Pieces | null> {
    if (this.kcState !== 'ok') return null
    try {
      const out: Pieces = {}
      for (const p of names) out[p] = await this.kcCall(() => this.kc.pieceReadRaw(label, p))

      return out
    } catch (e) {
      if (isHelperError(e) && e.code === 'keychain_locked') return null
      throw e
    }
  }

  private async effectiveOf(label: string, h?: string | null): Promise<Pieces | null> {
    return effective(await this.kcPieces(label, ALL), await this.fileCopy(label), h)
  }

  // ---- reads (all through the one effective rule)
  async readLabel(label: string, entry: AccountEntry): Promise<Pieces> {
    const eff = await this.effectiveOf(label, entry.hash)
    if (eff === null) {
      fail('vault_locked', 'The saved login for that account is in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.')
    }

    return eff
  }

  async readPiece(label: string, piece: string): Promise<string | null> {
    const eff = await this.effectiveOf(label)

    return eff ? (eff[piece] ?? null) : null
  }

  async hasAny(label: string): Promise<boolean> {
    const eff = await this.effectiveOf(label)

    return !!eff && Object.values(eff).some(v => v !== null && v !== undefined)
  }

  // ---- snapshots
  async snapshot(label: string, names: readonly string[], hash?: string | null): Promise<VaultSnapshot> {
    const kcp = await this.kcPieces(label, ALL)
    const file = await this.fileText(label)
    const eff = (await effective(kcp, await this.fileCopy(label), hash)) ?? {}
    const pieces: Pieces = {}
    for (const p of names) pieces[p] = eff[p] ?? null
    let kc: Pieces | null = null
    if (kcp !== null) {
      kc = {}
      for (const p of names) kc[p] = kcp[p] ?? null
    }

    return { label, pieces, kc, file }
  }

  async restore(label: string, snap: VaultSnapshot): Promise<void> {
    if (snap.kc !== null && this.kcState === 'ok') {
      try {
        for (const [p, raw] of Object.entries(snap.kc)) {
          if (raw === null) await this.kcCall(() => this.kc.pieceDelete(label, p))
          else await this.kcCall(() => this.kc.pieceWriteRaw(label, p, raw))
        }
      } catch (e) {
        if (!isHelperError(e) || e.code !== 'keychain_locked') throw e
      }
    }
    const cur = await this.fileText(label)
    if (cur !== snap.file) {
      if (snap.file === null) {
        await this.removeFile(label)
      } else {
        await this.mirrorDirOk(true)
        await writeSecretFile(this.ctx, this.path(label), snap.file)
      }
    }
  }

  // ---- writes
  // changes: piece -> raw JSON text, or null to delete the piece.
  async writeLabel(label: string, changes: Pieces, snap?: VaultSnapshot | null): Promise<void> {
    await persistStoreChoice(this.ctx) // the first write records which store every session uses
    const wrote = new Set<string>()
    let kcWrote = false
    if (this.kcState === 'ok') {
      try {
        for (const [p, raw] of Object.entries(changes)) {
          if (raw === null) await this.kcCall(() => this.kc.pieceDelete(label, p))
          else await this.kcCall(() => this.kc.pieceWriteRaw(label, p, raw))
        }
        wrote.add(this.ctx.cfg.storeKind === 'keychain' ? 'keychain' : 'file')
        kcWrote = true
      } catch (e) {
        if (!isHelperError(e) || e.code !== 'keychain_locked') throw e
      }
    }
    if (await this.mirrorOn()) {
      const cur = await this.fileCopy(label)
      const mchanges = Object.entries(changes).filter(([p]) => MIRROR_PIECES.includes(p))
      if (mchanges.length > 0 || (kcWrote && cur && cur.dirty.length > 0)) {
        const base: Record<string, string> = cur ? { ...cur.pieces } : {}
        for (const [p, raw] of Object.entries(snap?.pieces ?? {})) {
          if (!MIRROR_PIECES.includes(p)) continue
          if (raw === null) delete base[p]
          else base[p] = raw
        }
        let dirty = new Set<string>(cur ? cur.dirty : [])
        if (kcWrote) {
          // Bring the keychain copy up to date with pieces written while it was unreachable.
          for (const p of [...dirty].filter(x => !(x in changes)).sort()) {
            const b = base[p]
            if (b === undefined) await this.kcCall(() => this.kc.pieceDelete(label, p))
            else await this.kcCall(() => this.kc.pieceWriteRaw(label, p, b))
          }
          dirty = new Set()
        }
        for (const [p, raw] of mchanges) {
          if (raw === null) delete base[p]
          else base[p] = raw
          if (!kcWrote) dirty.add(p)
        }
        await this.writeFile(label, base, dirty)
        wrote.add('file')
      }
    }
    if (wrote.size === 0) fail('keychain_locked', LOCKED_MSG)
    for (const w of wrote) this.wrote.add(w)
  }

  async deleteLabel(label: string, existed: boolean): Promise<void> {
    if (this.kcState === 'ok') {
      try {
        for (const p of ALL) await this.kcCall(() => this.kc.pieceDelete(label, p))
      } catch (e) {
        if (!isHelperError(e) || e.code !== 'keychain_locked') throw e
      }
    }
    if (this.kcState !== 'ok' && existed) fail('keychain_locked', LOCKED_MSG)
    await this.removeFile(label)
  }

  where(): string {
    if (this.wrote.size > 0) return [...this.wrote].sort().join('+')
    if (this.ctx.cfg.storeKind === 'file') return 'file'

    return this.kcState === 'ok' ? 'keychain' : 'file'
  }

  // ---- keep the file copy current (only from a session that can read the keychain)
  async kcReachable(): Promise<boolean> {
    try {
      return (await this.kc.claudeItemState()) !== 'unreachable'
    } catch (e) {
      if (isHelperError(e)) return false
      throw e
    }
  }

  async backfill(st: State): Promise<void> {
    if (this.kcState !== 'ok' || !(await this.mirrorOn())) return
    if ((await this.ctx.host.lstat(credPath(this.ctx.cfg))) === null && (await this.kcReachable())) {
      await this.disableMirror() // Claude keeps its login in the keychain again: no plaintext copy needed
      return
    }
    for (const label of Object.keys(st.accounts ?? {}).sort()) {
      const h = st.accounts[label]?.hash
      if (!h) continue
      const fc = await this.fileCopy(label)
      const kcp = await this.kcPieces(label, ALL)
      if (kcp === null) return
      if (fc && fc.dirty.length > 0) {
        for (const p of fc.dirty) {
          const raw = fc.pieces[p]
          if (raw === undefined) await this.kcCall(() => this.kc.pieceDelete(label, p))
          else await this.kcCall(() => this.kc.pieceWriteRaw(label, p, raw))
          kcp[p] = raw ?? null
        }
        await this.writeFile(label, fc.pieces, [])
        continue
      }
      if (fc && fc.hash === h) continue
      if ((await hashPieces(kcp)) === h) {
        const mine: Record<string, string> = {}
        for (const [p, v] of Object.entries(kcp)) if (v !== null && MIRROR_PIECES.includes(p)) mine[p] = v
        await this.writeFile(label, mine)
      }
    }
  }
}
