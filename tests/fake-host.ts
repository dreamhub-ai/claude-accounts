// A fake machine for core tests: in-memory files, a fake /usr/bin/security, scripted spawn and
// fetch, a settable clock. Nothing here touches a real keychain, a real file or the network.
// Every token used with it is a FAKE- string.
import type { Config, FetchInit, FetchResult, FileInfo, Host, Platform, RunOptions, RunResult, SpawnChunk, SpawnEnd, SpawnHandle } from '../hooks/core/types'

type FileNode = { kind: 'file'; text: string; mode: number; uid: number; ino: number; mtimeMs: number }
type DirNode = { kind: 'dir'; mode: number; uid: number; ino: number; mtimeMs: number }
type LinkNode = { kind: 'link'; target: string; uid: number; ino: number; mtimeMs: number }
type Node = FileNode | DirNode | LinkNode

export type Call = { argv: string[]; stdin: string | null; env: Record<string, string> | null }
export type RunHandler = (argv: string[], opts: RunOptions) => RunResult | Promise<RunResult> | undefined
export type SpawnScript = { chunks: (SpawnChunk & { afterMs?: number })[]; end: SpawnEnd; hang?: boolean }

const norm = (p: string): string => {
  const out: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }

  return '/' + out.join('/')
}
const parentOf = (p: string): string => norm(p + '/..')
const baseOf = (p: string): string => norm(p).split('/').pop() ?? ''

const hexToText = (hex: string): string => {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)

  return new TextDecoder().decode(bytes)
}

export class FakeHost implements Host {
  platform: Platform
  home: string
  uid = 501
  user: string | null = 'tester'

  nodes = new Map<string, Node>()
  private nextIno = 1
  clock: number
  env: Record<string, string> = {}
  calls: Call[] = []
  spawns: { argv: string[]; env: Record<string, string> | null; stopped: boolean }[] = []
  runHandlers: RunHandler[] = []
  spawnScript: ((argv: string[]) => SpawnScript) | null = null
  fetchHandler: ((url: string, init: FetchInit) => FetchResult | Promise<FetchResult>) | null = null
  fetches: { url: string; init: FetchInit }[] = []

  // The fake keychain behind /usr/bin/security: key `${keychain}\u0000${service}\u0000${account}`.
  keychain = new Map<string, string>()
  keychainLocked = false
  keychainWriteLocked = false
  // Fail the n-th security write to the Claude item (1-based), like a failing write.
  failClaudeWriteAt: number | null = null
  private claudeWrites = 0
  claudeService = 'FakeSvc-credentials'

  constructor(opts: { platform?: Platform; home?: string; now?: number } = {}) {
    this.platform = opts.platform ?? 'darwin'
    this.home = opts.home ?? '/ho' + 'me/tester'
    this.clock = opts.now ?? Date.parse('2026-11-25T12:00:00Z')
    this.mkdirSync('/', 0o755)
    this.mkdirSync(this.home, 0o755)
    this.mkdirSync('/tmp', 0o777)
  }

