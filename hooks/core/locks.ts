// Directory locks. A folder made with mkdir is the lock: atomic, and Claude Code's own locks
// are the same kind, so this is how a switch waits for a running Claude Code. Our own mutexes
// (state, switch) are folders too (v1 used flock files; those old files are left alone).
import { fail } from './errors'
import type { ClaudeLocks, Ctx, Host, OwnLock } from './types'

export const LOCK_TIMEOUT_MS = 10000
const OWN_WAIT_MS = 5000

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

export class DirLock {
  held = false
  private ino: string | null = null

  constructor(private ctx: Ctx, readonly path: string, private staleMs: number) {}

  // Remove a stale lock without removing a live lock that replaced it:
  // rename first (atomic), after checking the same folder is still there.
  private async breakStale(): Promise<void> {
    const host = this.ctx.host
    const first = await host.lstat(this.path)
    if (first === null) return
    if ((await host.now()) - first.mtimeMs <= this.staleMs + 5000) return
    const again = await host.lstat(this.path)
    if (again === null || again.ino !== first.ino || again.mtimeMs !== first.mtimeMs) return
    const aside = `${this.path}.stale-${host.randomId()}`
    if (!(await host.rename(this.path, aside))) return
    await host.unlock(aside)
  }

  // One try: true when this call took the lock. A failed try also breaks a stale lock.
  async tryAcquire(): Promise<boolean> {
    const host = this.ctx.host
    let made: boolean
    try {
      made = await host.mkdirLock(this.path)
    } catch {
      return fail('locked', 'Could not take lock ' + base(this.path) + '.')
    }
    if (made) {
      this.held = true
      this.ino = (await host.lstat(this.path))?.ino ?? null

      return true
    }
    await this.breakStale()

    return false
  }

  // deadlineMs: an absolute time on host.now()'s clock.
  async acquire(deadlineMs: number): Promise<void> {
    const host = this.ctx.host
    for (;;) {
      if (await this.tryAcquire()) return
      if ((await host.now()) >= deadlineMs) fail('locked', 'Claude Code is busy (lock ' + base(this.path) + '). Try again in a moment.')
      await host.sleep(100 + Math.random() * 150)
    }
  }

  async touch(): Promise<void> {
    try {
      await this.ctx.host.touch(this.path)
    } catch {
      // a touch that fails changes nothing
    }
  }

  async release(): Promise<void> {
    if (!this.held) return
    this.held = false
    try {
      // Only remove the folder this lock made.
      const info = await this.ctx.host.lstat(this.path)
      if (this.ino === null || (info !== null && info.ino === this.ino)) await this.ctx.host.unlock(this.path)
    } catch {
      // nothing to do
    }
  }
}

// The locks Claude Code takes. Always taken in this order, released in reverse:
// refresh locks (main, design, cloud sessions, hybrid), config dir, storage write, config file.
export async function takeClaudeLocks(ctx: Ctx, timeoutMs: number = LOCK_TIMEOUT_MS): Promise<ClaudeLocks> {
  const { host, cfg } = ctx
  const d = cfg.claudeDir
  await host.mkdirp(d, 0o700)
  const locks = [
    new DirLock(ctx, `${d}/.oauth_refresh.lock`, 60000),
    new DirLock(ctx, `${d}/.design_oauth_refresh.lock`, 60000),
    new DirLock(ctx, `${d}/.cloud_sessions_oauth_refresh.lock`, 60000),
    new DirLock(ctx, `${d}/.hybrid_oauth_refresh.lock`, 60000),
    new DirLock(ctx, (await host.realpath(d)) + '.lock', 60000),
    new DirLock(ctx, `${d}/.storage-write.lock`, 15000),
    new DirLock(ctx, (await host.realpath(cfg.claudeJson)) + '.lock', 10000),
  ]
  const releaseAll = async (): Promise<void> => {
    for (const lk of [...locks].reverse()) await lk.release()
  }
  const deadline = (await host.now()) + timeoutMs
  try {
    for (const lk of locks) await lk.acquire(deadline)
  } catch (e) {
    await releaseAll()
    throw e
  }

  return {
    touchAll: async () => {
      for (const lk of locks) if (lk.held) await lk.touch()
      for (const lk of ownHeld.get(host) ?? []) if (lk.held) await lk.touch()
    },
    release: releaseAll,
  }
}

export async function withClaudeLocks<T>(ctx: Ctx, fn: (locks: ClaudeLocks) => Promise<T>, timeoutMs?: number): Promise<T> {
  const locks = await takeClaudeLocks(ctx, timeoutMs)
  try {
    return await fn(locks)
  } finally {
    await locks.release()
  }
}

// One in-process flag per lock and host: two calls in the same mod process wait for each other
// instead of failing on the folder.
const busy = new WeakMap<Host, Set<string>>()

// A killed process leaves its lock folder behind (the OS cannot release it as it did a flock), so the
// stale times are short. The long steps keep a held lock fresh: touchAll() also touches the own locks.
const OWN: Record<'state' | 'switch', { dir: string; stale: number; name: string }> = {
  state: { dir: 'state.lock.d', stale: 10000, name: 'state.lock' },
  switch: { dir: 'switch.lock.d', stale: 30000, name: 'switch.lock' },
}
const ownHeld = new WeakMap<Host, Set<DirLock>>()

export async function takeOwnLock(ctx: Ctx, name: 'state' | 'switch', blocking: boolean, timeoutMs: number = OWN_WAIT_MS): Promise<OwnLock> {
  const { host, cfg } = ctx
  const spec = OWN[name]
  const msg = 'Another accounts command is running (' + spec.name + ').'
  let set = busy.get(host)
  if (!set) busy.set(host, (set = new Set()))
  const key = cfg.stateDir + '/' + spec.dir
  const deadline = (await host.now()) + timeoutMs
  while (set.has(key)) {
    if (!blocking || (await host.now()) >= deadline) fail('locked', msg)
    await host.sleep(50)
  }
  set.add(key)
  const lock = new DirLock(ctx, key, spec.stale)
  try {
    await host.mkdirp(cfg.stateDir, 0o700)
    for (;;) {
      if (await lock.tryAcquire()) break
      if (!blocking || (await host.now()) >= deadline) fail('locked', msg)
      await host.sleep(50 + Math.random() * 100)
    }
  } catch (e) {
    set.delete(key)
    throw e
  }
  const held = ownHeld.get(host) ?? new Set<DirLock>()
  ownHeld.set(host, held)
  held.add(lock)
  let released = false

  return {
    touch: () => lock.touch(),
    release: async () => {
      if (released) return
      released = true
      held.delete(lock)
      await lock.release()
      set.delete(key)
    },
  }
}

export async function withOwnLock<T>(ctx: Ctx, name: 'state' | 'switch', blocking: boolean, fn: (lock: OwnLock) => Promise<T>, timeoutMs?: number): Promise<T> {
  const lock = await takeOwnLock(ctx, name, blocking, timeoutMs)
  try {
    return await fn(lock)
  } finally {
    await lock.release()
  }
}
