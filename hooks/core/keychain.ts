// The macOS keychain over /usr/bin/security. Secrets reach it on stdin (`security -i`), and the
// line is length-checked before any process starts. One exception, the same one Claude Code makes:
// the Claude Code login item (and the undo copy of it a switch keeps) can be over the `-i` line
// limit when it holds connector logins. Those two writes then pass the value in argv, as hex.
// Every other write stays on stdin and is refused when it does not fit.
import { fail } from './errors'
import { SECURITY_BIN, diag, isLockedAnswer } from './config'
import type { Ctx, ItemState, Json, Keychain, WriteOptions } from './types'

export const LINE_LIMIT = 4032
// The longest hex value passed in argv, well under the 1 MiB argument space of macOS.
export const ARGV_HEX_LIMIT = 512 * 1024
export const LOCKED_MSG = 'Your saved accounts are in the Mac keychain, and Claude Accounts cannot open it right now. Nothing was changed.'

const utf8Len = (s: string): number => new TextEncoder().encode(s).length

// Printable ASCII kept; everything else as \uXXXX (lowercase), astral as a surrogate pair.
export function escapeAscii(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0x20 && c <= 0x7e) out += text[i]
    else out += '\\u' + c.toString(16).padStart(4, '0')
  }

  return out
}

const toHex = (text: string): string => Array.from(new TextEncoder().encode(text), b => b.toString(16).padStart(2, '0')).join('')

export function buildAddLine(account: string, service: string, text: string, keychain: string | null): string {
  let line = `add-generic-password -U -a "${account}" -s "${service}" -X "${toHex(escapeAscii(text))}"`
  if (keychain) line += ` "${keychain}"`

  return line + '\n'
}

// The argv form of buildAddLine, for a value over the `-i` line limit. Same encoding.
export function buildAddArgv(account: string, service: string, text: string, keychain: string | null): string[] {
  const argv = ['add-generic-password', '-U', '-a', account, '-s', service, '-X', toHex(escapeAscii(text))]

  return keychain ? [...argv, keychain] : argv
}

// Whether a write with argvOverLimit can store the value: on the stdin line, or else in argv.
export function fitsKeychain(account: string, service: string, text: string, keychain: string | null): boolean {
  return utf8Len(buildAddLine(account, service, text, keychain)) <= LINE_LIMIT || toHex(escapeAscii(text)).length <= ARGV_HEX_LIMIT
}

function classify(stderr: string): string {
  const s = (stderr || '').toLowerCase()
  if (s.includes('interaction')) return 'interaction_not_allowed'
  if (s.includes('lock')) return 'locked'

  return 'other'
}

const isJson = (s: string): boolean => {
  try {
    JSON.parse(s)

    return true
  } catch {
    return false
  }
}

export class SecurityKeychain implements Keychain {
  readonly noKeychain: boolean = false
  beforeCall: (() => Promise<void>) | null = null

  constructor(protected ctx: Ctx) {}

  private async runSec(args: string[], stdin?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (this.beforeCall) await this.beforeCall()
    const cfg = this.ctx.cfg
    if (cfg.testMode && cfg.fault === 'kc_locked') return { exitCode: 36, stdout: '', stderr: 'interaction' }
    try {
      const r = await this.ctx.host.run([SECURITY_BIN, ...args], { stdin, timeoutMs: 10000 })
      if (r.exitCode !== 0 && r.exitCode !== 44) diag(`security ${args[0] === '-i' ? 'add-generic-password' : args[0]} exit ${r.exitCode}: ${(r.stderr || '').trim()}`)
      // "User interaction is not allowed" is the same answer as exit 36: nobody can click a prompt here.
      if (r.exitCode !== 36 && r.exitCode !== 0 && r.exitCode !== 44 && isLockedAnswer(r.exitCode, r.stderr)) return { ...r, exitCode: 36 }

      return r
    } catch {
      return fail('keychain_error', 'The keychain did not answer. Try again in a moment.')
    }
  }

  private withKc(args: string[]): string[] {
    return this.ctx.cfg.keychain ? [...args, this.ctx.cfg.keychain] : args
  }

