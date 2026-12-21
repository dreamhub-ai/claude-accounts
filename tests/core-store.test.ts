// Storage tests (items, locks, stores, config paths, state defaults, file store)
// onto FakeHost. Nothing here touches a real keychain, a real file or a real `security`.
import { expect, test } from 'claude-code/testing'

import { CACHE_KEYS, LOGIN_KEYS, isSealedLogin, loginFp, mergeLogin, splitLogin, swapAccount, writeAtomic } from '../hooks/core/claudefiles'
import { PINNED_API_BASE, checkTestConfig, resolveConfig } from '../hooks/core/config'
import { FileKeychain } from '../hooks/core/filestore'
import { SecurityKeychain, escapeAscii } from '../hooks/core/keychain'
import { takeClaudeLocks, takeOwnLock, withClaudeLocks } from '../hooks/core/locks'
import { load, txn } from '../hooks/core/state'
import * as stores from '../hooks/core/stores'
import type { Ctx, JsonObject, State } from '../hooks/core/types'
import { FakeHost, testConfig } from './fake-host'

const mk = (opts: ConstructorParameters<typeof FakeHost>[0] = {}, over: Parameters<typeof testConfig>[1] = {}): { host: FakeHost; ctx: Ctx } => {
  const host = new FakeHost(opts)

  return { host, ctx: { host, cfg: testConfig(host, over) } }
}

// The error code a promise ends with, or 'ok'.
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p

    return 'ok'
  } catch (e) {
    return (e as { code?: string }).code ?? 'other:' + String(e)
  }
}
const msgOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p

    return ''
  } catch (e) {
    return (e as Error).message
  }
}

const login = (tag: string, over: { expires?: number; uuid?: string; org?: string } = {}): JsonObject => {
  const ao: JsonObject = {
    accessToken: 'FAKE-ACCESS-' + tag,
    refreshToken: 'FAKE-REFRESH-' + tag,
    expiresAt: over.expires ?? 1900000000000,
    scopes: ['user:inference'],
    subscriptionType: 'max',
  }
  if (over.uuid) ao.accountUuid = over.uuid
  if (over.org) ao.organizationUuid = over.org

  return { claudeAiOauth: ao }
}
const itemOf = (tag: string): JsonObject => ({
  ...login(tag),
  designOauth: { accessToken: 'FAKE-DESIGN-' + tag, refreshToken: 'FAKE-DESIGNREF-' + tag },
})

const sample = (tag: string): JsonObject => {
  const d: JsonObject = { mcpOAuth: { s: { t: 'm-' + tag } } }
  LOGIN_KEYS.forEach((k, i) => {
    d[k] = { v: `${tag}-${i}` }
    if (i === 3) d.pluginSecrets = { p: tag }
  })
  d.keychainOverflow = { slot: 'a' }
  d.coworkRemoteDevice = { d: 1 }
  d.unknownThing = [1, 2]

  return d
}

// ---------- test_items ----------

test('split and merge keep the rest of the item', () => {
  const a = sample('A')
  const b = sample('B')
  const [loginB] = splitLogin(b)
  const merged = mergeLogin(a, loginB)
  const [, restA] = splitLogin(a)
  const [loginM, restM] = splitLogin(merged)
  expect(Object.keys(restM)).toEqual(Object.keys(restA))
  expect(JSON.stringify(restM)).toBe(JSON.stringify(restA))
  for (const k of ['mcpOAuth', 'pluginSecrets', 'coworkRemoteDevice', 'keychainOverflow', 'unknownThing']) expect(merged[k]).toEqual(a[k])
  expect(Object.keys(loginM)).toEqual([...LOGIN_KEYS])
  for (const k of LOGIN_KEYS) expect(merged[k]).toEqual(b[k])
})

test('all twelve login keys are removed', () => {
  expect(LOGIN_KEYS.length).toBe(12)
  const merged = mergeLogin(sample('A'), {})
  for (const k of LOGIN_KEYS) expect(k in merged).toBe(false)
  expect('mcpOAuth' in merged).toBe(true)
})

test('isSealedLogin', () => {
  expect(isSealedLogin({ keychainOverflow: { slot: 'a' } })).toBe(true)
  expect(isSealedLogin({ keychainOverflow: {}, claudeAiOauth: {} })).toBe(false)
  expect(isSealedLogin({})).toBe(false)
})

