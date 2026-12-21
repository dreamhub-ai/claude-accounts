// The one real Host, over $.process / $.fs / $.http / $.clock. A thin mapping: every command is
// a fixed program with argv; values never go inside a shell string. Secrets go on stdin, except
// the one oversized-item keychain write described in core/keychain.ts.
import type { EngineInterface } from 'claude-code'

import type { FetchInit, FetchResult, FileInfo, Host, Platform, RunOptions, RunResult, SpawnChunk, SpawnEnd, SpawnHandle } from './types'

const dirnameOf = (p: string): string => p.slice(0, Math.max(1, p.lastIndexOf('/')))
const basenameOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
// Fixed system calls whose error text is read run with the C locale: GNU tools translate it.
const inC = (argv: string[]): string[] => ['/usr/bin/env', 'LC_ALL=C', ...argv]
const FETCH_TIMEOUT_MS = 15000
const quiet = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null)

export async function makeHost($: EngineInterface): Promise<Host> {
  let demoDir: string | undefined // set below, once the environment is read
  const run = async (argv: readonly string[], opts: RunOptions = {}): Promise<RunResult> => {
    // Demo mode never talks to the keychain, the login helper or the real Claude.
    if (demoDir !== undefined && (argv[0] === '/usr/bin/security' || /(^|\/)(claude|script)$/.test(argv[0] ?? ''))) throw new Error('not available')
    const r = await $.process.run([...argv], { stdin: opts.stdin, env: opts.env, timeoutMs: opts.timeoutMs, cwd: opts.cwd })

    return { exitCode: r.exitCode ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }
  const ok = async (argv: string[]): Promise<boolean> => {
    try {
      return (await run(argv)).exitCode === 0
    } catch {
      return false
    }
  }
  const out = async (argv: string[]): Promise<string | null> => {
    try {
      const r = await run(argv)

      return r.exitCode === 0 ? r.stdout.replace(/\n$/, '') : null
    } catch {
      return null
    }
  }

  let platform: Platform = 'other'
  if ((await $.fs.exists('/usr/bin/security')) && (await $.fs.exists('/System/Library'))) platform = 'darwin'
  else if (await $.fs.exists('/proc/version')) platform = 'linux'
  // Demo mode: CLAUDE_ACCOUNTS_DEMO=<absolute folder> swaps the home for a folder of mock data.
  const demoRaw = ((await out(['/usr/bin/printenv', 'CLAUDE_ACCOUNTS_DEMO'])) ?? '').replace(/\/+$/, '')
  demoDir = /^\/[A-Za-z0-9._\/-]+$/.test(demoRaw) ? demoRaw : undefined
  const home = demoDir ?? ((await out(['/usr/bin/printenv', 'HOME'])) ?? '').replace(/\/+$/, '')
  const userRaw = await out(['/usr/bin/printenv', 'USER'])
  const user = userRaw !== null && /^[a-zA-Z0-9._-]+$/.test(userRaw) ? userRaw : null
  const uid = Number((await out(['/usr/bin/id', '-u'])) ?? '0')

  const mkdirp = async (path: string, mode: number): Promise<void> => {
    if (await $.fs.exists(path)) return
    const parent = dirnameOf(path)
    if (parent !== path && !(await $.fs.exists(parent))) await run(['/bin/mkdir', '-p', '-m', '700', '--', parent])
    const r = await run(['/bin/mkdir', '-m', mode.toString(8), '--', path])
    if (r.exitCode !== 0 && !(await $.fs.exists(path))) throw new Error('mkdir failed')
  }

  const lstat = async (path: string): Promise<FileInfo | null> => {
    const argv =
      platform === 'darwin'
        ? ['/usr/bin/stat', '-f', '%HT|%Lp|%l|%u|%i|%z|%Fm', '--', path]
        : ['/usr/bin/stat', '-c', '%F|%a|%h|%u|%i|%s|%.3Y', '--', path]
    const r = await run(inC(argv))
    if (r.exitCode !== 0) {
      if (/No such file|not a directory/i.test(r.stderr)) return null
      throw new Error('stat failed')
    }
    const [type = '', mode = '0', nlink = '1', uidS = '0', ino = '', size = '0', mtime = '0'] = r.stdout.trim().split('|')
    const t = type.toLowerCase()
    const kind: FileInfo['kind'] = t.includes('symbolic') ? 'link' : t.includes('directory') ? 'dir' : t.includes('regular') ? 'file' : 'other'

    return { kind, mode: parseInt(mode, 8), nlink: Number(nlink), uid: Number(uidS), ino, size: Number(size), mtimeMs: Math.round(Number(mtime) * 1000) }
  }

  const realpath = async (path: string): Promise<string> => {
    const dirReal = async (d: string): Promise<string> => (await out(['/bin/sh', '-c', 'cd -P -- "$1" && pwd -P', 'sh', d])) ?? d
    const info = await lstat(path).catch(() => null)
    if (info !== null && info.kind === 'dir') return dirReal(path)
    let target = path
    // One level of final symlink is enough for ~/.claude.json.
    if (info !== null && info.kind === 'link') {
      const l = await out(['/usr/bin/readlink', '--', path])
      if (l) target = l.startsWith('/') ? l : dirnameOf(path) + '/' + l
    }

    return (await dirReal(dirnameOf(target))).replace(/\/$/, '') + '/' + basenameOf(target)
  }

  return {
    platform,
    home,
    demoDir,
    uid,
    user,
    run,
    spawn(argv, opts = {}): SpawnHandle {
      if (demoDir !== undefined) throw new Error('not available')
      const stream = $.process.spawn({ argv: [...argv], env: opts.env, cwd: opts.cwd })

      return {
        next: () => stream.next() as Promise<IteratorResult<SpawnChunk, SpawnEnd>>,
        stop: async () => {
          try {
            await stream.return({ code: null, signal: null })
          } catch {
            // already ended
          }
        },
      }
    },
    async readFile(path) {
      try {
        return await $.fs.read(path)
      } catch (e) {
        if (e instanceof Error && e.message.endsWith('ENOENT')) return null
        throw e
      }
    },
    lstat,
    exists: path => $.fs.exists(path),
    async writeFileAtomic(path, text, mode) {
      const dir = dirnameOf(path)
      await mkdirp(dir, 0o700)
      const tmp = `${dir}/.${basenameOf(path)}.accounts-tmp-${crypto.randomUUID()}`
      // umask 077 + set -C: the temp file is created exclusively, so a planted file or symlink fails the write.
      const r = await run(['/bin/sh', '-c', 'umask 077; set -C; cat > "$1" && /bin/chmod "$2" "$1" && { [ "$4" = 1 ] && /bin/sync; :; } && /bin/mv -f "$1" "$3"', 'sh', tmp, mode.toString(8), path, (mode & 0o077) === 0 ? '1' : '0'], { stdin: text })
      if (r.exitCode !== 0) {
        await run(['/bin/rm', '-f', '--', tmp]).catch(() => undefined)
        throw new Error('write failed')
      }
    },
    async remove(path) {
      await run(['/bin/rm', '-f', '--', path])
    },
    mkdirp,
    async chmod(path, mode) {
      await run(['/bin/chmod', mode.toString(8), '--', path])
    },
    async list(dir) {
      try {
        return (await $.fs.list(dir)).map(e => (typeof e === 'string' ? e : e.name))
      } catch {
        return []
      }
    },
    realpath,
    async mkdirLock(path) {
      const r = await run(inC(['/bin/mkdir', '--', path]))
      if (r.exitCode === 0) return true
      if (/File exists/i.test(r.stderr) || (await $.fs.exists(path))) return false
      throw new Error('mkdir lock failed')
    },
    async unlock(path) {
      return ok(['/bin/rmdir', '--', path])
    },
    rename: (from, to) => ok(['/bin/mv', '-n', '--', from, to]),
    async touch(path) {
      await quiet(run(['/usr/bin/touch', '--', path]))
    },
    async excludeFromBackup(path) {
      if (platform !== 'darwin') return
      await quiet(run(['/usr/bin/xattr', '-w', 'com.apple.metadata:com_apple_backup_excludeItem', 'com.apple.backupd', path]))
    },
    now: async () => $.clock.now(),
    sleep: ms => $.clock.sleep(ms),
    getenv: async name => {
      try {
        const r = await run(['/usr/bin/printenv', name])

        return r.exitCode === 0 ? r.stdout.replace(/\n$/, '') : null
      } catch {
        return null
      }
    },
    async fetch(url: string, init: FetchInit): Promise<FetchResult> {
    if (demoDir !== undefined) throw new Error('no network')
      // $.http.fetch has no timeout option: race it against the clock so a stalled request ends.
      const ms = init.timeoutMs ?? FETCH_TIMEOUT_MS
      const res = await Promise.race([
        $.http.fetch(url, { method: init.method, headers: init.headers, body: init.body }),
        $.clock.sleep(ms).then((): never => {
          throw new Error('request timed out')
        }),
      ])
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v)

      return { status: res.status, headers }
    },
    async sha256Hex(text) {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

      return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('')
    },
    randomId: () => crypto.randomUUID(),
  }
}