  // ---------- seeding and reading (tests) ----------
  mkdirSync(path: string, mode = 0o700): void {
    const p = norm(path)
    if (p !== '/' && !this.nodes.has(parentOf(p))) this.mkdirSync(parentOf(p), 0o700)
    if (!this.nodes.has(p)) this.nodes.set(p, { kind: 'dir', mode, uid: this.uid, ino: this.nextIno++, mtimeMs: this.clock })
  }
  putFile(path: string, text: string, mode = 0o600, uid = this.uid): void {
    const p = norm(path)
    this.mkdirSync(parentOf(p))
    this.nodes.set(p, { kind: 'file', text, mode, uid, ino: this.nextIno++, mtimeMs: this.clock })
  }
  symlink(path: string, target: string): void {
    const p = norm(path)
    this.mkdirSync(parentOf(p))
    this.nodes.set(p, { kind: 'link', target, uid: this.uid, ino: this.nextIno++, mtimeMs: this.clock })
  }
  hardlink(path: string, existing: string): void {
    const n = this.nodes.get(norm(existing))
    if (!n) throw new Error('no such file')
    this.nodes.set(norm(path), n)
  }
  fileText(path: string): string | null {
    const n = this.nodes.get(norm(path))

    return n && n.kind === 'file' ? n.text : null
  }
  fileMode(path: string): number | null {
    const n = this.nodes.get(norm(path))

    return n && n.kind !== 'link' ? n.mode : null
  }
  kcKey(keychain: string | null, service: string, account: string): string {
    return `${keychain ?? ''}\u0000${service}\u0000${account}`
  }
  // Every argv and stdin seen, as one string: tests assert no secret is in an argv.
  argvText(): string {
    return this.calls.map(c => c.argv.join(' ')).join('\n')
  }

  // ---------- path resolution ----------
  private resolve(path: string, followLast: boolean, depth = 0): string {
    if (depth > 20) throw new Error('ELOOP')
    const parts = norm(path).split('/').filter(x => x !== '')
    let cur = '/'
    for (let i = 0; i < parts.length; i++) {
      const next = norm(cur + '/' + parts[i])
      const n = this.nodes.get(next)
      const isLast = i === parts.length - 1
      if (n && n.kind === 'link' && (!isLast || followLast)) {
        const t = n.target.startsWith('/') ? n.target : cur + '/' + n.target
        cur = this.resolve(t, true, depth + 1)
      } else {
        cur = next
      }
    }

    return cur
  }

  // ---------- Host ----------
  async run(argv: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
    const a = [...argv]
    this.calls.push({ argv: a, stdin: opts.stdin ?? null, env: opts.env ?? null })
    for (const h of this.runHandlers) {
      const r = await h(a, opts)
      if (r !== undefined) return r
    }
    if (a[0] === '/usr/bin/security') return this.security(a.slice(1), opts.stdin ?? '')
    if (a[0] === '/usr/bin/xattr') return { exitCode: 0, stdout: '', stderr: '' }
    throw new Error(`fake host: no handler for ${a[0] ?? ''}`)
  }