test('escapeAscii', () => {
  expect(escapeAscii('aéb')).toBe('a\\u00e9b')
  expect(escapeAscii('\u{1F600}')).toBe('\\ud83d\\ude00')
  expect(escapeAscii('plain ~')).toBe('plain ~')
})

test('a value that is too long runs no security call', async () => {
  const { host, ctx } = mk()
  const kc = new SecurityKeychain(ctx)
  expect(await codeOf(kc.write('svc', 'acct', 'x'.repeat(3000)))).toBe('too_long')
  expect(host.calls.length).toBe(0)
})

test('a Claude item over the stdin line limit is written with -X in argv and reads back exactly', async () => {
  const { host, ctx } = mk()
  const kc = new SecurityKeychain(ctx)
  const text = JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-ACCESS-big' }, mcpOAuth: { s: 'é' + 'm'.repeat(3000) } })
  await kc.writeClaudeItemText(text)
  // escaped as é exactly as on the stdin line, so the same JSON comes back
  expect(JSON.parse((await kc.claudeItemRaw()) ?? 'null')).toEqual(JSON.parse(text))
  const call = host.calls.find(c => c.argv[1] === 'add-generic-password')
  expect(call?.argv.slice(0, 7)).toEqual(['/usr/bin/security', 'add-generic-password', '-U', '-a', ctx.cfg.claudeAccount, '-s', ctx.cfg.claudeService])
  expect(call?.argv[7]).toBe('-X')
  expect(call?.argv.includes('-w')).toBe(false)
  expect(call?.stdin ?? null).toBeNull()
})

test('a saved-account piece over the stdin line limit is still refused with no security call', async () => {
  const { host, ctx } = mk()
  const kc = new SecurityKeychain(ctx)
  expect(await codeOf(kc.pieceWriteRaw('work', 'claudeAiOauth', 'x'.repeat(3000)))).toBe('too_long')
  expect(host.calls.length).toBe(0)
})

test('swapAccount', () => {
  const cfg: JsonObject = { a: 1, modelAccessCache: {}, oauthAccount: { x: 1 }, projects: { p: 1 }, clientDataCache: 5 }
  const { obj, cleared } = swapAccount(cfg, { x: 2 })
  expect(Object.keys(obj)).toEqual(['a', 'oauthAccount', 'projects'])
  expect(obj.oauthAccount).toEqual({ x: 2 })
  expect(cleared).toEqual(['modelAccessCache', 'clientDataCache'])
  for (const k of cleared) expect(CACHE_KEYS.includes(k)).toBe(true)
  expect(swapAccount({ a: 1 }, { y: 1 }).obj.oauthAccount).toEqual({ y: 1 })
})

// ---------- test_locks ----------

test('a fresh lock gives locked, and the locks taken so far are let go', async () => {
  const { host, ctx } = mk()
  const d = ctx.cfg.claudeDir
  host.mkdirSync(d + '/.storage-write.lock')
  const t = host.clock
  expect(await codeOf(takeClaudeLocks(ctx, 1000))).toBe('locked')
  expect(host.clock - t < 4000).toBe(true)
  expect(host.nodes.has(d + '/.oauth_refresh.lock')).toBe(false)
  expect(host.nodes.has(d + '.lock')).toBe(false)
})

test('a stale lock is broken', async () => {
  const { host, ctx } = mk()
  const d = ctx.cfg.claudeDir
  const p = d + '/.storage-write.lock'
  host.mkdirSync(p)
  ;(host.nodes.get(p) as { mtimeMs: number }).mtimeMs = host.clock - 120000
  const dirs = [d + '/.oauth_refresh.lock', d + '.lock', p, ctx.cfg.claudeJson + '.lock']
  await withClaudeLocks(ctx, async locks => {
    for (const x of dirs) expect(host.nodes.has(x)).toBe(true)
    await locks.touchAll()
  })
  for (const x of dirs) expect(host.nodes.has(x)).toBe(false)
})

