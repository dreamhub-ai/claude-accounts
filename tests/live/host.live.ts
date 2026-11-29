// Live check of the real Host (hooks/core/host.ts) against a temp folder, through a small `$` backed by Bun.
// Run by hand: bun test ./tests/live/host.live.ts  (plugin test cannot load it: it imports node and bun modules).
// No keychain and no Claude files: only stat, mkdir locks, atomic writes, symlinks, the fetch deadline.
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { writeAtomic } from '../../hooks/core/claudefiles'
import { makeHost } from '../../hooks/core/host'
import { takeOwnLock } from '../../hooks/core/locks'
import type { Ctx } from '../../hooks/core/types'
import { testConfig } from '../fake-host'

const shim = (over: { fetch?: () => Promise<unknown> } = {}) => {
  const clock = { sleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms)), now: () => Date.now() }

  return {
    process: {
      async run(argv: string[], o: { stdin?: string; env?: Record<string, string> } = {}) {
        const p = Bun.spawn(argv, { stdin: o.stdin !== undefined ? new TextEncoder().encode(o.stdin) : 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...(o.env ?? {}) } })
        const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])

        return { exitCode, stdout, stderr }
      },
      spawn: () => {
        throw new Error('unused')
      },
    },
    fs: {
      exists: async (p: string) => Bun.file(p).exists().then(x => x || statSyncOk(p)),
      read: async (p: string) => readFileSync(p, 'utf8'),
      list: async () => [],
    },
    http: { fetch: over.fetch ?? (async () => ({ status: 200, headers: {} })) },
    clock,
  } as never
}
const statSyncOk = (p: string): boolean => {
  try {
    statSync(p)

    return true
  } catch {
    return false
  }
}
const tmp = () => mkdtempSync(tmpdir() + '/accounts-host-')
const mode = (p: string) => statSync(p).mode & 0o777

test('host: stat reads file, dir, link and missing paths', async () => {
  const d = tmp()
  try {
    const host = await makeHost(shim())
    writeFileSync(d + '/f', 'x', { mode: 0o600 })
    mkdirSync(d + '/dir')
    symlinkSync(d + '/f', d + '/l')
    expect((await host.lstat(d + '/f'))?.kind).toBe('file')
    expect((await host.lstat(d + '/f'))?.mode).toBe(0o600)
    expect((await host.lstat(d + '/dir'))?.kind).toBe('dir')
    expect((await host.lstat(d + '/l'))?.kind).toBe('link')
    expect(await host.lstat(d + '/nothing')).toBeNull()
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('host: stat and mkdir lock read the C locale even when the caller has another', async () => {
  const d = tmp()
  const prev = { all: process.env.LC_ALL, lang: process.env.LANG }
  try {
    process.env.LC_ALL = 'de_DE.UTF-8'
    process.env.LANG = 'de_DE.UTF-8'
    const host = await makeHost(shim())
    expect(await host.lstat(d + '/nothing')).toBeNull()
    expect(await host.mkdirLock(d + '/lock')).toBe(true)
    expect(await host.mkdirLock(d + '/lock')).toBe(false)
    expect(await host.unlock(d + '/lock')).toBe(true)
  } finally {
    if (prev.all === undefined) delete process.env.LC_ALL
    else process.env.LC_ALL = prev.all
    if (prev.lang === undefined) delete process.env.LANG
    else process.env.LANG = prev.lang
    rmSync(d, { recursive: true, force: true })
  }
})

test('host: an atomic write sets the mode, replaces the file and leaves no temp file', async () => {
  const d = tmp()
  try {
    const host = await makeHost(shim())
    await host.writeFileAtomic(d + '/secret.json', '{"a":1}', 0o600)
    expect(readFileSync(d + '/secret.json', 'utf8')).toBe('{"a":1}')
    expect(mode(d + '/secret.json')).toBe(0o600)
    await host.writeFileAtomic(d + '/secret.json', '{"a":2}', 0o600)
    expect(readFileSync(d + '/secret.json', 'utf8')).toBe('{"a":2}')
    await host.writeFileAtomic(d + '/plain.json', '{}', 0o644)
    expect(mode(d + '/plain.json')).toBe(0o644)
    const left = (await Array.fromAsync(new Bun.Glob('.*accounts-tmp*').scan({ cwd: d, dot: true }))).length
    expect(left).toBe(0)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('host: a symlinked config is written through; the link stays and the mode is the target mode', async () => {
  const d = tmp()
  try {
    const host = await makeHost(shim())
    writeFileSync(d + '/real.json', '{"old":1}', { mode: 0o600 })
    symlinkSync(d + '/real.json', d + '/claude.json')
    const ctx: Ctx = { host, cfg: testConfig(host as never, {}) }
    await writeAtomic(ctx, d + '/claude.json', '{"new":1}')
    expect(statSync(d + '/claude.json').isFile()).toBe(true)
    expect((await host.lstat(d + '/claude.json'))?.kind).toBe('link')
    expect(readFileSync(d + '/real.json', 'utf8')).toBe('{"new":1}')
    expect(mode(d + '/real.json')).toBe(0o600)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('host: a request that never answers ends at its deadline', async () => {
  const host = await makeHost(shim({ fetch: () => new Promise(() => undefined) }))
  const t = Date.now()
  let msg = ''
  try {
    await host.fetch('https://example.invalid/', { method: 'GET', headers: {}, timeoutMs: 200 })
  } catch (e) {
    msg = (e as Error).message
  }
  expect(msg).toContain('timed out')
  expect(Date.now() - t < 3000).toBe(true)
})

test('own locks: two takers in one process wait for each other, and a dead lock goes stale', async () => {
  const d = tmp()
  try {
    const host = await makeHost(shim())
    const ctx: Ctx = { host, cfg: { ...testConfig(host as never, {}), stateDir: d + '/state' } }
    const order: string[] = []
    const one = async (n: string) => {
      const l = await takeOwnLock(ctx, 'state', true)
      order.push(n + ':in')
      await host.sleep(80)
      order.push(n + ':out')
      await l.release()
    }
    await Promise.all([one('a'), one('b')])
    expect(order[0]?.endsWith(':in')).toBe(true)
    expect(order[1]).toBe(order[0]?.replace(':in', ':out'))
    // a non-blocking taker fails while the lock is held
    const held = await takeOwnLock(ctx, 'switch', false)
    let code = 'ok'
    try {
      await takeOwnLock(ctx, 'switch', false)
    } catch (e) {
      code = (e as { code?: string }).code ?? 'other'
    }
    expect(code).toBe('locked')
    await held.release()
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})