  async read(service: string, account: string): Promise<string | null> {
    const r = await this.runSec(this.withKc(['find-generic-password', '-a', account, '-s', service, '-w']))
    if (r.exitCode === 0) {
      let out = r.stdout
      if (out.endsWith('\n')) out = out.slice(0, -1)
      if (!isJson(out) && out.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(out || 'z')) {
        try {
          const bytes = new Uint8Array(out.length / 2)
          for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(out.slice(i * 2, i * 2 + 2), 16)
          const decoded = new TextDecoder().decode(bytes)
          if (!decoded.includes('\uFFFD')) out = decoded // invalid UTF-8: keep the text as it came
        } catch {
          // keep the text as it came
        }
      }

      return out
    }
    if (r.exitCode === 44) return null
    if (r.exitCode === 36) return fail('keychain_locked', LOCKED_MSG)

    return fail('keychain_error', 'The keychain could not be read (' + classify(r.stderr) + ').')
  }

  async write(service: string, account: string, value: string, opts: WriteOptions = {}): Promise<void> {
    // The Claude Code login item and its undo copy can be pretty-printed. In valid JSON a literal tab,
    // newline or carriage return can only be whitespace between values, and escapeAscii would turn it
    // into \u00XX outside any string. Write it as a space instead, so the item stays the same valid JSON.
    const text = opts.argvOverLimit && isJson(value) ? value.replace(/[\t\n\r]/g, ' ') : value
    const keychain = this.ctx.cfg.keychain
    const line = buildAddLine(account, service, text, keychain)
    let r: { exitCode: number; stdout: string; stderr: string }
    if (utf8Len(line) <= LINE_LIMIT) {
      r = await this.runSec(['-i'], line)
    } else {
      if (!opts.argvOverLimit || !fitsKeychain(account, service, text, keychain)) fail('too_long', 'The value is too long to write safely to the keychain.')
      diag('a keychain item is over the security -i line limit; writing it in argv')
      r = await this.runSec(buildAddArgv(account, service, text, keychain))
    }
    if (r.exitCode === 36) fail('keychain_locked', LOCKED_MSG)
    if (r.exitCode !== 0) fail('keychain_error', 'The keychain could not be written (' + classify(r.stderr) + ').')
  }

  async delete(service: string, account: string): Promise<void> {
    const r = await this.runSec(this.withKc(['delete-generic-password', '-a', account, '-s', service]))
    if (r.exitCode === 36) fail('keychain_locked', LOCKED_MSG)
    if (r.exitCode !== 0 && r.exitCode !== 44) fail('keychain_error', 'The keychain could not be changed (' + classify(r.stderr) + ').')
  }

  // Attribute-only lookup (no -w): no secret leaves the keychain process.
  async itemState(service: string, account: string): Promise<ItemState> {
    const r = await this.runSec(this.withKc(['find-generic-password', '-a', account, '-s', service]))
    if (r.exitCode === 0) return 'present'
    if (r.exitCode === 44) return 'absent'
    if (r.exitCode === 36) return 'unreachable'

    return 'unknown'
  }

  claudeItemState(): Promise<ItemState> {
    return this.itemState(this.ctx.cfg.claudeService, this.ctx.cfg.claudeAccount)
  }

  claudeItemRaw(): Promise<string | null> {
    return this.read(this.ctx.cfg.claudeService, this.ctx.cfg.claudeAccount)
  }

  writeClaudeItemText(text: string): Promise<void> {
    return this.write(this.ctx.cfg.claudeService, this.ctx.cfg.claudeAccount, text, { argvOverLimit: true })
  }

  protected acct(label: string, piece: string): string {
    return `${label}:${piece}`
  }

  pieceReadRaw(label: string, piece: string): Promise<string | null> {
    return this.read(this.ctx.cfg.storeService, this.acct(label, piece))
  }

  pieceWriteRaw(label: string, piece: string, text: string): Promise<void> {
    return this.write(this.ctx.cfg.storeService, this.acct(label, piece), text)
  }

  async pieceRead(label: string, piece: string): Promise<Json | null> {
    const raw = await this.pieceReadRaw(label, piece)
    if (raw === null) return null
    try {
      return JSON.parse(raw) as Json
    } catch {
      return null
    }
  }

  pieceWrite(label: string, piece: string, value: Json): Promise<void> {
    return this.pieceWriteRaw(label, piece, JSON.stringify(value))
  }

  pieceDelete(label: string, piece: string): Promise<void> {
    return this.delete(this.ctx.cfg.storeService, this.acct(label, piece))
  }
}