test('locks are released when the work throws', async () => {
  const { host, ctx } = mk()
  const d = ctx.cfg.claudeDir
  const out = await codeOf(
    withClaudeLocks(ctx, async () => {
      throw new Error('boom')
    }),
  )
  expect(out).toBe('other:Error: boom')
  for (const x of [d + '/.oauth_refresh.lock', d + '.lock', d + '/.storage-write.lock', ctx.cfg.claudeJson + '.lock']) expect(host.nodes.has(x)).toBe(false)
})

// ---------- test_stores ----------

test('credentials file: absent and present', async () => {
  const { host, ctx } = mk()
  expect((await stores.readFile(ctx)).state).toBe('absent')
  host.putFile(stores.credPath(ctx.cfg), stores.dumpItem(itemOf('a')))
  const r = await stores.readFile(ctx)
  expect(r.state).toBe('present')
  expect(r.item !== null && 'claudeAiOauth' in r.item).toBe(true)
})

test('credentials file: a symlink is unreadable and untouched', async () => {
  const { host, ctx } = mk()
  const target = ctx.cfg.claudeDir + '/elsewhere.json'
  host.putFile(target, stores.dumpItem(itemOf('a')))
  host.symlink(stores.credPath(ctx.cfg), target)
  expect((await stores.readFile(ctx)).state).toBe('unreadable')
  expect(host.fileText(target)).toBe(stores.dumpItem(itemOf('a')))
})

test('credentials file: a hard link is unreadable', async () => {
  const { host, ctx } = mk()
  host.putFile(stores.credPath(ctx.cfg), stores.dumpItem(itemOf('a')))
  host.hardlink(ctx.cfg.claudeDir + '/second', stores.credPath(ctx.cfg))
  expect((await stores.readFile(ctx)).state).toBe('unreadable')
})

test('credentials file: too big, bad JSON, an array and null', async () => {
  const { host, ctx } = mk()
  const p = stores.credPath(ctx.cfg)
  host.putFile(p, '{"a":"' + 'x'.repeat(1048577) + '"}')
  expect((await stores.readFile(ctx)).state).toBe('unreadable')
  for (const [text, want] of [['{bad', 'unreadable'], ['[1]', 'unreadable'], ['null', 'absent']] as const) {
    host.putFile(p, text)
    expect((await stores.readFile(ctx)).state).toBe(want)
  }
})

test('keychain item states', async () => {
  const { host, ctx } = mk()
  const kc = new SecurityKeychain(ctx)
  const key = host.kcKey(ctx.cfg.keychain, ctx.cfg.claudeService, ctx.cfg.claudeAccount)
  expect((await stores.readKeychain(kc)).state).toBe('absent')
  host.keychain.set(key, stores.dumpItem(itemOf('a')))
  expect((await stores.readKeychain(kc)).state).toBe('present')
  host.keychain.set(key, '{nope')
  expect((await stores.readKeychain(kc)).state).toBe('unreadable')
  host.keychain.set(key, JSON.stringify({ keychainOverflow: { slot: 'a' } }))
  expect((await stores.readKeychain(kc)).state).toBe('sealed')
  host.keychainLocked = true
  expect((await stores.readKeychain(kc)).state).toBe('unreachable')
})

test('writing the credentials file: mode, format and a new inode', async () => {
  const { host, ctx } = mk()
  const p = stores.credPath(ctx.cfg)
  host.putFile(p, stores.dumpItem(itemOf('a')), 0o644)
  const before = await host.lstat(p)
  await stores.writeFile(ctx, itemOf('b'))
  const after = await host.lstat(p)
  expect(after?.mode).toBe(0o600)
  expect(after?.ino === before?.ino).toBe(false)
  const data = host.fileText(p) ?? ''
  expect(data).toBe(stores.dumpItem(itemOf('b')))
  expect(data.endsWith('\n')).toBe(false)
})

test('writing the credentials file refuses a symlink', async () => {
  const { host, ctx } = mk()
  const target = ctx.cfg.claudeDir + '/elsewhere.json'
  host.putFile(target, '{}')
  host.symlink(stores.credPath(ctx.cfg), target)
  expect(await codeOf(stores.writeFile(ctx, itemOf('b')))).toBe('unsupported')
  expect(host.fileText(target)).toBe('{}')
})

test('a failed write leaves no temp file', async () => {
  const { host, ctx } = mk()
  host.mkdirSync(ctx.cfg.claudeDir)
  expect(await codeOf(stores.writeFileText(ctx, 'x'.repeat(1048577)))).toBe('too_long')
  expect((await host.list(ctx.cfg.claudeDir)).filter(n => n.includes('tmp'))).toEqual([])
})

