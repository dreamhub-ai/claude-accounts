// The saved-accounts store for systems without a keychain (Linux and others).
//
// Claude Code keeps its whole login in <claude dir>/.credentials.json there, so the only store
// Claude Accounts touches for Claude is that file. The saved pieces of each account live in
// <vault>/<label>.json as {"version":1,"pieces":{name:text}}: a 0700 folder of ours (never a
// symlink) outside ~/.claude, one 0600 file per label, written atomically. The class has the
// same surface as the keychain, so the vault, the switch and the journal do not know the difference.
import { MAX_SECRET_FILE, writeSecretFile } from './claudefiles'
import { fail } from './errors'
import { SecurityKeychain } from './keychain'
import type { Config, Ctx, ItemState, Keychain, WriteOptions } from './types'

const LABEL = /^[a-z0-9_][a-z0-9_-]{0,63}$/

export function vaultDir(cfg: Config): string {
  return cfg.mirrorDir || cfg.stateDir + '/vault'
}


// A real folder of ours, mode 0700, never a symlink. The one copy of this check.
export async function dirOk(ctx: Ctx, dir: string, create: boolean, what = 'The folder for saved logins'): Promise<boolean> {
  const host = ctx.host
  let info = await host.lstat(dir)
  if (info === null) {
    if (!create) return false
    await host.mkdirp(dir, 0o700)
    await host.excludeFromBackup(dir)
    info = await host.lstat(dir)
    if (info === null) fail('unsupported', what + ' is not a plain folder owned by you.')
  }
  if (info.kind !== 'dir' || info.uid !== host.uid) fail('unsupported', what + ' is not a plain folder owned by you.')
  if (info.mode !== 0o700) await host.chmod(dir, 0o700)

  return true
}

export class FileKeychain extends SecurityKeychain {
  // On a Mac that chose the file store, Claude's own login item is still read and written through
  // /usr/bin/security when it answers (a session that cannot open it reads "unreachable").
  private readonly sec: SecurityKeychain | null = this.ctx.cfg.claudeKeychain ? new SecurityKeychain(this.ctx) : null
  override readonly noKeychain: boolean = !this.ctx.cfg.claudeKeychain

  private dir(): string {
    return vaultDir(this.ctx.cfg)
  }

  private split(account: string): [string, string] {
    const i = account.indexOf(':')
    const label = i < 0 ? account : account.slice(0, i)
    const piece = i < 0 ? '' : account.slice(i + 1)
    if (!LABEL.test(label) || !piece) fail('internal', 'Bad name for a saved piece.')

    return [label, piece]
  }

  private path(label: string): string {
    return `${this.dir()}/${label}.json`
  }

  private async load(label: string): Promise<Record<string, string> | null> {
    const host = this.ctx.host
    if (!(await dirOk(this.ctx, this.dir(), false))) return null
    const info = await host.lstat(this.path(label))
    if (info === null) return null
    if (info.kind !== 'file') fail('unsupported', 'A saved login file is not a plain file.')
    const text = await host.readFile(this.path(label))
    if (text === null) return null
    if (new TextEncoder().encode(text).length > MAX_SECRET_FILE) fail('unsupported', 'A saved login file could not be read.')
    let obj: unknown
    try {
      obj = JSON.parse(text)
    } catch {
      return fail('unsupported', 'A saved login file could not be read.')
    }
    const pieces = typeof obj === 'object' && obj !== null && !Array.isArray(obj) ? (obj as { pieces?: unknown }).pieces : null
    if (typeof pieces !== 'object' || pieces === null || Array.isArray(pieces)) fail('unsupported', 'A saved login file could not be read.')
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(pieces)) if (typeof v === 'string') out[k] = v

    return out
  }

  private async store(label: string, pieces: Record<string, string>): Promise<void> {
    await dirOk(this.ctx, this.dir(), true)
    if (Object.keys(pieces).length === 0) {
      await this.ctx.host.remove(this.path(label))

      return
    }
    await writeSecretFile(this.ctx, this.path(label), JSON.stringify({ version: 1, pieces }))
  }

  private async tick(): Promise<void> {
    if (this.beforeCall) await this.beforeCall()
  }

  private ours(service: string): boolean {
    return service === this.ctx.cfg.storeService
  }

  override async read(service: string, account: string): Promise<string | null> {
    await this.tick()
    if (!this.ours(service)) return this.sec ? this.sec.read(service, account) : null
    const [label, piece] = this.split(account)
    const pieces = await this.load(label)

    return pieces ? (pieces[piece] ?? null) : null
  }

  override async write(service: string, account: string, text: string, opts: WriteOptions = {}): Promise<void> {
    await this.tick()
    if (!this.ours(service)) {
      if (this.sec) return this.sec.write(service, account, text, opts)
      fail('unsupported', 'This system has no keychain.')
    }
    const [label, piece] = this.split(account)
    const pieces = (await this.load(label)) ?? {}
    pieces[piece] = text
    await this.store(label, pieces)
  }

  override async delete(service: string, account: string): Promise<void> {
    await this.tick()
    if (!this.ours(service)) return this.sec ? this.sec.delete(service, account) : undefined
    const [label, piece] = this.split(account)
    const pieces = await this.load(label)
    if (!pieces || !(piece in pieces)) return
    delete pieces[piece]
    await this.store(label, pieces)
  }

  override async itemState(service: string, account: string): Promise<ItemState> {
    if (!this.ours(service)) return this.sec ? this.sec.itemState(service, account) : 'unsupported'
    const [label, piece] = this.split(account)
    const pieces = await this.load(label)

    return pieces && piece in pieces ? 'present' : 'absent'
  }

  override async claudeItemState(): Promise<ItemState> {
    return this.sec ? this.sec.claudeItemState() : 'unsupported'
  }

  override async claudeItemRaw(): Promise<string | null> {
    return this.sec ? this.sec.claudeItemRaw() : null
  }

  override async writeClaudeItemText(text: string): Promise<void> {
    if (this.sec) return this.sec.writeClaudeItemText(text)
    fail('unsupported', 'This system has no keychain.')
  }
}

// The one place a store is built: the macOS keychain or the private file store.
export function makeKeychain(ctx: Ctx): Keychain {
  return ctx.cfg.storeKind === 'file' ? new FileKeychain(ctx) : new SecurityKeychain(ctx)
}