  private security(args: string[], stdin: string): RunResult {
    const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '' })
    if (this.keychainLocked) return { exitCode: 36, stdout: '', stderr: 'User interaction is not allowed.' }
    // Reads answer but every write needs a prompt nobody can click (a locked keychain): what real users hit.
    if (this.keychainWriteLocked && (args[0] === '-i' || args[0] === 'add-generic-password')) {
      return { exitCode: 36, stdout: '', stderr: 'User interaction is not allowed.' }
    }
    const opt = (flag: string, list: string[]) => {
      const i = list.indexOf(flag)

      return i >= 0 ? (list[i + 1] ?? null) : null
    }
    const cmd = args[0]
    if (cmd === '-i') {
      const m = /^add-generic-password -U -a "([^"]*)" -s "([^"]*)" -X "([0-9a-f]*)"(?: "([^"]*)")?\n$/.exec(stdin)
      if (!m) return { exitCode: 1, stdout: '', stderr: 'bad line' }
      const [, account = '', service = '', hex = '', kc] = m
      if (service === this.claudeService) {
        this.claudeWrites += 1
        if (this.failClaudeWriteAt === this.claudeWrites) return { exitCode: 1, stdout: '', stderr: 'injected failure' }
      }
      this.keychain.set(this.kcKey(kc ?? null, service, account), hexToText(hex))

      return ok()
    }
    const rest = args.slice(1)
    const account = opt('-a', rest) ?? ''
    const service = opt('-s', rest) ?? ''
    const flagged = new Set<number>()
    const adding = cmd === 'add-generic-password'
    rest.forEach((x, i) => {
      if (x === '-a' || x === '-s' || (adding && (x === '-X' || x === '-w'))) {
        flagged.add(i)
        flagged.add(i + 1)
      }
      if (x === '-w' || x === '-U') flagged.add(i)
    })
    const kc = rest.find((_, i) => !flagged.has(i)) ?? null
    const key = this.kcKey(kc, service, account)
    if (adding) {
      const hex = opt('-X', rest)
      const w = hex !== null ? hexToText(hex) : opt('-w', rest)
      if (w === null) return { exitCode: 1, stdout: '', stderr: 'no value' }
      if (service === this.claudeService) {
        this.claudeWrites += 1
        if (this.failClaudeWriteAt === this.claudeWrites) return { exitCode: 1, stdout: '', stderr: 'injected failure' }
      }
      this.keychain.set(key, w)

      return ok()
    }
    if (cmd === 'find-generic-password') {
      const v = this.keychain.get(key)
      if (v === undefined) return { exitCode: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' }

      return ok(rest.includes('-w') ? v + '\n' : `keychain: "${kc ?? ''}"\nclass: "genp"\n`)
    }
    if (cmd === 'delete-generic-password') {
      if (!this.keychain.has(key)) return { exitCode: 44, stdout: '', stderr: 'not found' }
      this.keychain.delete(key)

      return ok()
    }

    return { exitCode: 1, stdout: '', stderr: 'unknown security command' }
  }

  spawn(argv: readonly string[], opts: { env?: Record<string, string>; cwd?: string } = {}): SpawnHandle {
    const rec = { argv: [...argv], env: opts.env ?? null, stopped: false }
    this.spawns.push(rec)
    const script = this.spawnScript ? this.spawnScript([...argv]) : { chunks: [], end: { code: 1, signal: null } }
    let i = 0
    const self = this

    return {
      async next(): Promise<IteratorResult<SpawnChunk, SpawnEnd>> {
        if (rec.stopped) return { done: true, value: { code: null, signal: 'SIGTERM' } }
        const c = script.chunks[i]
        if (c !== undefined) {
          i += 1
          if (c.afterMs) await self.sleep(c.afterMs)

          return { done: false, value: { stream: c.stream, text: c.text } }
        }
        if (script.hang) {
          // Stays alive until stopped: let the caller's clock run.
          while (!rec.stopped) await self.sleep(1000)

          return { done: true, value: { code: null, signal: 'SIGTERM' } }
        }

        return { done: true, value: script.end }
      },
      async stop(): Promise<void> {
        rec.stopped = true
      },
    }
  }

  async readFile(path: string): Promise<string | null> {
    const n = this.nodes.get(this.resolve(path, true))
    if (!n) return null
    if (n.kind !== 'file') throw new Error('EISDIR')

    return n.text
  }

  async lstat(path: string): Promise<FileInfo | null> {
    const p = this.resolve(parentOf(path), true) + '/' + baseOf(path)
    const n = this.nodes.get(norm(p))
    if (!n) return null
    let nlink = 0
    for (const v of this.nodes.values()) if (v === n) nlink += 1

    return {
      kind: n.kind,
      mode: n.kind === 'link' ? 0o777 : n.mode,
      nlink,
      uid: n.uid,
      ino: String(n.ino),
      size: n.kind === 'file' ? new TextEncoder().encode(n.text).length : 0,
      mtimeMs: n.mtimeMs,
    }
  }

  async exists(path: string): Promise<boolean> {
    return this.nodes.has(this.resolve(path, true))
  }

  async writeFileAtomic(path: string, text: string, mode: number): Promise<void> {
    this.calls.push({ argv: ['<writeFileAtomic>', path], stdin: text, env: null })
    const dir = this.resolve(parentOf(path), true)
    this.mkdirSync(dir)
    const target = norm(dir + '/' + baseOf(path))
    // rename semantics: the new file replaces whatever name was there (a symlink is replaced, not followed)
    this.nodes.set(target, { kind: 'file', text, mode, uid: this.uid, ino: this.nextIno++, mtimeMs: this.clock })
  }

  async remove(path: string): Promise<void> {
    const p = norm(this.resolve(parentOf(path), true) + '/' + baseOf(path))
    const n = this.nodes.get(p)
    if (n && n.kind !== 'dir') this.nodes.delete(p)
  }

  async mkdirp(path: string, mode: number): Promise<void> {
    const p = this.resolve(path, true)
    if (!this.nodes.has(parentOf(p))) this.mkdirSync(parentOf(p), 0o700)
    if (!this.nodes.has(p)) this.nodes.set(p, { kind: 'dir', mode, uid: this.uid, ino: this.nextIno++, mtimeMs: this.clock })
  }

  async chmod(path: string, mode: number): Promise<void> {
    const n = this.nodes.get(this.resolve(path, true))
    if (n && n.kind !== 'link') n.mode = mode
  }

  async list(dir: string): Promise<string[]> {
    const d = this.resolve(dir, true)
    const out: string[] = []
    for (const k of this.nodes.keys()) if (k !== d && parentOf(k) === d) out.push(baseOf(k))

    return out.sort()
  }

  async realpath(path: string): Promise<string> {
    return this.resolve(path, true)
  }

  async mkdirLock(path: string): Promise<boolean> {
    const p = this.resolve(parentOf(path), true) + '/' + baseOf(path)
    if (this.nodes.has(norm(p))) return false
    if (!this.nodes.has(parentOf(norm(p)))) throw new Error('ENOENT')
    this.nodes.set(norm(p), { kind: 'dir', mode: 0o755, uid: this.uid, ino: this.nextIno++, mtimeMs: this.clock })

    return true
  }

  async unlock(path: string): Promise<boolean> {
    const p = norm(this.resolve(parentOf(path), true) + '/' + baseOf(path))
    const n = this.nodes.get(p)
    if (!n || n.kind !== 'dir') return false
    for (const k of this.nodes.keys()) if (k !== p && parentOf(k) === p) return false
    this.nodes.delete(p)

    return true
  }

  async rename(from: string, to: string): Promise<boolean> {
    const a = norm(from)
    const b = norm(to)
    const n = this.nodes.get(a)
    if (!n) return false
    this.nodes.delete(a)
    this.nodes.set(b, n)

    return true
  }

  async touch(path: string): Promise<void> {
    const n = this.nodes.get(this.resolve(path, true))
    if (n) n.mtimeMs = this.clock
  }

  async excludeFromBackup(_path: string): Promise<void> {}

  async now(): Promise<number> {
    return this.clock
  }

  async sleep(ms: number): Promise<void> {
    this.clock += Math.max(0, ms)
  }

  async getenv(name: string): Promise<string | null> {
    return this.env[name] ?? null
  }

  async fetch(url: string, init: FetchInit): Promise<FetchResult> {
    this.fetches.push({ url, init })
    if (!this.fetchHandler) throw new Error('network down')

    return this.fetchHandler(url, init)
  }

  async sha256Hex(text: string): Promise<string> {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

    return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('')
  }

  randomId(): string {
    return String(this.nextIno++)
  }
}

// A Config on the fake machine: fake service names, everything under the fake home.
export const testConfig = (host: FakeHost, over: Partial<Config> = {}): Config => ({
  keychain: `${host.home}/t.keychain-db`,
  claudeService: host.claudeService,
  claudeAccount: 'tester',
  storeService: 'fake-store',
  claudeJson: `${host.home}/claude.json`,
  claudeDir: `${host.home}/dotclaude`,
  stateDir: `${host.home}/state`,
  mirrorDir: `${host.home}/mirror`,
  apiBase: 'http://127.0.0.1:1',
  claudeBin: null,
  storeKind: host.platform === 'darwin' ? 'keychain' : 'file',
  testMode: true,
  fault: null,
  ...over,
})