const stateWith = (accounts: Record<string, Record<string, unknown>>): State => ({ ...({ accounts } as object) }) as unknown as State

test('owner', async () => {
  const st = stateWith({
    work: { accountUuid: 'u1', organizationUuid: 'o1', fp: 'fp-work' },
    home: { accountUuid: 'u2', organizationUuid: null, fp: 'fp-home' },
  })
  expect(await stores.owner(login('x', { uuid: 'u1', org: 'o1' }), st, 'home')).toEqual(['exact', 'work'])
  expect(await stores.owner(login('x', { uuid: 'u1', org: 'other' }), st, 'home')).toEqual(['unsaved', null])
  expect(await stores.owner(login('x', { uuid: 'unknown' }), st, 'home')).toEqual(['unsaved', null])
  const lg = login('x')
  ;(st.accounts as unknown as Record<string, Record<string, unknown>>).work!.fp = await loginFp(lg)
  expect(await stores.owner(lg, st, 'home')).toEqual(['fp', 'work'])
  expect(await stores.owner(login('y'), st, 'home')).toEqual(['legacy', 'home'])
})

test('newest', () => {
  const a = login('a', { expires: 10 })
  const b = login('b', { expires: 20 })
  expect(stores.newest([['keychain', a], ['file', b]])?.[0]).toBe('file')
  const c = login('c', { expires: 5 })
  const d = login('d', { expires: 5 })
  expect(stores.newest([['file', c], ['keychain', d]])?.[0]).toBe('keychain')
  const ended = login('e', { expires: 99 })
  ;(ended.claudeAiOauth as JsonObject).refreshToken = ''
  expect(stores.loginOf(ended)).toBe(null)
  expect(stores.newest([['file', ended], ['keychain', a]])?.[0]).toBe('keychain')
  expect(stores.newest([['file', ended]])).toBe(null)
})

// ---------- test_config_paths ----------

const withSecurity = (platform: 'darwin' | 'linux' | 'other', security: boolean): FakeHost => {
  const host = new FakeHost({ platform })
  if (security) host.putFile('/usr/bin/security', '', 0o755)

  return host
}

test('macOS with the security tool uses the keychain', async () => {
  const host = withSecurity('darwin', true)
  const c = await resolveConfig(host)
  expect(c.storeKind).toBe('keychain')
  expect(c.stateDir).toBe(host.home + '/Library/Application Support/claude-accounts')
  expect(c.mirrorDir).toBe(c.stateDir + '/vault')
})

test('Linux and other systems use the file store', async () => {
  for (const plat of ['linux', 'other'] as const) {
    const host = withSecurity(plat, false)
    const c = await resolveConfig(host)
    expect(c.storeKind).toBe('file')
    expect(c.stateDir).toBe(host.home + '/.local/share/claude-accounts')
    expect(c.mirrorDir).toBe(c.stateDir + '/vault')
  }
})

test('macOS without the security tool uses the file store', async () => {
  expect((await resolveConfig(withSecurity('darwin', false))).storeKind).toBe('file')
})

test('state and vault are never under the Claude folder', async () => {
  for (const [plat, sec] of [['darwin', true], ['linux', false]] as const) {
    const host = withSecurity(plat, sec)
    const c = await resolveConfig(host)
    const claude = host.home + '/.claude'
    for (const d of [c.stateDir, c.mirrorDir]) expect(d === claude || d.startsWith(claude + '/')).toBe(false)
  }
})

test('CLAUDE_ACCOUNTS_* variables change nothing', async () => {
  for (const [plat, sec] of [['darwin', true], ['linux', false]] as const) {
    const base = await resolveConfig(withSecurity(plat, sec))
    const host = withSecurity(plat, sec)
    host.env = {
      CLAUDE_ACCOUNTS_STATE_DIR: '/tmp/evil',
      CLAUDE_ACCOUNTS_MIRROR_DIR: '/tmp/evil/v',
      CLAUDE_ACCOUNTS_STORE_KIND: 'file',
      CLAUDE_ACCOUNTS_KEYCHAIN: '/tmp/evil.keychain',
      CLAUDE_ACCOUNTS_CLAUDE_JSON: '/tmp/evil.json',
      CLAUDE_ACCOUNTS_API_BASE: 'http://127.0.0.1:1',
      CLAUDE_ACCOUNTS_CLAUDE_DIR: '/tmp/evil-dir',
      XDG_DATA_HOME: '/tmp/xdg',
    }
    const c = await resolveConfig(host)
    expect(c).toEqual(base)
    expect(c.testMode).toBe(false)
    expect(c.keychain).toBe(null)
    expect(c.claudeJson).toBe(host.home + '/.claude.json')
    expect(c.claudeDir).toBe(host.home + '/.claude')
    expect(c.apiBase).toBe(PINNED_API_BASE)
  }
})

test('a test config of the keychain kind still needs a keychain', () => {
  const host = new FakeHost()
  const cfg = testConfig(host, { storeKind: 'keychain', keychain: null })
  let code = 'ok'
  try {
    checkTestConfig(cfg, '/real/home')
  } catch (e) {
    code = (e as { code: string }).code
  }
  expect(code).toBe('unsafe_test_config')
  checkTestConfig(testConfig(host), '/real/home')
})

test('a custom CLAUDE_CONFIG_DIR is refused in plain words', async () => {
  const host = withSecurity('linux', false)
  host.env.CLAUDE_CONFIG_DIR = '/tmp/x'
  const p = resolveConfig(host)
  expect(await codeOf(p)).toBe('unsupported')
  expect(await msgOf(resolveConfig(host))).toBe('Claude Accounts does not support a custom CLAUDE_CONFIG_DIR yet.')
})

// ---------- test_meta (state defaults) ----------

const entry = (email: string | null, savedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  accountUuid: 'u-' + savedAt,
  organizationUuid: null,
  email,
  organizationName: null,
  subscription: null,
  loginKeys: [],
  savedAt,
  hasToken: false,
  tokenCreatedAt: null,
  tokenExpiresAt: null,
  fp: null,
  hash: 'h',
  loginExpiresAt: 0,
  ...extra,
})

test('new accounts get the default name, order and auto-switch', async () => {
  const { ctx } = mk()
  await txn(ctx, st => {
    const a = st.accounts as unknown as Record<string, unknown>
    a.alpha = entry('a@example.test', '2026-11-01T00:00:00Z')
    a.bravo = entry('b@example.test', '2026-11-02T00:00:00Z')
    a.charlie = entry('c@example.test', '2026-11-03T00:00:00Z')
  })
  const st = await load(ctx)
  const labels = Object.keys(st.accounts).sort((x, y) => (st.accounts[x]?.order ?? 0) - (st.accounts[y]?.order ?? 0))
  expect(labels).toEqual(['alpha', 'bravo', 'charlie'])
  expect(labels.map(l => st.accounts[l]?.order)).toEqual([0, 1, 2])
  expect(labels.every(l => st.accounts[l]?.autoSwitch === true)).toBe(true)
  expect(st.accounts.alpha?.name).toBe('a@example.test')
})

test('an old state file without the new fields gets defaults', async () => {
  const { host, ctx } = mk()
  host.putFile(
    ctx.cfg.stateDir + '/state.json',
    JSON.stringify({
      version: 1,
      accounts: {
        alpha: entry(null, '2026-11-01T00:00:00Z'),
        bravo: entry('b@example.test', '2026-11-02T00:00:00Z'),
        charlie: entry('c@example.test', '2026-11-03T00:00:00Z'),
      },
    }),
  )
  const st = await load(ctx)
  const labels = Object.keys(st.accounts).sort((x, y) => (st.accounts[x]?.order ?? 0) - (st.accounts[y]?.order ?? 0))
  expect(labels).toEqual(['alpha', 'bravo', 'charlie']) // by savedAt, then label
  expect(st.accounts.alpha?.name).toBe('Account 1')
  expect(st.accounts.bravo?.name).toBe('b@example.test')
})

// ---------- test_file_store ----------

test('a symlinked vault folder is refused', async () => {
  const { host, ctx } = mk({ platform: 'linux' })
  const other = host.home + '/elsewhere'
  host.mkdirSync(other)
  host.mkdirSync(ctx.cfg.stateDir)
  host.symlink(ctx.cfg.mirrorDir, other)
  const kc = new FileKeychain(ctx)
  expect(await codeOf(kc.write(ctx.cfg.storeService, 'work:oauthAccount', '{}'))).toBe('unsupported')
  expect(await host.list(other)).toEqual([])
})

// ---------- test_no_secrets (store half) ----------

test('keychain writes keep the secret out of argv', async () => {
  const { host, ctx } = mk()
  const kc = new SecurityKeychain(ctx)
  const secret = JSON.stringify({ claudeAiOauth: { refreshToken: 'FAKE-REFRESH-argv-check', accessToken: 'FAKE-ACCESS-argv-check' } })
  await kc.pieceWriteRaw('work', 'claudeAiOauth', secret)
  await kc.writeClaudeItemText(secret)
  expect(await kc.pieceReadRaw('work', 'claudeAiOauth')).toBe(secret)
  expect(await kc.claudeItemRaw()).toBe(secret)
  expect(host.argvText().includes('FAKE-')).toBe(false)
  expect(host.calls.some(c => c.stdin !== null && c.stdin.includes('add-generic-password'))).toBe(true)
})

// ======================================================================================
// symlinked config, own locks
// ======================================================================================

test('a symlinked config is written through: the link stays and the mode is the target mode', async () => {
  const { host, ctx } = mk()
  host.putFile('/dotfiles/claude.json', '{"old":1}', 0o600)
  host.symlink(ctx.cfg.claudeJson, '/dotfiles/claude.json')
  await writeAtomic(ctx, ctx.cfg.claudeJson, '{"new":1}')
  expect((await host.lstat(ctx.cfg.claudeJson))?.kind).toBe('link')
  expect(host.fileText('/dotfiles/claude.json')).toBe('{"new":1}')
  expect(host.fileMode('/dotfiles/claude.json')).toBe(0o600)
})

test('a plain config keeps its mode, never wider than 0666, and a new one is 0600', async () => {
  const { host, ctx } = mk()
  host.putFile(ctx.cfg.claudeJson, '{}', 0o755)
  await writeAtomic(ctx, ctx.cfg.claudeJson, '{"a":1}')
  expect(host.fileMode(ctx.cfg.claudeJson)).toBe(0o644)
  await writeAtomic(ctx, ctx.cfg.stateDir + '/fresh.json', '{}')
  expect(host.fileMode(ctx.cfg.stateDir + '/fresh.json')).toBe(0o600)
})

test('own locks: concurrent takers in one process run one after the other', async () => {
  const { host, ctx } = mk()
  const order: string[] = []
  const one = async (n: string): Promise<void> => {
    const l = await takeOwnLock(ctx, 'state', true)
    order.push(n + ':in')
    await host.sleep(200)
    order.push(n + ':out')
    await l.release()
  }
  await Promise.all([one('a'), one('b')])
  expect(order).toEqual(['a:in', 'a:out', 'b:in', 'b:out'])
})

test('own locks: a non-blocking taker fails fast, and a lock left by a killed process goes stale', async () => {
  const { host, ctx } = mk()
  const held = await takeOwnLock(ctx, 'switch', false)
  expect(await codeOf(takeOwnLock(ctx, 'switch', false))).toBe('locked')
  await held.release()
  // a crash leaves the folder behind
  host.mkdirSync(ctx.cfg.stateDir + '/switch.lock.d')
  expect(await codeOf(takeOwnLock(ctx, 'switch', false))).toBe('locked')
  host.clock += 40000
  expect(await codeOf(takeOwnLock(ctx, 'switch', false))).toBe('locked') // this try breaks the stale folder
  const again = await takeOwnLock(ctx, 'switch', false)
  await again.release()
})

test('touchAll keeps a held own lock fresh', async () => {
  const { host, ctx } = mk()
  const l = await takeOwnLock(ctx, 'switch', false)
  await withClaudeLocks(ctx, async locks => {
    host.clock += 20000
    await locks.touchAll()
    host.clock += 20000
  })
  // 40 s since the take, but only 20 s since the touch: not stale
  expect(await codeOf(takeOwnLock(ctx, 'switch', false))).toBe('locked')
  expect(host.nodes.has(ctx.cfg.stateDir + '/switch.lock.d')).toBe(true)
  await l.release()
})
