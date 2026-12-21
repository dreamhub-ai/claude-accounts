// Operation tests (switch, two stores, recovery, resilience, hardening, accounts,
// meta, file store, limit key, probe parser, no-secrets) onto FakeHost, plus the add-account and
// undo tests. Nothing here touches a real keychain, a real file, `security` or a real `claude`.
// Every secret is a FAKE- string.
import { expect, test } from 'claude-code/testing'

import { LOGIN_KEYS, loginFp } from '../hooks/core/claudefiles'
import { PINNED_API_BASE, checkTestConfig, resolveConfig, setDiagSink } from '../hooks/core/config'
import { HelperError, SimulatedCrash } from '../hooks/core/errors'
import { makeKeychain, vaultDir } from '../hooks/core/filestore'
import { ADD_TIMEOUT_MS, holdFrom, holdKeeps, nextAddStep, noticeFrom } from '../hooks/core/flows'
import { SYNC_PENDING, MIRROR_WARNING, STORE_LINE, friendlyError } from '../hooks/copy'
import * as journal from '../hooks/core/journal'
import { LOCKED_MSG } from '../hooks/core/keychain'
import * as ops from '../hooks/core/ops'
import { errorProbe, parseHeaders, probeTokenOrg } from '../hooks/core/probe'
import { clean, findClaude, findToken, findUrls, runToken, sendCode, setupTokenArgv } from '../hooks/core/setupToken'
import * as stateMod from '../hooks/core/state'
import * as stores from '../hooks/core/stores'
import type { Ctx, FetchInit, FetchResult, JsonObject, JournalRecord, StatusResult, SwitchOptions, SwitchRecord } from '../hooks/core/types'
import { PREV, TOKEN, Vault } from '../hooks/core/vault'
import { FakeHost, testConfig } from './fake-host'
import type { SpawnScript } from './fake-host'

const SVC = 'fake-store'
const TOKENS = {
  OK: 'sk-ant-FAKE-TOKEN-OK-' + 'x'.repeat(24),
  LIMIT: 'sk-ant-FAKE-TOKEN-LIMIT-' + 'x'.repeat(24),
  BAD: 'sk-ant-FAKE-TOKEN-BAD-' + 'x'.repeat(24),
}
const PIECE_NAMES = [...LOGIN_KEYS, 'oauthAccount', PREV, TOKEN]
const REST_K: JsonObject = { pluginSecrets: { p: 'FAKE-PLUGIN' }, someUnknownKey: { v: 1 } }
const REST_F: JsonObject = { mcpOAuth: { srv: { accessToken: 'FAKE-MCP' } } }

// ---------- builders ----------

const loginOf = (tag: string, over: { expires?: number; uuid?: string; org?: string; pad?: number } = {}): JsonObject => {
  const ao: JsonObject = {
    accessToken: 'FAKE-ACCESS-' + tag,
    refreshToken: 'FAKE-REFRESH-' + tag,
    expiresAt: over.expires ?? 1900000000000,
    scopes: ['user:inference'],
    subscriptionType: 'max',
  }
  if (over.uuid) ao.accountUuid = over.uuid
  if (over.org) ao.organizationUuid = over.org
  if (over.pad) ao.pad = 'x'.repeat(over.pad)

  return { claudeAiOauth: ao }
}

// the "fakes.py" item: a login with a design login and optional extra keys
const itemOf = (tag: string, o: { rest?: JsonObject; design?: boolean; uuid?: string; expires?: number } = {}): JsonObject => {
  const it = loginOf(tag, { uuid: o.uuid, expires: o.expires })
  if (o.design !== false) it.designOauth = { accessToken: 'FAKE-DESIGN-' + tag, refreshToken: 'FAKE-DESIGNREF-' + tag }
  for (const [k, v] of Object.entries(o.rest ?? {})) it[k] = v

  return it
}

// the "fixture.py" item: a full Claude item with every kind of key
const fullItem = (tag: string, withRest = true): JsonObject => {
  const item: JsonObject = { claudeAiOauth: (loginOf(tag).claudeAiOauth ?? null) as JsonObject }
  if (withRest) {
    item.mcpOAuth = { srv: { accessToken: 'FAKE-MCP-1' } }
    item.designOauth = { accessToken: 'FAKE-DESIGN-' + tag, refreshToken: 'FAKE-DESIGNREF-' + tag }
    item.pluginSecrets = { p: 'FAKE-PLUGIN-1' }
    item.coworkRemoteDevice = { id: 'dev-1' }
    item.keychainOverflow = { slot: 'a', key: 'ZmFrZQ==', login: '0123456789abcdef' }
    item.someUnknownKey = { v: 1 }
  }

  return item
}

const oaOf = (tag: string): JsonObject => ({
  accountUuid: 'uuid-' + tag,
  emailAddress: tag + '@example.test',
  organizationUuid: 'org-' + tag,
  organizationName: 'Org ' + tag,
})

// The fake Anthropic API: the token's name says what it gets back.
const apiHandler = (host: FakeHost) => (_url: string, init: FetchInit): FetchResult => {
  const bearer = init.headers.authorization ?? ''
  const reset = String(Math.floor(host.clock / 1000) + 3600)
  const reset7 = String(Math.floor(host.clock / 1000) + 86400)
  let status = 401
  const h: Record<string, string> = {}
  if (bearer.includes('FAKE-TOKEN-OK')) {
    status = 200
    Object.assign(h, {
      'anthropic-ratelimit-unified-5h-utilization': '0.42',
      'anthropic-ratelimit-unified-5h-reset': reset,
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-7d-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-reset': reset7,
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-reset': reset,
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
    })
  } else if (bearer.includes('FAKE-TOKEN-LIMIT')) {
    status = 429
    Object.assign(h, {
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-5h-reset': reset,
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-7d-utilization': '0.3',
      'anthropic-ratelimit-unified-7d-reset': reset7,
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': reset,
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
    })
  }
  const m = /ORG-([a-z0-9]+)/.exec(bearer)
  if (m && status !== 401) h['anthropic-organization-id'] = 'org-' + m[1]

  return { status, headers: h }
}

// ---------- the fake machine ----------

class World {
  host: FakeHost
  ctx: Ctx

  constructor(o: { linux?: boolean; fault?: string | null } = {}) {
    this.host = new FakeHost({ platform: o.linux ? 'linux' : 'darwin' })
    this.ctx = { host: this.host, cfg: testConfig(this.host, { fault: o.fault ?? null }) }
    this.host.mkdirSync(this.cfg.claudeDir)
    this.host.fetchHandler = apiHandler(this.host)
  }

  get cfg() {
    return this.ctx.cfg
  }
  get fpath(): string {
    return stores.credPath(this.cfg)
  }
  get isFile(): boolean {
    return this.cfg.storeKind === 'file'
  }
  get kcKey(): string {
    return this.host.kcKey(this.cfg.keychain, this.cfg.claudeService, this.cfg.claudeAccount)
  }

  // seeding
  putK(item: JsonObject): void {
    if (this.isFile) this.putF(item)
    else this.host.keychain.set(this.kcKey, JSON.stringify(item))
  }
  putF(item: JsonObject, mode = 0o600): void {
    this.host.putFile(this.fpath, JSON.stringify(item), mode)
  }
  putJson(oa: JsonObject): void {
    const obj = { numStartups: 3, projects: { '/x': { k: 1 } }, oauthAccount: oa, modelAccessCache: { m: 1 }, clientDataCache: { c: 2 }, theme: 'dark' }
    this.host.putFile(this.cfg.claudeJson, JSON.stringify(obj, null, 2) + '\n')
  }
  seedClaude(item: JsonObject, oa: JsonObject): void {
    this.putK(item)
    this.putJson(oa)
  }
  setLocked(v: boolean): void {
    this.host.keychainLocked = v
  }

  // reading
  kRaw(): string | null {
    return this.host.keychain.get(this.kcKey) ?? null
  }
  k(): JsonObject | null {
    const r = this.kRaw()

    return r === null ? null : (JSON.parse(r) as JsonObject)
  }
  fRaw(): string | null {
    return this.host.fileText(this.fpath)
  }
  f(): JsonObject | null {
    const r = this.fRaw()

    return r === null ? null : (JSON.parse(r) as JsonObject)
  }
  // what a session reads: the keychain item, or on a system without a keychain the file
  item(): JsonObject | null {
    return this.isFile ? this.f() : this.k()
  }
  itemRaw(): string | null {
    return this.isFile ? this.fRaw() : this.kRaw()
  }
  jsonRaw(): string {
    return this.host.fileText(this.cfg.claudeJson) ?? ''
  }
  cfgObj(): JsonObject {
    return JSON.parse(this.jsonRaw()) as JsonObject
  }
  jsonOa(): unknown {
    return this.cfgObj().oauthAccount
  }
  state(): ReturnType<typeof JSON.parse> {
    return JSON.parse(this.host.fileText(this.cfg.stateDir + '/state.json') ?? '{}')
  }
  async piece(label: string, name: string): Promise<string | null> {
    return makeKeychain(this.ctx).pieceReadRaw(label, name)
  }
  async pieces(label: string): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {}
    for (const n of PIECE_NAMES) out[n] = await this.piece(label, n)

    return out
  }
  async savedLogin(label: string): Promise<JsonObject> {
    return JSON.parse((await this.piece(label, 'claudeAiOauth')) ?? 'null') as JsonObject
  }
  undoLeftovers(): string[] {
    return ['journal.json', 'undo-credentials.json'].filter(n => this.host.fileText(this.cfg.stateDir + '/' + n) !== null)
  }
  snapshot() {
    return { k: this.kRaw(), f: this.fRaw(), json: this.jsonRaw(), fmode: this.host.fileMode(this.fpath) }
  }
  // a killed process leaves its lock folders behind; they go stale after a while
  age(): void {
    this.host.clock += 300000
  }
  vault(): Vault {
    return new Vault(this.ctx, makeKeychain(this.ctx))
  }

  // building saved accounts through the real add (fakes.py World.add)
  async add(tag: string, label: string, o: { k?: JsonObject; f?: JsonObject; uuid?: string; expires?: number } = {}): Promise<void> {
    this.putK(o.k ?? itemOf(tag, { uuid: o.uuid, expires: o.expires }))
    if (o.f !== undefined) this.putF(o.f)
    this.putJson(oaOf(tag))
    await ops.add(this.ctx, label, false)
  }

  // fixture.py Env.add_account: seed Claude's files, add, then store a limit key
  async addAccount(tag: string, label: string, o: { item?: JsonObject; token?: keyof typeof TOKENS | null; oaTag?: string } = {}): Promise<void> {
    this.seedClaude(o.item ?? fullItem(tag), oaOf(o.oaTag ?? tag))
    await ops.add(this.ctx, label, false)
    const t = o.token === undefined ? 'OK' : o.token
    if (t !== null) await ops.storeToken(this.ctx, label, null, TOKENS[t], null, false, null)
  }

  async putToken(label: string, token: string, expires = '2099-01-01T00:00:00Z'): Promise<void> {
    const piece = JSON.stringify({ token, createdAt: '2026-01-01T00:00:00Z', expiresAt: expires })
    await makeKeychain(this.ctx).pieceWriteRaw(label, TOKEN, piece)
  }
}

// ---------- small helpers ----------

const fails = async (p: Promise<unknown>): Promise<HelperError> => {
  try {
    await p
  } catch (e) {
    if (e instanceof HelperError) return e
    throw e
  }

  throw new Error('expected a refusal, got success')
}
const crashes = async (p: Promise<unknown>): Promise<void> => {
  try {
    await p
  } catch (e) {
    expect(e instanceof SimulatedCrash).toBe(true)

    return
  }
  throw new Error('expected a simulated crash')
}
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p

    return 'ok'
  } catch (e) {
    return e instanceof HelperError ? e.code : 'other:' + String(e)
  }
}
const rt = (item: JsonObject | null): unknown => ((item?.claudeAiOauth ?? {}) as JsonObject).refreshToken
const sw = (w: World, label: string, o: SwitchOptions = {}) => ops.switchTo(w.ctx, label, { auto: false, minGapSec: 600, ...o })

// ======================================================================================
// test_switch (a..m)
// ======================================================================================

const switchTwo = async (): Promise<World> => {
  const w = new World()
  await w.addAccount('a', 'work')
  await w.addAccount('b', 'personal')
  w.seedClaude(fullItem('a'), oaOf('a')) // work is active

  return w
}

test('switch a: keeps non-login keys', async () => {
  const w = await switchTwo()
  const before = w.k() as JsonObject
  const bItem = fullItem('b')
  const r = await sw(w, 'personal')
  expect([r.from, r.to, r.unchanged]).toEqual(['work', 'personal', false])
  const after = w.k() as JsonObject
  const rest = ['mcpOAuth', 'pluginSecrets', 'coworkRemoteDevice', 'keychainOverflow', 'someUnknownKey']
  for (const k of rest) expect(after[k]).toEqual(before[k])
  expect(Object.keys(after).slice(0, rest.length)).toEqual(Object.keys(before).filter(k => rest.includes(k)))
  expect(after.claudeAiOauth).toEqual(bItem.claudeAiOauth)
  expect(after.designOauth).toEqual(bItem.designOauth)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect((await ops.status(w.ctx)).active).toBe('personal')
})

test('switch b: saves the outgoing login first', async () => {
  const w = await switchTwo()
  const a2 = fullItem('a2')
  w.seedClaude(a2, oaOf('a'))
  await sw(w, 'personal')
  expect(await w.savedLogin('work')).toEqual(a2.claudeAiOauth)
  await sw(w, 'work')
  const item = w.k() as JsonObject
  expect(item.claudeAiOauth).toEqual(a2.claudeAiOauth)
  expect(item.designOauth).toEqual(a2.designOauth)
})

test('switch c: a failed write is undone', async () => {
  for (const fault of ['item_write', 'item_verify', 'json_write', 'json_verify']) {
    const w = await switchTwo()
    const raw = w.kRaw()
    const json = w.jsonRaw()
    const work = await w.pieces('work')
    w.cfg.fault = fault
    const e = await fails(sw(w, 'personal'))
    expect([e.code, e.step]).toEqual(['rolled_back', fault])
    expect(w.kRaw()).toBe(raw)
    expect(w.jsonRaw()).toBe(json)
    expect(await w.pieces('work')).toEqual(work)
    w.cfg.fault = null
    expect((await ops.status(w.ctx)).active).toBe('work')
    expect((await ops.listAccounts(w.ctx)).lastSwitch).toBeNull()
  }
})

test('switch c2: a fault while saving the outgoing login', async () => {
  const w = await switchTwo()
  const raw = w.kRaw()
  const json = w.jsonRaw()
  const work = await w.pieces('work')
  w.cfg.fault = 'save_outgoing'
  const e = await fails(sw(w, 'personal'))
  expect([e.code, e.step]).toEqual(['rolled_back', 'save_outgoing'])
  expect(await w.pieces('work')).toEqual(work)
  expect(w.kRaw()).toBe(raw)
  expect(w.jsonRaw()).toBe(json)
})

test('switch d: unknown label', async () => {
  const w = await switchTwo()
  const raw = w.kRaw()
  const json = w.jsonRaw()
  expect((await fails(sw(w, 'nope'))).code).toBe('unknown_label')
  expect([w.kRaw(), w.jsonRaw()]).toEqual([raw, json])
})

test('switch e: active_changed', async () => {
  const w = await switchTwo()
  const raw = w.kRaw()
  expect((await fails(sw(w, 'personal', { expectFrom: 'personal' }))).code).toBe('active_changed')
  expect(w.kRaw()).toBe(raw)
  expect((await sw(w, 'personal', { expectFrom: 'work' })).to).toBe('personal')
})

test('switch f: cooldown applies to automatic switches only', async () => {
  const w = await switchTwo()
  await sw(w, 'personal')
  expect((await fails(sw(w, 'work', { auto: true, minGapSec: 600 }))).code).toBe('cooldown')
  await sw(w, 'work')
  expect((await ops.listAccounts(w.ctx)).lastSwitch?.auto).toBe(false)
})

test('switch g: an unsaved active login is refused', async () => {
  const w = await switchTwo()
  w.seedClaude(fullItem('c'), oaOf('c'))
  const raw = w.kRaw()
  expect((await fails(sw(w, 'work'))).code).toBe('unsaved_active')
  expect(w.kRaw()).toBe(raw)
})

test('switch h: a sealed login is refused', async () => {
  const w = await switchTwo()
  w.seedClaude({ mcpOAuth: { s: 1 }, keychainOverflow: { slot: 'a', key: 'ZmFrZQ==' } }, oaOf('a'))
  const raw = w.kRaw()
  expect((await fails(sw(w, 'personal'))).code).toBe('sealed_login')
  expect(w.kRaw()).toBe(raw)
})

test('switch i: a login too long even for the argv write is refused before any write', async () => {
  const w = new World()
  await w.addAccount('b', 'personal', { item: loginOf('b', { pad: 1500 }) })
  const aItem = fullItem('a')
  aItem.bigUnknown = 'y'.repeat(300000) // the item and its undo copy are over the argv cap too
  await w.addAccount('a', 'work', { item: aItem })
  const raw = w.kRaw()
  const json = w.jsonRaw()
  expect((await fails(sw(w, 'personal'))).code).toBe('too_long')
  expect([w.kRaw(), w.jsonRaw()]).toEqual([raw, json])
})

test('switch i2: an item over the stdin line limit because of connector logins still switches', async () => {
  const w = await switchTwo()
  const big = fullItem('a')
  big.mcpOAuth = { srv: { accessToken: 'FAKE-MCP-BIG-' + 'm'.repeat(2400) } }
  w.seedClaude(big, oaOf('a'))
  const r = await sw(w, 'personal')
  expect([r.from, r.to, r.unchanged]).toEqual(['work', 'personal', false])
  const after = w.k() as JsonObject
  expect(after.mcpOAuth).toEqual(big.mcpOAuth)
  expect(after.claudeAiOauth).toEqual(fullItem('b').claudeAiOauth)
})

const bigItemTwo = async (): Promise<{ w: World; big: JsonObject }> => {
  const w = await switchTwo()
  const big = fullItem('a')
  big.mcpOAuth = { srv: { accessToken: 'FAKE-MCP-BIG-' + 'm'.repeat(2400) } }
  w.seedClaude(big, oaOf('a'))

  return { w, big }
}

test('switch i3: an oversized item is restored exactly when the switch fails and is undone', async () => {
  const { w } = await bigItemTwo()
  const [kBefore, jBefore] = [w.kRaw(), w.jsonRaw()]
  w.cfg.fault = 'json_write'
  expect((await fails(sw(w, 'personal'))).code).toBe('rolled_back')
  expect([w.kRaw(), w.jsonRaw()]).toEqual([kBefore, jBefore])
  expect(w.host.keychain.has(w.host.kcKey(w.cfg.keychain, SVC, '_undo:item'))).toBe(false)
})

test('switch i4: a killed switch of an oversized item is undone exactly by the next run', async () => {
  const { w } = await bigItemTwo()
  const [kBefore, jBefore] = [w.kRaw(), w.jsonRaw()]
  w.cfg.fault = 'crash_after_item_verify'
  await crashes(sw(w, 'personal'))
  expect(w.kRaw()).not.toBe(kBefore)
  w.cfg.fault = null
  w.age()
  await ops.saveActive(w.ctx)
  expect([w.kRaw(), w.jsonRaw()]).toEqual([kBefore, jBefore])
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).toBeNull()
  expect(w.host.keychain.has(w.host.kcKey(w.cfg.keychain, SVC, '_undo:item'))).toBe(false)
})

test('switch i5: an oversized item with non-ASCII text is reported restored when the switch is undone', async () => {
  const w = await switchTwo()
  const big = fullItem('a')
  big.mcpOAuth = { 'café': { accessToken: 'FAKE-MCP-BIG-é' + 'm'.repeat(2400) } }
  w.seedClaude(big, oaOf('a'))
  w.cfg.fault = 'json_write'
  // the keychain stores é as é, so the restored text differs from the original but is the same login
  expect((await fails(sw(w, 'personal'))).code).toBe('rolled_back')
  expect(w.k()).toEqual(big)
})

test('switch i6: a pretty-printed original is restored as valid JSON when the switch is undone', async () => {
  const w = await switchTwo()
  const item = fullItem('a')
  w.seedClaude(item, oaOf('a'))
  w.host.keychain.set(w.kcKey, JSON.stringify(item, null, 2))
  w.cfg.fault = 'json_write'
  expect((await fails(sw(w, 'personal'))).code).toBe('rolled_back')
  expect(w.k()).toEqual(item)
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).toBeNull()
})

test('switch i7: a pretty-printed original is restored as valid JSON by the next run after a crash', async () => {
  const w = await switchTwo()
  const item = fullItem('a')
  w.seedClaude(item, oaOf('a'))
  w.host.keychain.set(w.kcKey, JSON.stringify(item, null, 2))
  w.cfg.fault = 'crash_after_item_verify'
  await crashes(sw(w, 'personal'))
  w.cfg.fault = null
  w.age()
  await ops.saveActive(w.ctx)
  expect(w.k()).toEqual(item)
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).toBeNull()
})

test('switch j: both stores are written', async () => {
  const w = await switchTwo()
  w.putF(fullItem('a'))
  const r = await sw(w, 'personal')
  expect([r.stores?.keychain, r.stores?.file]).toEqual(['written', 'written'])
  const b = fullItem('b')
  expect(w.k()?.claudeAiOauth).toEqual(b.claudeAiOauth)
  expect(w.f()?.claudeAiOauth).toEqual(b.claudeAiOauth)
  expect(w.host.fileMode(w.fpath)).toBe(0o600)
  await sw(w, 'work')
  expect(w.f()?.claudeAiOauth).toEqual(fullItem('a').claudeAiOauth)
})

test('switch k: cache keys are cleared, the rest of the config stays', async () => {
  const w = await switchTwo()
  const r = await sw(w, 'personal')
  expect(r.clearedConfigKeys.includes('modelAccessCache')).toBe(true)
  const cfg = w.cfgObj()
  expect('modelAccessCache' in cfg).toBe(false)
  expect(cfg.projects).toEqual({ '/x': { k: 1 } })
  expect(cfg.theme).toBe('dark')
  expect(Object.keys(cfg).indexOf('oauthAccount')).toBe(2)
})

test('switch l: block-from-until and the reason are recorded', async () => {
  const w = await switchTwo()
  const until = '2099-01-01T00:00:00Z'
  await sw(w, 'personal', { auto: true, reason: 'work is at 91%', blockUntil: until, minGapSec: 0 })
  const l = await ops.listAccounts(w.ctx)
  expect(l.blocked).toEqual({ work: until })
  expect([l.lastSwitch?.to, l.lastSwitch?.reason, l.lastSwitch?.auto]).toEqual(['personal', 'work is at 91%', true])
  expect(l.lastSwitch?.blockFromUntil).toBe(until)
})

test('switch m: a test config that is not safe is refused', async () => {
  const host = new FakeHost()
  const home = '/Us' + 'ers/real'
  expect(() => checkTestConfig(testConfig(host), home)).not.toThrow()
  for (const over of [{ keychain: null }, { claudeService: 'Claude Code-credentials' }, { claudeJson: home + '/.claude.json' }]) {
    let code = 'ok'
    try {
      checkTestConfig(testConfig(host, over), home)
    } catch (e) {
      code = e instanceof HelperError ? e.code : 'other'
    }
    expect(code).toBe('unsafe_test_config')
  }
})

test('switch: reason and block time are checked', async () => {
  const w = await switchTwo()
  expect((await fails(sw(w, 'personal', { reason: 'x'.repeat(201) }))).code).toBe('usage')
  expect((await fails(sw(w, 'personal', { blockUntil: 'tomorrow' }))).code).toBe('usage')
})

// ======================================================================================
// test_two_stores
// ======================================================================================

const twoStores = async (o: { locked?: boolean; fFirst?: boolean } = {}): Promise<World> => {
  const w = new World()
  if (o.fFirst) {
    w.putF(itemOf('a', { expires: 1 })) // a credentials file exists while the accounts are saved
    await w.vault().enableMirror() // the user opted in to the file copy
  }
  await w.add('a', 'work')
  await w.add('b', 'personal')
  w.putK(itemOf('a', { rest: REST_K }))
  w.putF(itemOf('a', { rest: REST_F }))
  w.putJson(oaOf('a'))
  w.setLocked(o.locked === true)

  return w
}

test('add 6: a credentials file no longer refuses', async () => {
  const w = new World()
  w.putK(itemOf('a-old', { uuid: 'uuid-a', expires: 100 }))
  w.putF(itemOf('a-new', { uuid: 'uuid-a', expires: 200 }))
  w.putJson(oaOf('a'))
  const r = await ops.add(w.ctx, 'work', false)
  expect(r.stores?.file).toBe('present')
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a-new')
})

test('add 7: an exact match beats a guess', async () => {
  const w = new World()
  w.putK(itemOf('z', { expires: 999 })) // no ids: only a guess
  w.putF(itemOf('a-f', { uuid: 'uuid-a', expires: 1 }))
  w.putJson(oaOf('a'))
  await ops.add(w.ctx, 'work', false)
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a-f')
})

test('two stores 8: both are written, keychain before file', async () => {
  const w = await twoStores()
  w.putK(itemOf('a', { rest: REST_K, expires: 1910000000000 }))
  w.putF(itemOf('a2', { rest: REST_F, uuid: 'uuid-a', expires: 1920000000000 }))
  w.host.calls.length = 0
  const r = await sw(w, 'personal')
  expect([r.stores?.keychain, r.stores?.file]).toEqual(['written', 'written'])
  const b = itemOf('b')
  const k = w.k() as JsonObject
  const f = w.f() as JsonObject
  expect(k.claudeAiOauth).toEqual(b.claudeAiOauth)
  expect(f.claudeAiOauth).toEqual(b.claudeAiOauth)
  expect(k.designOauth).toEqual(b.designOauth)
  expect(f.designOauth).toEqual(b.designOauth)
  expect(k.pluginSecrets).toEqual(REST_K.pluginSecrets)
  expect(k.someUnknownKey).toEqual(REST_K.someUnknownKey)
  expect(f.mcpOAuth).toEqual(REST_F.mcpOAuth)
  expect('trustedDeviceToken' in f).toBe(false)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect('modelAccessCache' in w.cfgObj()).toBe(false)
  expect(w.host.fileMode(w.fpath)).toBe(0o600)
  const claudeWrite = w.host.calls.findIndex(c => c.argv[1] === '-i' && (c.stdin ?? '').includes(`-s "${w.cfg.claudeService}"`))
  const fileWrite = w.host.calls.findIndex(c => c.argv[0] === '<writeFileAtomic>' && c.argv[1] === w.fpath)
  expect(claudeWrite >= 0 && fileWrite > claudeWrite).toBe(true)
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a2')
  expect(w.undoLeftovers()).toEqual([])
})

test('two stores 9: keychain absent, file present creates no item', async () => {
  const w = await twoStores()
  w.host.keychain.delete(w.kcKey)
  const r = await sw(w, 'personal')
  expect(w.kRaw()).toBeNull()
  expect(r.stores?.keychain).toBe('absent')
  expect(w.f()?.claudeAiOauth).toEqual(itemOf('b').claudeAiOauth)
})

test('two stores 10: a locked keychain switches the file only', async () => {
  const w = await twoStores({ locked: true, fFirst: true })
  w.host.calls.length = 0
  const r = await sw(w, 'personal')
  expect(w.host.calls.some(c => c.argv[1] === '-i' && (c.stdin ?? '').includes(`-s "${w.cfg.claudeService}"`))).toBe(false)
  expect(r.stores?.keychain).toBe('unreachable')
  expect(typeof r.warning).toBe('string')
  expect(w.f()?.claudeAiOauth).toEqual(itemOf('b').claudeAiOauth)
  expect(w.state().pendingKeychainSync.label).toBe('personal')
})

test('two stores 11: a locked keychain without a file copy is vault_locked', async () => {
  const w = await twoStores({ locked: true })
  const before = w.snapshot()
  expect((await fails(sw(w, 'personal'))).code).toBe('vault_locked')
  expect(w.snapshot()).toEqual(before)
})

test('two stores 12: a locked keychain and no file is keychain_locked', async () => {
  const w = await twoStores({ locked: true, fFirst: true })
  w.host.nodes.delete(w.fpath)
  const before = [w.jsonRaw(), new Map(w.host.keychain)] as const
  expect((await fails(sw(w, 'personal'))).code).toBe('keychain_locked')
  expect(w.jsonRaw()).toBe(before[0])
  expect(w.host.keychain).toEqual(before[1])
  expect(w.fRaw()).toBeNull()
})

test('two stores 13: an unsaved login in a store', async () => {
  const w = await twoStores()
  w.putF(itemOf('z', { uuid: 'uuid-unknown' }))
  const before = w.snapshot()
  const vaultBefore = [await w.pieces('work'), await w.pieces('personal')]
  expect((await fails(sw(w, 'personal'))).code).toBe('unsaved_active')
  expect(w.snapshot()).toEqual(before)
  expect([await w.pieces('work'), await w.pieces('personal')]).toEqual(vaultBefore)
})

test("two stores 14: another label's newer login is saved under its own label", async () => {
  const w = new World()
  for (const [t, label] of [['a', 'work'], ['b', 'personal'], ['c', 'third']] as const) await w.add(t, label)
  w.putK(itemOf('b2', { uuid: 'uuid-b', expires: 2000000000000 }))
  w.putF(itemOf('a2', { uuid: 'uuid-a', expires: 1950000000000 }))
  w.putJson(oaOf('a'))
  await sw(w, 'third')
  expect((await w.savedLogin('personal')).refreshToken).toBe('FAKE-REFRESH-b2')
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a2')
  const c = itemOf('c').claudeAiOauth
  expect([w.k()?.claudeAiOauth, w.f()?.claudeAiOauth]).toEqual([c, c])
})

test('two stores 15: a saved copy is never replaced with an older login', async () => {
  const w = await twoStores()
  w.putK(itemOf('a-old', { expires: 5 }))
  w.putF(itemOf('a-old', { expires: 5 }))
  const before = await w.pieces('work')
  await sw(w, 'personal')
  expect(await w.pieces('work')).toEqual(before)
})

test('two stores 16: faults roll everything back', async () => {
  for (const fault of ['item_write', 'item_verify', 'file_write', 'file_verify', 'json_write', 'json_verify', 'save_outgoing']) {
    const w = await twoStores()
    w.putF(itemOf('a2', { rest: REST_F, uuid: 'uuid-a', expires: 1950000000000 }))
    const before = w.snapshot()
    const vaultBefore = await w.pieces('work')
    w.cfg.fault = fault
    const e = await fails(sw(w, 'personal'))
    expect([e.code, e.step]).toEqual(['rolled_back', fault])
    expect(w.snapshot()).toEqual(before)
    if (fault === 'save_outgoing') expect(await w.pieces('work')).toEqual(vaultBefore)
    // the newer login of the outgoing account stays saved after the undo
    else expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a2')
    expect(w.undoLeftovers()).toEqual([])
    expect(w.state().lastSwitch).toBeNull()
  }
})

test('two stores 17: a failed rollback is finished by the next run', async () => {
  const w = await twoStores()
  const before = w.snapshot()
  w.cfg.fault = 'json_write'
  w.host.failClaudeWriteAt = 2 // the write that restores the keychain item
  expect((await fails(sw(w, 'personal'))).code).toBe('rollback_failed')
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).not.toBeNull()
  w.cfg.fault = null
  w.host.failClaudeWriteAt = null
  await ops.saveActive(w.ctx)
  expect(w.snapshot()).toEqual(before)
  expect(w.undoLeftovers()).toEqual([])
})

// ---------- recovery ----------

const seedJournal = async (w: World, fromTag: string, toTag: string): Promise<void> => {
  const rec: JournalRecord = {
    at: '2026-01-01T00:00:00Z',
    from: 'work',
    to: 'personal',
    toFp: await loginFp(itemOf(toTag)),
    fromOa: oaOf(fromTag),
    toOa: oaOf(toTag),
    stores: {
      keychain: { touched: true, origNone: false, origFp: await loginFp(w.k() as JsonObject) },
      file: { touched: true, origNone: false, origFp: await loginFp(w.f() as JsonObject) },
    },
  }
  await journal.begin(w.ctx, makeKeychain(w.ctx), rec, w.kRaw(), w.fRaw())
}

test('recovery 18a: a half-done switch is undone in both stores', async () => {
  const w = await twoStores()
  const before = w.snapshot()
  await seedJournal(w, 'a', 'b')
  w.putK(itemOf('b', { rest: REST_K }))
  w.putF(itemOf('b', { rest: REST_F }))
  // killed after the file write, before the config write: the config still names the original
  await ops.saveActive(w.ctx)
  expect(w.kRaw()).toBe(before.k)
  expect(w.fRaw()).toBe(before.f)
  expect(w.jsonOa()).toEqual(oaOf('a'))
  expect(w.undoLeftovers()).toEqual([])
})

test('recovery 18b: a refresh after the crash counts as committed', async () => {
  const w = await twoStores()
  await seedJournal(w, 'a', 'b')
  w.putK(itemOf('b', { rest: REST_K }))
  const newer = itemOf('b-refreshed', { rest: REST_F, uuid: 'uuid-b', expires: 2100000000000 })
  w.putF(newer)
  expect(await journal.recover(w.ctx, makeKeychain(w.ctx))).toBe(true)
  expect(w.k()?.claudeAiOauth).toEqual(itemOf('b').claudeAiOauth)
  expect(w.f()?.claudeAiOauth).toEqual(newer.claudeAiOauth)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect(w.undoLeftovers()).toEqual([])
})

test('recovery 18c: a locked keychain keeps the journal', async () => {
  const w = await twoStores()
  await seedJournal(w, 'a', 'b')
  w.putF(itemOf('b', { rest: REST_F }))
  w.setLocked(true)
  expect((await fails(ops.saveActive(w.ctx))).code).toBe('keychain_locked')
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).not.toBeNull()
})

// ---------- save-active ----------

const activeA = async (expires = 50): Promise<World> => {
  const w = new World()
  await w.add('a', 'work', { uuid: 'uuid-a', expires })

  return w
}

test('save-active 19a: a live login of the same account is an independent chain', async () => {
  const w = await activeA()
  w.putK(itemOf('a-old', { rest: REST_K, uuid: 'uuid-a', expires: 100 }))
  w.putF(itemOf('a-new', { rest: REST_F, uuid: 'uuid-a', expires: 200 }))
  await stateMod.txn(w.ctx, s => {
    s.pendingKeychainSync = { label: 'work', at: '2026-01-01T00:00:00Z' }
  })
  const kBefore = w.kRaw()
  const r = await ops.saveActive(w.ctx)
  expect(r.synced).toEqual([])
  expect(w.kRaw()).toBe(kBefore) // never overwritten: a session refreshes it by itself
  expect(w.state().pendingKeychainSync).toBeNull() // the keychain holds the active account
})

test('save-active 19a2: a store on another account is brought up', async () => {
  const w = new World()
  await w.add('a', 'work')
  await w.add('b', 'personal')
  w.putJson(oaOf('a'))
  w.putK(itemOf('b', { rest: REST_K, uuid: 'uuid-b' }))
  w.putF(itemOf('a2', { rest: REST_F, uuid: 'uuid-a', expires: 1950000000000 }))
  await stateMod.txn(w.ctx, s => {
    s.pendingKeychainSync = { label: 'work', at: '2026-01-01T00:00:00Z' }
  })
  const r = await ops.saveActive(w.ctx)
  expect(r.synced).toEqual(['keychain'])
  expect(w.k()?.claudeAiOauth).toEqual(w.f()?.claudeAiOauth)
  expect(w.k()?.pluginSecrets).toEqual(REST_K.pluginSecrets)
  expect(w.state().pendingKeychainSync).toBeNull()
})

test('save-active 19a3: an ended login is repaired', async () => {
  const w = await activeA()
  const ended = itemOf('gone', { rest: REST_F, uuid: 'uuid-a' })
  ;(ended.claudeAiOauth as JsonObject).refreshToken = ''
  w.putK(itemOf('a-new', { rest: REST_K, uuid: 'uuid-a', expires: 200 }))
  w.putF(ended)
  const r = await ops.saveActive(w.ctx)
  expect(r.synced).toEqual(['file'])
  expect(w.f()?.claudeAiOauth).toEqual(w.k()?.claudeAiOauth)
  expect(w.f()?.mcpOAuth).toEqual(REST_F.mcpOAuth)
})

test('save-active 19a4: extra pieces of the losing store are kept', async () => {
  const w = await activeA()
  const k = itemOf('a-old', { rest: REST_K, uuid: 'uuid-a', expires: 100 })
  k.trustedDeviceToken = 'FAKE-TDT'
  w.putK(k)
  w.putF(itemOf('a-new', { rest: REST_F, uuid: 'uuid-a', expires: 200, design: false }))
  await ops.saveActive(w.ctx)
  expect(await w.piece('work', 'trustedDeviceToken')).not.toBeNull()
})

test('save-active 19b: an unsaved login is never overwritten', async () => {
  const w = await activeA()
  w.putK(itemOf('z', { rest: REST_K, uuid: 'uuid-unknown', expires: 100 }))
  w.putF(itemOf('a-new', { rest: REST_F, uuid: 'uuid-a', expires: 200 }))
  const before = w.kRaw()
  const r = await ops.saveActive(w.ctx)
  expect(r.synced).toEqual([])
  expect(w.kRaw()).toBe(before)
})

test('save-active 19c: a locked keychain saves to the file copy only', async () => {
  const w = await activeA()
  await w.vault().enableMirror()
  w.putF(itemOf('a-new', { rest: REST_F, uuid: 'uuid-a', expires: 200 }))
  w.setLocked(true)
  w.host.calls.length = 0
  const r = await ops.saveActive(w.ctx)
  expect(r.saved).toBe(true)
  expect(r.synced).toEqual([])
  expect(w.host.calls.some(c => c.argv[1] === '-i' && (c.stdin ?? '').includes(`-s "${w.cfg.claudeService}"`))).toBe(false)
  const copy = await w.vault().fileCopy('work')
  expect(copy?.hash).toBe(w.state().accounts.work.hash)
  expect(JSON.parse(copy?.pieces.claudeAiOauth ?? '{}').refreshToken).toBe('FAKE-REFRESH-a-new')
})

test('vault 20: backfill, read_label and remove', async () => {
  const w = new World()
  await w.add('a', 'work')
  const v = w.vault()
  expect(await v.mirrorOn()).toBe(false)
  expect(await v.fileCopy('work')).toBeNull()
  w.putF(itemOf('a'))
  await v.backfill(await stateMod.load(w.ctx))
  expect(await v.fileCopy('work')).toBeNull() // opt-in: nothing is mirrored before the user asks
  await v.enableMirror()
  const st = await stateMod.load(w.ctx)
  await v.backfill(st)
  const p = w.cfg.mirrorDir + '/work.json'
  expect(w.host.fileMode(p)).toBe(0o600)
  expect(w.host.fileMode(w.cfg.mirrorDir)).toBe(0o700)
  expect((await v.fileCopy('work'))?.hash).toBe(st.accounts.work?.hash)
  // the keychain copy goes stale: the file copy that matches the saved hash wins
  w.host.keychain.set(w.host.kcKey(w.cfg.keychain, SVC, 'work:claudeAiOauth'), JSON.stringify(loginOf('stale').claudeAiOauth))
  const entry = st.accounts.work
  if (entry === undefined) throw new Error('no entry')
  const got = await w.vault().readLabel('work', entry)
  expect(JSON.parse(got.claudeAiOauth ?? '{}').refreshToken).toBe('FAKE-REFRESH-a')
  // remove from a session that cannot open the keychain
  w.setLocked(true)
  expect((await fails(ops.remove(w.ctx, 'work'))).code).toBe('keychain_locked')
})

test('list 21: list and status report the stores', async () => {
  const w = await twoStores()
  const l = await ops.listAccounts(w.ctx)
  expect(l.stores).toEqual({ keychain: 'present', file: 'present' })
  expect(l.pendingKeychainSync).toBeNull()
  w.setLocked(true)
  w.host.nodes.delete(w.fpath)
  expect((await ops.status(w.ctx)).stores).toEqual({ keychain: 'unreachable', file: 'absent' })
  w.setLocked(false)
  w.host.keychain.delete(w.kcKey)
  expect((await ops.listAccounts(w.ctx)).stores.keychain).toBe('absent')
})

// ======================================================================================
// test_resilience
// ======================================================================================

const resTwo = async (): Promise<World> => {
  const w = new World()
  await w.addAccount('a', 'work')
  await w.addAccount('b', 'personal') // personal is active

  return w
}

test('mismatch: refuses to save another account\'s login over a label', async () => {
  const w = await resTwo()
  const savedBefore = await w.pieces('work')
  w.seedClaude(fullItem('b'), oaOf('a')) // the keychain holds personal's login while the config still names work
  expect((await fails(sw(w, 'personal'))).code).toBe('login_mismatch')
  expect(await w.pieces('work')).toEqual(savedBefore)
})

test('mismatch: save-active keeps the rotated login and a backup', async () => {
  const w = await resTwo()
  const rotated = fullItem('b2')
  w.seedClaude(rotated, oaOf('b'))
  const r = await ops.saveActive(w.ctx)
  expect([r.saved, r.label]).toEqual([true, 'personal'])
  expect(await w.savedLogin('personal')).toEqual(rotated.claudeAiOauth)
  expect(await w.piece('personal', PREV)).not.toBeNull()
  expect((await ops.saveActive(w.ctx)).saved).toBe(false)
})

test('crash: a killed switch is undone by the next run', async () => {
  const w = await resTwo()
  const itemBefore = w.kRaw()
  const jsonBefore = w.jsonRaw()
  w.cfg.fault = 'crash_after_item_verify'
  await crashes(sw(w, 'work'))
  expect(w.kRaw()).not.toBe(itemBefore) // half done
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).not.toBeNull()
  w.cfg.fault = null
  w.age()
  await ops.saveActive(w.ctx)
  expect(w.kRaw()).toBe(itemBefore)
  expect(w.jsonRaw()).toBe(jsonBefore)
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).toBeNull()
  expect(w.host.keychain.has(w.host.kcKey(w.cfg.keychain, SVC, '_undo:item'))).toBe(false)
  expect((await sw(w, 'work')).to).toBe('work')
})

test('crash: killed after the file write is undone in both stores', async () => {
  const w = await resTwo()
  w.putF(fullItem('b'))
  const [kBefore, fBefore, jsonBefore] = [w.kRaw(), w.fRaw(), w.jsonRaw()]
  w.cfg.fault = 'crash_after_file_verify' // dies right after the file write
  await crashes(sw(w, 'work'))
  expect(w.kRaw()).not.toBe(kBefore)
  expect(w.fRaw()).not.toBe(fBefore)
  expect(w.host.fileText(w.cfg.stateDir + '/undo-credentials.json')).not.toBeNull()
  w.cfg.fault = null
  w.age()
  await ops.saveActive(w.ctx)
  expect([w.kRaw(), w.fRaw(), w.jsonRaw()]).toEqual([kBefore, fBefore, jsonBefore])
  expect(w.undoLeftovers()).toEqual([])
})

test('deadline: a switch that takes too long is undone', async () => {
  const w = await resTwo()
  const itemBefore = w.kRaw()
  const jsonBefore = w.jsonRaw()
  w.putF(fullItem('b'))
  const fBefore = w.fRaw()
  let done = false
  // the first write to Claude's item takes a minute
  w.host.runHandlers.push((argv, opts) => {
    if (!done && argv[1] === '-i' && (opts.stdin ?? '').includes(`-s "${w.cfg.claudeService}"`)) {
      done = true
      w.host.clock += 61000
    }

    return undefined
  })
  const e = await fails(sw(w, 'work'))
  expect(e.code).toBe('rolled_back')
  expect([w.kRaw(), w.fRaw(), w.jsonRaw()]).toEqual([itemBefore, fBefore, jsonBefore])
  expect(w.undoLeftovers()).toEqual([])
})

test('add: replacing with another account drops the old token', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  expect(await w.piece('work', TOKEN)).not.toBeNull()
  w.seedClaude(fullItem('c'), oaOf('c'))
  const r = await ops.add(w.ctx, 'work', true)
  expect(r.hasToken).toBe(false)
  expect(w.state().probes.work).toBeUndefined()
  expect(await w.piece('work', TOKEN)).toBeNull()
})

test('add: a key of another organization is refused', async () => {
  const w = new World()
  w.seedClaude(fullItem('a'), oaOf('a'))
  await ops.add(w.ctx, 'work', false)
  const wrong = 'sk-ant-FAKE-TOKEN-OK-ORG-zzz-' + 'x'.repeat(24)
  expect((await fails(ops.storeToken(w.ctx, 'work', 'org-a', wrong, 'a@example.test', false, null))).code).toBe('wrong_account')
  expect(await w.piece('work', TOKEN)).toBeNull()
  const right = 'sk-ant-FAKE-TOKEN-OK-ORG-a-' + 'x'.repeat(24)
  const r = await ops.storeToken(w.ctx, 'work', 'org-a', right, 'a@example.test', false, null)
  expect(r.label).toBe('work')
})

test('add: an unreachable API stores no key', async () => {
  const w = new World()
  w.seedClaude(fullItem('a'), oaOf('a'))
  await ops.add(w.ctx, 'work', false)
  w.host.fetchHandler = null
  expect((await fails(ops.storeToken(w.ctx, 'work', 'org-a', TOKENS.OK, 'a@example.test', false, null))).code).toBe('network')
  expect(await w.piece('work', TOKEN)).toBeNull()
})

test('add: remove cleans pieces that have no state entry', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  const st = w.state()
  delete st.accounts.work
  w.host.putFile(w.cfg.stateDir + '/state.json', JSON.stringify(st))
  expect((await ops.remove(w.ctx, 'work')).removed).toBe('work')
  expect(await w.piece('work', 'claudeAiOauth')).toBeNull()
})

test('pinned base: outside test mode the environment and the config cannot move the key', async () => {
  const host = new FakeHost()
  host.env.CLAUDE_ACCOUNTS_API_BASE = 'https://attacker.example'
  host.env.CLAUDE_ACCOUNTS_STORE_SERVICE = 'x'
  const cfg = await resolveConfig(host)
  expect(cfg.apiBase).toBe(PINNED_API_BASE)
  expect(cfg.storeService).toBe('claude-accounts')
  // and the probe ignores any other base when not in test mode
  host.fetchHandler = () => ({ status: 200, headers: {} })
  await probeTokenOrg({ host, cfg: { ...testConfig(host), testMode: false, apiBase: 'https://other.example' } }, TOKENS.OK)
  expect(host.fetches[0]?.url).toBe(PINNED_API_BASE + '/v1/messages')
})

// ======================================================================================
// test_hardening
// ======================================================================================

test('hardening: a committed switch is not undone', async () => {
  // killed between the config write and the journal removal
  const w = await twoStores()
  await seedJournal(w, 'a', 'b')
  w.putK(itemOf('b', { rest: REST_K }))
  w.putF(itemOf('b', { rest: REST_F }))
  w.putJson(oaOf('b'))
  expect(await journal.recover(w.ctx, makeKeychain(w.ctx))).toBe(true)
  expect([rt(w.k()), rt(w.f())]).toEqual(['FAKE-REFRESH-b', 'FAKE-REFRESH-b'])
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect(w.undoLeftovers()).toEqual([])
})

test('hardening: a failed journal removal keeps the switch', async () => {
  const w = await twoStores()
  const remove = w.host.remove.bind(w.host)
  w.host.remove = async (p: string) => {
    if (p.endsWith('journal.json')) throw new Error('x')

    return remove(p)
  }
  await sw(w, 'personal')
  expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).not.toBeNull()
  w.host.remove = remove
  await ops.saveActive(w.ctx)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect(rt(w.k())).toBe('FAKE-REFRESH-b')
  expect(w.undoLeftovers()).toEqual([])
})

test('hardening: keychain written, then the file refreshed as the original account', async () => {
  const w = await twoStores()
  await seedJournal(w, 'a', 'b')
  w.putK(itemOf('b', { rest: REST_K })) // the switch wrote K, then died
  w.putF(itemOf('a-refreshed', { rest: REST_F, uuid: 'uuid-a', expires: 2100000000000 })) // a daemon refreshed the ORIGINAL account in F
  const beforeF = w.fRaw()
  await journal.recover(w.ctx, makeKeychain(w.ctx))
  expect(rt(w.k())).toBe('FAKE-REFRESH-a') // K is back on the original account
  expect(w.fRaw()).toBe(beforeF) // the refreshed file is never overwritten
  expect(w.jsonOa()).toEqual(oaOf('a')) // the config never names a different account
  expect(w.undoLeftovers()).toEqual([])
})

test('hardening: a target refreshed in one store finishes forward and heals', async () => {
  const w = await twoStores()
  await seedJournal(w, 'a', 'b')
  w.putK(itemOf('a', { rest: REST_K })) // K still the original
  w.putF(itemOf('b-refreshed', { rest: REST_F, uuid: 'uuid-b', expires: 2100000000000 }))
  await ops.saveActive(w.ctx)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect(rt(w.f())).toBe('FAKE-REFRESH-b-refreshed')
  expect(rt(w.k())).toBe('FAKE-REFRESH-b-refreshed') // healed by the sync
  expect((await w.savedLogin('personal')).refreshToken).toBe('FAKE-REFRESH-b-refreshed')
  expect(w.undoLeftovers()).toEqual([])
})

test('hardening: rollback order is keychain, then file, then config', async () => {
  const w = await twoStores()
  w.host.calls.length = 0
  w.cfg.fault = 'json_write'
  expect((await fails(sw(w, 'personal'))).code).toBe('rolled_back')
  const events: string[] = []
  for (const c of w.host.calls) {
    if (c.argv[1] === '-i' && (c.stdin ?? '').includes(`-s "${w.cfg.claudeService}"`)) events.push('K')
    else if (c.argv[0] === '<writeFileAtomic>' && c.argv[1] === w.fpath) events.push('F')
    else if (c.argv[0] === '<writeFileAtomic>' && c.argv[1] === w.cfg.claudeJson) events.push('J')
  }
  expect(events.slice(-3)).toEqual(['K', 'F', 'J'])
})

test('legacy: a newer login without ids is never dropped', async () => {
  const w = await twoStores()
  w.putF(itemOf('a2', { rest: REST_F, expires: 1950000000000 })) // no ids, newer than the saved copy
  const before = w.snapshot()
  expect((await fails(sw(w, 'personal'))).code).toBe('unsaved_active')
  expect(w.snapshot()).toEqual(before)
})

test('legacy: an older login without ids is dropped', async () => {
  const w = await twoStores()
  w.putF(itemOf('a-old', { rest: REST_F, expires: 5 }))
  await sw(w, 'personal')
  expect(rt(w.f())).toBe('FAKE-REFRESH-b')
})

test('legacy: save-active never overwrites a guess', async () => {
  const w = await twoStores()
  w.putF(itemOf('a2', { rest: REST_F, expires: 1950000000000 }))
  const before = w.fRaw()
  const r = await ops.saveActive(w.ctx)
  expect(r.synced).toEqual([])
  expect(w.fRaw()).toBe(before)
})

test('mirror: off by default, and a locked switch says so', async () => {
  const w = await twoStores({ locked: true })
  const e = await fails(sw(w, 'personal'))
  expect(e.code).toBe('vault_locked')
  expect(/terminal|background|command/i.test(e.message)).toBe(false)
  expect(e.message.includes('Mac keychain')).toBe(true)
})

test('mirror: holds only what a switch needs', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  await w.vault().enableMirror()
  await w.add('a', 'work')
  w.host.keychain.set(w.host.kcKey(w.cfg.keychain, SVC, 'work:' + TOKEN), JSON.stringify({ token: 'FAKE-SETUP' }))
  await w.vault().backfill(await stateMod.load(w.ctx))
  const raw = w.host.fileText(w.cfg.mirrorDir + '/work.json') ?? ''
  expect(raw.includes('FAKE-SETUP')).toBe(false)
  expect(raw.includes(PREV)).toBe(false)
  expect(w.cfg.mirrorDir.startsWith(w.cfg.claudeDir)).toBe(false)
  expect(w.host.fileMode(w.cfg.mirrorDir)).toBe(0o700)
})

test('mirror: goes away when the file is gone', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  await w.vault().enableMirror()
  await w.add('a', 'work')
  expect(w.host.nodes.has(w.cfg.mirrorDir)).toBe(true)
  w.host.nodes.delete(w.fpath)
  await w.vault().backfill(await stateMod.load(w.ctx))
  expect(w.host.nodes.has(w.cfg.mirrorDir)).toBe(false)
  expect(await w.vault().mirrorOn()).toBe(false)
})

test('mirror: a symlinked folder is refused', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  const target = w.host.home + '/elsewhere'
  w.host.mkdirSync(target)
  w.host.symlink(w.cfg.mirrorDir, target)
  expect((await fails(w.vault().enableMirror())).code).toBe('unsupported')
})

test('mirror: pieces written while locked win and are written back', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  await w.vault().enableMirror()
  await w.add('a', 'work')
  // a keychain-locked session saves a newer login of the active account
  w.putF(itemOf('a-new', { rest: REST_F, uuid: 'uuid-a', expires: 1950000000000 }))
  w.setLocked(true)
  await ops.saveActive(w.ctx)
  w.setLocked(false)
  const st = await stateMod.load(w.ctx)
  const entry = st.accounts.work
  if (entry === undefined) throw new Error('no entry')
  const eff = await w.vault().readLabel('work', entry)
  expect(JSON.parse(eff.claudeAiOauth ?? '{}').refreshToken).toBe('FAKE-REFRESH-a-new')
  // the keychain still holds the old copy until a session that can open it writes it back
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a')
  await ops.saveActive(w.ctx)
  expect((await w.savedLogin('work')).refreshToken).toBe('FAKE-REFRESH-a-new')
  expect((await w.vault().fileCopy('work'))?.dirty).toEqual([])
})

test('mirror: a probe from a locked session says the key is locked', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  await w.vault().enableMirror()
  await w.add('a', 'work')
  w.setLocked(true)
  expect((await ops.probeOne(w.ctx, 'work')).probe.error?.code).toBe('token_locked')
})

test('mirror: the mirror command', async () => {
  const w = new World()
  w.putF(itemOf('a', { expires: 1 }))
  await w.add('a', 'work')
  expect((await ops.mirror(w.ctx, 'on')).mirror).toBe(true)
  expect(w.host.nodes.has(w.cfg.mirrorDir + '/work.json')).toBe(true)
  expect((await ops.listAccounts(w.ctx)).mirror).toBe(true)
  expect((await ops.mirror(w.ctx, 'off')).mirror).toBe(false)
  expect(w.host.nodes.has(w.cfg.mirrorDir)).toBe(false)
  w.host.nodes.delete(w.fpath)
  expect((await fails(ops.mirror(w.ctx, 'on'))).code).toBe('mirror_not_needed')
})

// ======================================================================================
// test_accounts
// ======================================================================================

test('accounts: a stored key shows in the list and is never in it', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  const r = await ops.storeToken(w.ctx, 'work', 'org-a', TOKENS.OK, 'a@example.test', false, null)
  expect(r.probe.ok).toBe(true)
  const p = await w.pieces('work')
  expect(p.claudeAiOauth).not.toBeNull()
  expect(p.designOauth).not.toBeNull()
  expect(p.oauthAccount).not.toBeNull()
  expect(p.hybridOauth).toBeNull()
  expect(JSON.parse(p.setupToken ?? '{}').token).toBe(TOKENS.OK)
  const l = await ops.listAccounts(w.ctx)
  const acc = l.accounts[0]
  expect(acc?.subscription).toBe('max')
  expect(Boolean(acc?.hasLogin && acc?.hasToken)).toBe(true)
  expect(acc?.probe?.fiveHour?.pct).toBe(42)
  expect(JSON.stringify(l).includes('setupToken')).toBe(false)
  expect(JSON.stringify(l).includes(TOKENS.OK)).toBe(false)
})

test('accounts: errors', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  // duplicate account under another label
  const dup = await fails(ops.add(w.ctx, 'other', false))
  expect(dup.code).toBe('duplicate_account')
  expect(dup.message.includes('work')).toBe(true)
  // label exists
  w.seedClaude(fullItem('b'), oaOf('b'))
  expect((await fails(ops.add(w.ctx, 'work', false))).code).toBe('label_exists')
  // bad label
  expect((await fails(ops.add(w.ctx, 'Bad Label', false))).code).toBe('bad_label')
  // not signed in
  w.host.nodes.delete(w.cfg.claudeJson)
  expect((await fails(ops.add(w.ctx, 'x1', false))).code).toBe('not_signed_in')
})

test('accounts: list shows the active and the unsaved account', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  await w.addAccount('b', 'personal')
  const l = await ops.listAccounts(w.ctx)
  expect(l.active).toBe('personal')
  expect(l.accounts.map(a => a.label)).toEqual(['work', 'personal']) // saved order
  expect(Object.fromEntries(l.accounts.map(a => [a.label, a.isActive]))).toEqual({ personal: true, work: false })
  expect(l.activeUnsaved).toBeNull()
  const s = await ops.status(w.ctx)
  expect([s.active, s.isSaved, s.email]).toEqual(['personal', true, 'b@example.test'])
  w.seedClaude(fullItem('c'), oaOf('c'))
  const l2 = await ops.listAccounts(w.ctx)
  expect(l2.active).toBeNull()
  expect(l2.activeUnsaved).toEqual({ email: 'c@example.test' })
  expect(l2.signedIn).toBe(true)
})

test('accounts: probes', async () => {
  const w = new World()
  await w.addAccount('a', 'work', { token: 'OK' })
  await w.addAccount('b', 'personal', { token: 'LIMIT' })
  await w.addAccount('c', 'third', { token: null })
  await w.putToken('third', TOKENS.BAD)
  await w.addAccount('d', 'fourth', { token: 'OK' })
  const p1 = (await ops.probeOne(w.ctx, 'work')).probe
  expect([p1.ok, p1.status]).toEqual([true, 'allowed'])
  const p2 = (await ops.probeOne(w.ctx, 'personal')).probe
  expect([p2.ok, p2.status, p2.fiveHour?.pct]).toEqual([true, 'rejected', 100])
  const p3 = (await ops.probeOne(w.ctx, 'third')).probe
  expect([p3.ok, p3.error?.code]).toEqual([false, 'token_invalid'])
  // token missing: remove the setupToken piece
  await makeKeychain(w.ctx).pieceDelete('fourth', TOKEN)
  const all = await ops.probeAll(w.ctx)
  expect(all.probes.fourth?.error?.code).toBe('token_missing')
  expect(all.probes.work?.fiveHour?.pct).toBe(42)
  expect(Object.keys(all.probes).sort()).toEqual(['fourth', 'personal', 'third', 'work'])
  const l = await ops.listAccounts(w.ctx)
  expect(l.lastProbeAt).not.toBeNull()
  expect(l.accounts.find(a => a.label === 'work')?.probe?.ok).toBe(true)
})

test('two matching checks flag only the accounts whose usage and resets track together', async () => {
  const w = new World()
  for (const label of ['one', 'two', 'three']) {
    await w.addAccount(label, label, { token: null })
    await w.putToken(label, TOKENS.OK)
  }
  let pct = '0.17'
  const reset = Math.floor(w.host.clock / 1000) + 3600
  const headers = {
    'anthropic-ratelimit-unified-5h-reset': String(reset),
    'anthropic-ratelimit-unified-7d-reset': String(reset + 86400),
    'anthropic-ratelimit-unified-7d-utilization': '0.51',
  }
  w.host.fetchHandler = () => ({ status: 200, headers: { ...headers, 'anthropic-ratelimit-unified-5h-utilization': pct } })
  await ops.probeAll(w.ctx)
  expect(w.state().probes.one?.matchedLabels).toBeUndefined()
  w.host.clock += 60000
  pct = '0.19'
  await ops.probeAll(w.ctx)
  expect(w.state().probes.one?.matchedLabels).toEqual(['three', 'two'])
  expect(w.state().probes.two?.matchedLabels).toEqual(['one', 'three'])
  w.host.clock += 60000
  await w.putToken('two', TOKENS.LIMIT)
  w.host.fetchHandler = (_, init) => ({
    status: 200,
    headers: {
      ...headers,
      'anthropic-ratelimit-unified-5h-utilization': pct,
      'anthropic-ratelimit-unified-5h-reset': String(reset + (init.headers.authorization?.includes('LIMIT') ? 60 : 0)),
    },
  })
  await ops.probeAll(w.ctx)
  expect(w.state().probes.one?.matchedLabels).toEqual(['three'])
  expect(w.state().probes.two?.matchedLabels).toBeUndefined()
  w.host.clock += 60000
  w.host.fetchHandler = null
  await ops.probeAll(w.ctx)
  expect(w.state().probes.one?.matchedLabels).toBeUndefined()
})

test('a failed replacement preserves the working key and the saved login', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  const before = await w.pieces('work')
  const wrong = 'FAKE-TOKEN-OK-ORG-wrong'
  expect((await fails(ops.storeToken(w.ctx, 'work', 'org-a', wrong, 'a@example.test', true, null))).code).toBe('wrong_account')
  expect(await w.pieces('work')).toEqual(before)
  const right = 'FAKE-TOKEN-OK-ORG-a'
  await ops.storeToken(w.ctx, 'work', 'org-a', right, 'a@example.test', true, null)
  const after = await w.pieces('work')
  expect(after[TOKEN]).not.toEqual(before[TOKEN])
  expect({ ...after, [TOKEN]: before[TOKEN] }).toEqual(before)
})

test('a slow batch preserves a newer reading written by another session', async () => {
  const w = new World()
  await w.addAccount('a', 'first', { token: 'OK' })
  await w.addAccount('b', 'second', { token: 'OK' })
  const reply = apiHandler(w.host)
  let calls = 0
  w.host.fetchHandler = async (url, init) => {
    if (++calls === 2) {
      w.host.clock += 2000
      await ops.probeOne(w.ctx, 'first')
    } else if (calls === 3) {
      return { status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.71' } }
    }

    return reply(url, init)
  }
  await ops.probeAll(w.ctx)
  const state = await stateMod.load(w.ctx)
  expect(state.probes.first?.fiveHour?.pct).toBe(71)
  expect(state.probes.second?.fiveHour?.pct).toBe(42)
})

test('accounts: an expired key makes no request', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  await w.putToken('work', TOKENS.OK, '2020-01-01T00:00:00Z')
  const n = w.host.fetches.length
  expect((await ops.probeOne(w.ctx, 'work')).probe.error?.code).toBe('token_expired')
  expect(w.host.fetches.length).toBe(n)
})

test('accounts: the probe request has the right shape', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  w.host.fetches.length = 0
  await ops.probeOne(w.ctx, 'work')
  expect(w.host.fetches.length).toBe(1)
  const r = w.host.fetches[0]
  expect(r?.init.headers['anthropic-beta']).toBe('oauth-2025-04-20')
  expect(r?.init.headers['anthropic-version']).toBe('2023-06-01')
  expect(r?.init.headers.authorization?.startsWith('Bearer ')).toBe(true)
  const body = JSON.parse(r?.init.body ?? '{}')
  expect([body.max_tokens, body.model]).toEqual([1, 'claude-haiku-4-5'])
})

test('accounts: remove', async () => {
  const w = new World()
  await w.addAccount('a', 'work')
  expect(await w.piece('work', 'claudeAiOauth')).not.toBeNull()
  expect((await ops.remove(w.ctx, 'work')).removed).toBe('work')
  for (const piece of ['claudeAiOauth', 'designOauth', 'oauthAccount', 'setupToken']) expect(await w.piece('work', piece)).toBeNull()
  expect((await ops.listAccounts(w.ctx)).accounts).toEqual([])
  expect((await fails(ops.remove(w.ctx, 'work'))).code).toBe('unknown_label')
})

test('accounts: lease', async () => {
  const w = new World()
  const l = (holder: string, ttl = 600, release = false) => ops.lease(w.ctx, holder, ttl, release)
  expect((await l('A')).leader).toBe(true)
  const b = await l('B')
  expect([b.leader, b.holder]).toEqual([false, 'A'])
  expect((await l('A', 1)).leader).toBe(true)
  expect((await l('B')).leader).toBe(false)
  await w.host.sleep(1200)
  const b2 = await l('B')
  expect([b2.leader, b2.holder]).toEqual([true, 'B'])
  expect((await ops.listAccounts(w.ctx)).lease?.holder).toBe('B')
  const a = await l('A', 600, true)
  expect([a.leader, a.holder]).toEqual([false, 'B'])
  expect((await l('B', 600, true)).holder).toBeNull()
  expect((await l('A')).leader).toBe(true)
})

// ======================================================================================
// test_meta
// ======================================================================================

const three = async (): Promise<World> => {
  const w = new World({ linux: true })
  await w.addAccount('a', 'alpha', { token: null })
  await w.addAccount('b', 'bravo', { token: null })
  await w.addAccount('c', 'charlie', { token: null })

  return w
}
const labelsOf = async (w: World): Promise<string[]> => (await ops.listAccounts(w.ctx)).accounts.map(a => a.label)

test('meta: slug and fallback', () => {
  expect(ops.makeLabel('Jane.Doe+x@example.test', new Set())).toBe('jane-doe-x')
  expect(ops.makeLabel('__x@example.test', new Set())).toBe('x')
  expect(ops.makeLabel('@example.test', new Set())).toBe('account')
  expect(ops.makeLabel(null, new Set())).toBe('account')
  expect(ops.makeLabel('a'.repeat(60) + '@example.test', new Set())).toBe('a'.repeat(24))
  expect(/^[a-z0-9][a-z0-9_-]*$/.test(ops.makeLabel('Ünï@example.test', new Set()))).toBe(true)
})

test('meta: dedupe', async () => {
  const taken = new Set(['bob'])
  expect(ops.makeLabel('bob@example.test', taken)).toBe('bob-2')
  taken.add('bob-2')
  expect(ops.makeLabel('bob@example.test', taken)).toBe('bob-3')
  const all = new Set(['bob', ...Array.from({ length: 98 }, (_, i) => `bob-${i + 2}`)])
  expect(await codeOf(Promise.resolve().then(() => ops.makeLabel('bob@example.test', all)))).toBe('label_exists')
  const long = 'a'.repeat(24)
  const out = ops.makeLabel(long + 'x@example.test', new Set([long]))
  expect(out).toBe(long + '-2')
  ops.checkLabel(out)
})

test('meta: rename validation', async () => {
  const w = await three()
  for (const bad of ['', '   ', 'x'.repeat(41), 'a\x01b', 'a b']) {
    expect(await codeOf(ops.rename(w.ctx, 'alpha', bad))).toBe('bad_name')
  }
  expect((await ops.rename(w.ctx, 'alpha', '  Work laptop  ')).name).toBe('Work laptop')
  await ops.rename(w.ctx, 'alpha', 'x'.repeat(40))
  expect(await codeOf(ops.rename(w.ctx, 'nope', 'x'))).toBe('unknown_label')
  expect((await ops.listAccounts(w.ctx)).accounts[0]?.name).toBe('x'.repeat(40))
})

test('meta: set auto', async () => {
  const w = await three()
  expect((await ops.setAuto(w.ctx, 'bravo', false)).autoSwitch).toBe(false)
  expect((await ops.listAccounts(w.ctx)).accounts.map(a => a.autoSwitch)).toEqual([true, false, true])
  expect((await ops.setAuto(w.ctx, 'bravo', true)).autoSwitch).toBe(true)
})

test('meta: order', async () => {
  const w = await three()
  expect((await ops.setOrder(w.ctx, ['charlie', 'alpha', 'bravo'])).order).toEqual(['charlie', 'alpha', 'bravo'])
  const l = await ops.listAccounts(w.ctx)
  expect(l.accounts.map(a => a.label)).toEqual(['charlie', 'alpha', 'bravo'])
  expect(l.accounts.map(a => a.order)).toEqual([0, 1, 2])
  for (const bad of [['alpha', 'bravo'], ['alpha', 'alpha', 'bravo'], ['alpha', 'bravo', 'charlie', 'x'], ['alpha', 'bravo', 'zulu']]) {
    expect(await codeOf(ops.setOrder(w.ctx, bad))).toBe('usage')
  }
  expect(await labelsOf(w)).toEqual(['charlie', 'alpha', 'bravo'])
})

test('meta: remove renumbers and new accounts go last', async () => {
  const w = await three()
  await ops.setOrder(w.ctx, ['charlie', 'alpha', 'bravo'])
  await ops.remove(w.ctx, 'alpha')
  const l = await ops.listAccounts(w.ctx)
  expect([l.accounts.map(a => a.label), l.accounts.map(a => a.order)]).toEqual([['charlie', 'bravo'], [0, 1]])
  w.seedClaude(fullItem('d'), oaOf('d'))
  await ops.save(w.ctx)
  const l2 = await ops.listAccounts(w.ctx)
  expect(l2.accounts.map(a => a.label)).toEqual(['charlie', 'bravo', 'd'])
  expect(l2.accounts[2]?.order).toBe(2)
})

test('meta: settings survive a new login', async () => {
  const w = await three()
  await ops.rename(w.ctx, 'bravo', 'Mine')
  await ops.setAuto(w.ctx, 'bravo', false)
  await ops.setOrder(w.ctx, ['bravo', 'alpha', 'charlie'])
  w.seedClaude(fullItem('b2'), oaOf('b'))
  expect((await ops.saveActive(w.ctx)).saved).toBe(true)
  const first = (await ops.listAccounts(w.ctx)).accounts[0]
  expect([first?.label, first?.name, first?.autoSwitch, first?.order]).toEqual(['bravo', 'Mine', false, 0])
})

test('meta: auto-switch refuses an excluded account', async () => {
  const w = await three()
  w.seedClaude(fullItem('a'), oaOf('a'))
  await ops.setAuto(w.ctx, 'bravo', false)
  expect((await fails(sw(w, 'bravo', { auto: true }))).code).toBe('not_auto_target')
  expect((w.cfgObj().oauthAccount as JsonObject).accountUuid).toBe('uuid-a')
  expect((await sw(w, 'bravo')).to).toBe('bravo') // a switch by hand is still allowed
  expect((await sw(w, 'charlie', { auto: true, minGapSec: 0 })).to).toBe('charlie')
})

// ======================================================================================
// test_file_store (no keychain: Linux)
// ======================================================================================

const fileTwo = async (): Promise<World> => {
  const w = new World({ linux: true })
  await w.addAccount('a', 'work')
  await w.addAccount('b', 'personal')
  w.seedClaude(fullItem('a'), oaOf('a')) // work is active

  return w
}
const vaultFile = (w: World, label: string): string | null => w.host.fileText(`${vaultDir(w.cfg)}/${label}.json`)

test('file store: save makes a private vault', async () => {
  const w = new World({ linux: true })
  w.seedClaude(fullItem('a'), oaOf('a'))
  const r = await ops.save(w.ctx)
  expect(r.alreadySaved).toBe(false)
  expect(w.host.fileMode(vaultDir(w.cfg))).toBe(0o700)
  expect(w.host.fileMode(`${vaultDir(w.cfg)}/${r.label}.json`)).toBe(0o600)
  const pieces = JSON.parse(vaultFile(w, r.label) ?? '{}').pieces
  expect('claudeAiOauth' in pieces).toBe(true)
  expect('oauthAccount' in pieces).toBe(true)
  const l = await ops.listAccounts(w.ctx)
  expect([l.storeKind, l.stores.keychain, l.mirror, l.active]).toEqual(['file', 'unsupported', false, r.label])
  // saving again only refreshes the saved copy
  expect((await ops.save(w.ctx)).alreadySaved).toBe(true)
})

test('file store: a switch rewrites only the credentials file and the config', async () => {
  const w = await fileTwo()
  const vaultBefore = { work: vaultFile(w, 'work'), personal: vaultFile(w, 'personal') }
  const r = await sw(w, 'personal')
  expect(r.stores?.keychain).toBe('unsupported')
  expect(w.f()?.claudeAiOauth).toEqual(fullItem('b').claudeAiOauth)
  expect(w.jsonOa()).toEqual(oaOf('b'))
  expect(w.host.fileMode(w.fpath)).toBe(0o600)
  expect({ work: vaultFile(w, 'work'), personal: vaultFile(w, 'personal') }).toEqual(vaultBefore)
  expect((await w.host.list(w.cfg.claudeDir)).filter(n => !n.endsWith('.lock'))).toEqual(['.credentials.json'])
  const l = await ops.listAccounts(w.ctx)
  expect([l.pendingKeychainSync, l.active]).toEqual([null, 'personal'])
  // the rest of Claude's item is kept
  expect(w.f()?.mcpOAuth).toEqual(fullItem('b').mcpOAuth)
})

test('file store: a switch saves the outgoing rotated login', async () => {
  const w = await fileTwo()
  const a2 = fullItem('a2')
  w.seedClaude(a2, oaOf('a'))
  await sw(w, 'personal')
  expect(await w.savedLogin('work')).toEqual(a2.claudeAiOauth)
})

test('file store: faults roll back', async () => {
  for (const fault of ['file_write', 'file_verify', 'json_write', 'json_verify']) {
    const w = await fileTwo()
    const [fBefore, jBefore] = [w.fRaw(), w.jsonRaw()]
    w.cfg.fault = fault
    expect((await fails(sw(w, 'personal'))).code).toBe('rolled_back')
    expect([w.fRaw(), w.jsonRaw()]).toEqual([fBefore, jBefore])
  }
})

test('file store: a crash is recovered', async () => {
  for (const step of ['file_verify', 'json_write', 'json_verify']) {
    const w = await fileTwo()
    const [fBefore, jBefore] = [w.fRaw(), w.jsonRaw()]
    w.cfg.fault = 'crash_after_' + step
    await crashes(sw(w, 'personal'))
    expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).not.toBeNull()
    w.cfg.fault = null
    w.age()
    await ops.saveActive(w.ctx)
    expect(w.host.fileText(w.cfg.stateDir + '/journal.json')).toBeNull()
    if (step === 'json_verify') {
      // everything was written: the switch is finished forward
      expect(w.jsonOa()).toEqual(oaOf('b'))
      expect(w.f()?.claudeAiOauth).toEqual(fullItem('b').claudeAiOauth)
    } else {
      // cut short: undone
      expect([w.fRaw(), w.jsonRaw()]).toEqual([fBefore, jBefore])
      expect((await sw(w, 'personal')).to).toBe('personal')
    }
  }
})

test('file store: a switch with no credentials file creates one', async () => {
  const w = await fileTwo()
  w.host.nodes.delete(w.fpath)
  w.host.nodes.delete(w.cfg.claudeJson)
  await sw(w, 'personal')
  expect(w.host.fileMode(w.fpath)).toBe(0o600)
  expect((w.cfgObj().oauthAccount as JsonObject).accountUuid).toBe('uuid-b')
  // undo of that case: the file did not exist before
  w.host.nodes.delete(w.fpath)
  w.host.nodes.delete(w.cfg.claudeJson)
  w.cfg.fault = 'json_verify'
  expect((await fails(sw(w, 'work'))).code).toBe('rolled_back')
  expect(w.host.nodes.has(w.fpath)).toBe(false)
})

test('file store: remove deletes the vault file', async () => {
  const w = await fileTwo()
  expect(vaultFile(w, 'personal')).not.toBeNull()
  await ops.remove(w.ctx, 'personal')
  expect(vaultFile(w, 'personal')).toBeNull()
  expect(vaultFile(w, 'work')).not.toBeNull()
})

test('file store: the mirror is not needed', async () => {
  const w = await fileTwo()
  const e = await fails(ops.mirror(w.ctx, 'on'))
  expect(e.code).toBe('mirror_not_needed')
  expect(e.message.includes('private file')).toBe(true)
  const s = await ops.mirror(w.ctx, 'status')
  expect([s.mirror, s.supported, s.denyRule]).toEqual([false, false, `Read(${vaultDir(w.cfg)}/**)`])
  expect((await ops.mirror(w.ctx, 'off')).mirror).toBe(false)
  expect(vaultFile(w, 'work')).not.toBeNull() // the vault is never touched by mirror off
})

test('file store: a key lives in the vault and the probe reads it', async () => {
  const w = await fileTwo()
  expect(await w.piece('work', TOKEN)).not.toBeNull()
  expect((await ops.probeOne(w.ctx, 'work')).probe.fiveHour?.pct).toBe(42)
})

test('file store: doctor', async () => {
  const w = await fileTwo()
  const d = await ops.doctor(w.ctx)
  expect([d.storeKind, d.accounts, d.stores.keychain, d.journalPending, d.version]).toEqual(['file', 2, 'unsupported', false, '2.0.7'])
})

// ======================================================================================
// test_token_capture (on scripted spawn output)
// ======================================================================================

const NEW = 'sk-ant-oat01-FAKE-TOKEN-OK-ORG-a-NEWKEY-' + 'q'.repeat(40)
const OTHER_ORG = 'sk-ant-oat01-FAKE-TOKEN-OK-ORG-zzz-' + 'q'.repeat(40)
const URL_A = 'https://claude.ai/oauth/authorize?code=true&client_id=fake&state=abc'

type Mode = 'ok' | 'linger' | 'fail' | 'policy' | 'hang'
const scriptFor = (mode: Mode, token = NEW): SpawnScript => {
  const o = (text: string, afterMs?: number) => ({ stream: 'stdout' as const, text, afterMs })
  const head = [
    o('\x1b[2J\x1b[H\x1b[1mSign in\x1b[0m\r\n'),
    o('Open: \x1b]8;;' + URL_A + '\x1b\\' + URL_A + '\x1b]8;;\x1b\\ \r\n'),
    o('Also: https://evil.example.com/steal and ' + URL_A + '\r\n'),
  ]
  if (mode === 'policy') {
    return { chunks: [...head, o('setup-token creates a long-lived Claude.ai subscription token, which this policy does not permit.\r\n')], end: { code: 1, signal: null } }
  }
  if (mode === 'fail') return { chunks: head, end: { code: 1, signal: null }, hang: false }
  if (mode === 'hang') return { chunks: head, end: { code: null, signal: null }, hang: true }
  const half = Math.floor(token.length / 2)
  const tail = [
    o('\x1b[32mYour OAuth token (valid for 1 year):\x1b[0m\r\n\x1b[1m\x1b[33m' + token.slice(0, half), 200),
    o(token.slice(half) + '\x1b[0m\x1b[1B\r\n', 400), // the key arrives in two reads
    o("Store this token securely. You won't be able to see it again.\r\n"),
    o('Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=' + token + '\r\n'),
  ]

  return { chunks: [...head, ...tail], end: { code: 0, signal: null }, hang: mode === 'linger' }
}

const tokenWorld = async (): Promise<World> => {
  const w = new World({ linux: true })
  await w.addAccount('a', 'work')
  w.cfg.claudeBin = '/fake/claude'
  w.host.putFile('/fake/claude', '#!/bin/sh\n', 0o755)

  return w
}
const storedToken = async (w: World): Promise<string> => JSON.parse((await w.piece('work', TOKEN)) ?? '{}').token as string
const capture = async (w: World, mode: Mode, token = NEW, timeoutMs = 30000) => {
  w.host.spawnScript = () => scriptFor(mode, token)
  const events: string[] = []
  const urls: string[] = []
  const run = runToken(w.ctx, 'work', {
    timeoutMs,
    onEvent: ev => {
      events.push(ev.event)
      if (ev.event === 'url') urls.push(ev.url)
    },
  })

  return { run, events, urls }
}

test('limit key: the key is stored and the address is an event', async () => {
  const w = await tokenWorld()
  const before = await storedToken(w)
  const { run, events, urls } = await capture(w, 'ok')
  const r = await run
  expect(events).toEqual(['started', 'url', 'verifying'])
  expect(urls).toEqual([URL_A]) // one url event: deduped, and the other host is dropped
  expect(r.label).toBe('work')
  expect(r.probe.ok).toBe(true)
  expect(typeof r.tokenExpiresAt).toBe('string')
  expect(before).not.toBe(NEW)
  expect(await storedToken(w)).toBe(NEW) // whole key, not the half that arrived first
  expect(JSON.stringify(r).includes(NEW)).toBe(false)
  expect(JSON.stringify(await ops.listAccounts(w.ctx)).includes('sk-ant')).toBe(false)
  for (const n of await w.host.list(w.cfg.stateDir)) expect((w.host.fileText(w.cfg.stateDir + '/' + n) ?? '').includes(NEW)).toBe(false)
  expect(w.host.argvText().includes(NEW)).toBe(false)
})

test('limit key: a key with a lingering child still finishes', async () => {
  const w = await tokenWorld()
  const { run } = await capture(w, 'linger')
  await run
  expect(await storedToken(w)).toBe(NEW)
  expect(w.host.spawns[0]?.stopped).toBe(true)
})

test('limit key: the child ends without a key', async () => {
  const w = await tokenWorld()
  const { run } = await capture(w, 'fail')
  let e: HelperError | null = null
  try {
    await run
  } catch (x) {
    e = x as HelperError
  }
  expect(e?.code).toBe('setup_token_failed')
  expect((e?.message ?? '').includes('setup-token')).toBe(false)
})

test('limit key: a policy refusal', async () => {
  const w = await tokenWorld()
  const { run } = await capture(w, 'policy')
  expect((await fails(run)).code).toBe('token_not_allowed')
})

test('limit key: a timeout stops the child', async () => {
  const w = await tokenWorld()
  const { run } = await capture(w, 'hang', NEW, 1000)
  expect((await fails(run)).code).toBe('setup_token_timeout')
  expect(w.host.spawns[0]?.stopped).toBe(true)
})

test('limit key: cancel stops the child', async () => {
  const w = await tokenWorld()
  w.host.spawnScript = () => scriptFor('hang')
  let cancel: () => void = () => undefined
  const cancelled = new Promise<void>(res => {
    cancel = res
  })
  const run = runToken(w.ctx, 'work', {
    timeoutMs: 600000,
    cancelled,
    onEvent: ev => {
      if (ev.event === 'url') cancel()
    },
  })
  expect((await fails(run)).code).toBe('cancelled')
  expect(w.host.spawns[0]?.stopped).toBe(true)
})

test('limit key: a key of another account is not stored', async () => {
  const w = await tokenWorld()
  const before = await storedToken(w)
  const { run } = await capture(w, 'ok', OTHER_ORG)
  const e = await fails(run)
  expect(e.code).toBe('wrong_account')
  expect(e.message.includes('a@example.test')).toBe(true)
  expect(await storedToken(w)).toBe(before)
})

test('limit key: a key with no organization proof is not stored', async () => {
  const w = await tokenWorld()
  const before = await storedToken(w)
  const unproven = 'sk-ant-oat01-FAKE-TOKEN-OK-NONE-' + 'q'.repeat(40)
  const { run } = await capture(w, 'ok', unproven)
  expect((await fails(run)).code).toBe('unconfirmed_account')
  expect(await storedToken(w)).toBe(before)
})

test('limit key: an unreachable API stores nothing', async () => {
  const w = await tokenWorld()
  const before = await storedToken(w)
  w.host.fetchHandler = null
  const { run } = await capture(w, 'ok')
  expect((await fails(run)).code).toBe('network')
  expect(await storedToken(w)).toBe(before)
})

test('limit key: a missing claude and an unknown label', async () => {
  const w = await tokenWorld()
  w.cfg.claudeBin = '/does-not-exist'
  const { run } = await capture(w, 'ok')
  expect((await fails(run)).code).toBe('no_claude')
  w.cfg.claudeBin = '/fake/claude'
  expect((await fails(runToken(w.ctx, 'nope', { timeoutMs: 30000, onEvent: () => undefined }))).code).toBe('unknown_label')
})

test('limit key: the time limit has a range', async () => {
  const w = await tokenWorld()
  for (const bad of [999, 901000]) {
    expect((await fails(runToken(w.ctx, 'work', { timeoutMs: bad, onEvent: () => undefined }))).code).toBe('usage')
  }
})

test('limit key: clean and find', () => {
  const raw = '\x1b[1m\x1b[33m' + NEW + '\x1b[0m\x1b[1BStore this'
  expect(findToken(clean(raw), false)).toBe(NEW)
  // a key cut by a read boundary is not taken until it is complete
  expect(findToken(clean(NEW.slice(0, 50)), false)).toBeNull()
  expect(findToken(clean(NEW.slice(0, 50)), true)).toBe(NEW.slice(0, 50))
  expect(findUrls('see https://claude.com/x?y=1. and http://claude.ai/no and https://claude.ai.evil.test/x')).toEqual(['https://claude.com/x?y=1'])
  expect(findUrls('https://claude.ai/' + 'a'.repeat(2100))).toEqual([])
})

test('limit key: a test config never finds the real claude', async () => {
  const host = new FakeHost()
  const ctx = { host, cfg: testConfig(host, { claudeBin: 'claude' }) }
  expect(await findClaude(ctx)).toBeNull()
})

test('limit key: the child is started with a clean environment', async () => {
  const w = new World()
  const argv = setupTokenArgv(w.ctx, '/opt/x/claude')
  expect(argv[0]).toBe('/usr/bin/env')
  const unset = argv.flatMap((a, i) => (a === '-u' ? [argv[i + 1]] : []))
  expect(unset).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CI'])
  expect(argv.includes('TERM=xterm-256color')).toBe(true)
  expect(argv[argv.length - 1]).toBe('/opt/x/claude')
  const script = argv[argv.indexOf('-c') + 1] ?? ''
  expect(script.includes('/opt/x/claude')).toBe(false)
  const linux = setupTokenArgv({ host: new FakeHost({ platform: 'linux' }), cfg: w.cfg }, '/opt/x/claude')
  expect(linux.includes('CLAUDE_ACCOUNTS_BIN=/opt/x/claude')).toBe(true)
  expect((linux[linux.indexOf('-c') + 1] ?? '').includes('/opt/x/claude')).toBe(false)
})

// ======================================================================================
// test_probe_parse
// ======================================================================================

const P = 'anthropic-ratelimit-unified-'
const NOW_MS = 1800000000000

test('probe parse: fractions, resets and status', () => {
  const r = parseHeaders(
    200,
    {
      [P + '5h-utilization']: '0.425',
      [P + '5h-reset']: '1800003600',
      [P + '5h-status']: 'allowed_warning',
      [P + '7d-utilization']: '0.1',
      [P + '7d-reset']: '1800086400',
      [P + '7d-status']: 'allowed',
      [P + 'status']: 'allowed_warning',
      [P + 'reset']: '1800003600',
      [P + 'representative-claim']: 'five_hour',
    },
    NOW_MS,
  )
  expect(r.ok).toBe(true)
  expect(r.fiveHour?.pct).toBe(42.5)
  expect(r.fiveHour?.resetsAt).toBe('2027-01-15T09:00:00Z')
  expect(r.fiveHour?.status).toBe('allowed_warning')
  expect(r.week?.pct).toBe(10)
  expect(r.status).toBe('allowed_warning')
  expect(r.representativeClaim).toBe('five_hour')
})

test('probe parse: case-insensitive and default status', () => {
  const r = parseHeaders(200, { 'Anthropic-Ratelimit-Unified-5h-Utilization': '0.5' }, NOW_MS)
  expect([r.ok, r.status, r.fiveHour?.pct, r.week]).toEqual([true, 'allowed', 50, null])
})

test('probe parse: 429 rejected', () => {
  const r = parseHeaders(429, { [P + 'status']: 'rejected', [P + '5h-utilization']: '1.0' }, NOW_MS)
  expect([r.ok, r.status, r.fiveHour?.pct]).toEqual([true, 'rejected', 100])
})

test('probe parse: 429 without headers', () => {
  const r = parseHeaders(429, {}, NOW_MS)
  expect([r.ok, r.error?.code]).toEqual([false, 'http_429'])
})

test('probe parse: 401 and 403', () => {
  for (const c of [401, 403]) {
    const r = parseHeaders(c, {}, NOW_MS)
    expect([r.ok, r.error?.code]).toEqual([false, 'token_invalid'])
  }
})

test('probe parse: other code', () => {
  expect(parseHeaders(500, {}, NOW_MS).error?.code).toBe('http_500')
})

test('probe parse: no headers on 200', () => {
  const r = parseHeaders(200, { 'content-type': 'x' }, NOW_MS)
  expect([r.ok, r.error?.code]).toEqual([false, 'no_headers'])
})

test('probe parse: garbage numbers are ignored', () => {
  const r = parseHeaders(200, { [P + '5h-utilization']: 'abc', [P + '5h-reset']: 'zzz', [P + '5h-status']: 'weird', [P + '7d-utilization']: '0.2' }, NOW_MS)
  expect(r.fiveHour).toBeNull()
  expect(r.week?.pct).toBe(20)
  expect(r.ok).toBe(true)
  expect(errorProbe(NOW_MS, 'x', 'y').error?.code).toBe('x')
})

// ======================================================================================
// no secrets anywhere
// ======================================================================================

test('no secrets: every op, fault and refusal leaves the fake secrets out of argv, results, errors and state files', async () => {
  const seen: string[] = [] // results and error messages
  const note = (v: unknown): void => {
    seen.push(JSON.stringify(v ?? null))
  }
  const attempt = async (p: Promise<unknown>): Promise<void> => {
    try {
      note(await p)
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
      seen.push(String((e as Error).message))
    }
  }
  const w = await switchTwo()
  const secrets = new Set<string>(['FAKE-ACCESS-', 'FAKE-REFRESH-', 'FAKE-DESIGN-', 'FAKE-DESIGNREF-', 'FAKE-MCP-1', 'FAKE-PLUGIN-1', ...Object.values(TOKENS)])
  const ops1: (() => Promise<unknown>)[] = [
    () => ops.listAccounts(w.ctx),
    () => ops.status(w.ctx),
    () => ops.probeOne(w.ctx, 'work'),
    () => ops.probeAll(w.ctx),
    () => sw(w, 'personal'),
    () => sw(w, 'work', { auto: true, minGapSec: 0 }),
    () => sw(w, 'work'),
    () => sw(w, 'personal', { expectFrom: 'x' }),
    () => sw(w, 'nope'),
    () => ops.lease(w.ctx, 'H', 600, false),
    () => ops.lease(w.ctx, 'H', 600, true),
    () => ops.add(w.ctx, 'work', false),
    () => ops.add(w.ctx, 'zzz', false),
    () => ops.remove(w.ctx, 'nope'),
    () => ops.storeToken(w.ctx, 'work', null, TOKENS.LIMIT, null, false, null),
    () => ops.storeToken(w.ctx, 'work', null, TOKENS.BAD, null, false, null),
    () => ops.storeToken(w.ctx, 'work', null, 'not-a-token', null, false, null),
  ]
  for (const f of ops1) await attempt(f())
  for (const fault of ['save_outgoing', 'item_write', 'item_verify', 'json_write', 'json_verify']) {
    w.cfg.fault = fault
    await attempt(sw(w, 'personal'))
  }
  w.cfg.fault = null
  await attempt(ops.remove(w.ctx, 'personal'))
  // both stores, and a keychain that refuses every call
  w.putF(fullItem('a'))
  await attempt(ops.add(w.ctx, 'q1', false))
  const again: (() => Promise<unknown>)[] = [() => ops.add(w.ctx, 'q2', false), () => ops.listAccounts(w.ctx), () => ops.status(w.ctx), () => ops.saveActive(w.ctx), () => sw(w, 'work'), () => ops.probeAll(w.ctx)]
  for (const f of again) {
    await attempt(f())
    w.cfg.fault = 'kc_locked'
    await attempt(f())
    w.cfg.fault = null
  }
  const check = (world: World): void => {
    const argv = world.host.argvText()
    const files = [world.host.fileText(world.cfg.stateDir + '/state.json') ?? '', world.host.fileText(world.cfg.stateDir + '/journal.json') ?? '']
    const stdinOf = (world.host.calls.filter(c => c.argv[0] !== '/usr/bin/security' && c.argv[0] !== '<writeFileAtomic>').map(c => c.stdin ?? '')).join('')
    for (const s of secrets) {
      expect(argv.includes(s)).toBe(false)
      expect(stdinOf.includes(s)).toBe(false)
      for (const f of files) expect(f.includes(s)).toBe(false)
      for (const r of seen) expect(r.includes(s)).toBe(false)
    }
  }
  expect(w.host.calls.length > 3).toBe(true)
  check(w)

  const w2 = new World()
  await w2.addAccount('b', 'personal', { item: loginOf('b', { pad: 1500 }) })
  const aItem = fullItem('a')
  aItem.bigUnknown = 'y'.repeat(300)
  await w2.addAccount('a', 'work', { item: aItem })
  await attempt(sw(w2, 'personal'))
  await attempt(ops.listAccounts(w2.ctx))
  check(w2)
})

// ======================================================================================
// new: add-account steps, notice, hold, undo
// ======================================================================================

const flow = (over: Partial<Parameters<typeof nextAddStep>[0]> = {}): Parameters<typeof nextAddStep>[0] => ({
  phase: 'signin',
  startedAt: 1000,
  baselineUuid: 'uuid-a',
  label: null,
  errorCode: null,
  ...over,
})
const st = (over: Partial<StatusResult> = {}): StatusResult => ({
  active: null,
  signedIn: true,
  email: 'b@example.test',
  accountUuid: 'uuid-b',
  isSaved: false,
  stores: { keychain: 'present', file: 'absent' },
  ...over,
})

test('add steps: wait, save, already saved, timeout', () => {
  const t = 1000 + 5000
  expect(nextAddStep(flow(), null, t)).toEqual({ kind: 'wait' }) // status failed this time
  expect(nextAddStep(flow(), st({ signedIn: false, accountUuid: null }), t)).toEqual({ kind: 'wait' })
  expect(nextAddStep(flow(), st({ accountUuid: null }), t)).toEqual({ kind: 'wait' })
  expect(nextAddStep(flow(), st({ accountUuid: 'uuid-a', active: 'work' }), t)).toEqual({ kind: 'wait' }) // still the same login
  expect(nextAddStep(flow(), st(), t)).toEqual({ kind: 'save' })
  expect(nextAddStep(flow(), st({ active: 'second', isSaved: true }), t)).toEqual({ kind: 'already-saved', label: 'second' })
  expect(nextAddStep(flow({ baselineUuid: null }), st(), t)).toEqual({ kind: 'save' }) // nobody was signed in
  expect(nextAddStep(flow(), st(), 1000 + ADD_TIMEOUT_MS + 1)).toEqual({ kind: 'timeout' })
  expect(nextAddStep(flow(), null, 1000 + ADD_TIMEOUT_MS)).toEqual({ kind: 'wait' })
})

const rec = (over: Partial<SwitchRecord> = {}): SwitchRecord => ({ at: '2026-11-25T12:00:00Z', from: 'work', to: 'personal', reason: 'work is at 91%', auto: true, ...over })

test('notice: only an automatic switch that left an account and was not dismissed', () => {
  const nm = (l: string) => l.toUpperCase()
  expect(noticeFrom(null, null, nm)).toBeNull()
  expect(noticeFrom(rec({ auto: false }), null, nm)).toBeNull()
  expect(noticeFrom(rec({ from: null }), null, nm)).toBeNull()
  expect(noticeFrom(rec(), '2026-11-25T12:00:00Z', nm)).toBeNull()
  expect(noticeFrom(rec(), '2026-11-24T12:00:00Z', nm)).toEqual({ from: 'work', to: 'personal', fromName: 'WORK', toName: 'PERSONAL', at: '2026-11-25T12:00:00Z', reason: 'work is at 91%' })
})

test('hold: the account stays until its block ends, and a real limit lifts it', () => {
  const now = Date.parse('2026-11-25T12:30:00Z')
  const h = holdFrom(rec({ blockFromUntil: '2026-11-25T15:00:00Z' }), now)
  expect(h).toEqual({ label: 'work', until: Date.parse('2026-11-25T15:00:00Z') })
  expect(holdFrom(rec(), now).until).toBe(now + 5 * 3600000) // no block recorded: five hours
  expect(holdKeeps(h, 'work', false, now)).toBe(true)
  expect(holdKeeps(h, 'personal', false, now)).toBe(false) // another account is active
  expect(holdKeeps(h, 'work', true, now)).toBe(false) // it really hit its limit
  expect(holdKeeps(h, 'work', false, h.until)).toBe(false) // the block ended
  expect(holdKeeps(null, 'work', false, now)).toBe(false)
})

test('undo: an automatic switch and a real switch back', async () => {
  const w = await switchTwo()
  const until = '2099-01-01T00:00:00Z'
  const auto = await sw(w, 'personal', { auto: true, reason: 'work is at 91%', blockUntil: until, minGapSec: 0 })
  expect(auto.to).toBe('personal')
  const last = (await ops.listAccounts(w.ctx)).lastSwitch as SwitchRecord
  expect(last.blockFromUntil).toBe(until)
  const notice = noticeFrom(last, null, l => l)
  expect([notice?.from, notice?.to]).toEqual(['work', 'personal'])
  expect(holdFrom(last, Date.now()).until).toBe(Date.parse(until))
  // Undo: back to the account the switch left, only while it is still the one in use
  const back = await sw(w, 'work', { expectFrom: 'personal', reason: 'Undo: back to work' })
  expect([back.from, back.to]).toEqual(['personal', 'work'])
  expect(w.k()?.claudeAiOauth).toEqual(fullItem('a').claudeAiOauth)
  expect(w.f()).toBeNull()
  expect(w.jsonOa()).toEqual(oaOf('a'))
  expect((await ops.status(w.ctx)).active).toBe('work')
  const after = (await ops.listAccounts(w.ctx)).lastSwitch
  expect([after?.auto, after?.to]).toEqual([false, 'work'])
  expect(noticeFrom(after ?? null, null, l => l)).toBeNull()
  // a second Undo after the active account changed again is refused
  expect((await fails(sw(w, 'work', { expectFrom: 'personal' }))).code).toBe('active_changed')
})

// ======================================================================================
// store choice per machine (2.0.4): background sessions save in the private file
// ======================================================================================

const DEFAULT_SVC = 'Claude Code-credentials'

// A Mac with the real service names on the fake machine; `locked` = this process cannot open the keychain.
const macMachine = (locked: boolean): FakeHost => {
  const host = new FakeHost({ platform: 'darwin' })
  host.putFile('/usr/bin/security', '', 0o755)
  host.claudeService = DEFAULT_SVC
  host.keychainLocked = locked
  host.fetchHandler = apiHandler(host)

  return host
}
const realCtx = async (host: FakeHost): Promise<Ctx> => ({ host, cfg: await resolveConfig(host) })
const seedFileLogin = (host: FakeHost, tag: string): void => {
  host.mkdirSync(host.home + '/.claude')
  host.putFile(host.home + '/.claude/.credentials.json', JSON.stringify(itemOf(tag)), 0o600)
  host.putFile(host.home + '/.claude.json', JSON.stringify({ oauthAccount: oaOf(tag) }, null, 2) + '\n')
}
const choiceOf = (host: FakeHost, ctx: Ctx): string | null => {
  const t = host.fileText(ctx.cfg.stateDir + '/store-kind.json')

  return t === null ? null : (JSON.parse(t) as { kind: string }).kind
}
const credLogin = (host: FakeHost): string =>
  (JSON.parse(host.fileText(host.home + '/.claude/.credentials.json') ?? '{}') as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken

test('store choice: no choice and an unreachable keychain saves in the file store and records "file"', async () => {
  const host = macMachine(true)
  seedFileLogin(host, 'a')
  const ctx = await realCtx(host)
  expect([ctx.cfg.storeKind, ctx.cfg.storeChosen]).toEqual(['file', false])
  expect(choiceOf(host, ctx)).toBe(null) // viewing writes nothing
  await ops.listAccounts(ctx)
  expect(choiceOf(host, ctx)).toBe(null)
  const r = await ops.add(ctx, 'work', false)
  expect(r.label).toBe('work')
  expect(choiceOf(host, ctx)).toBe('file')
  expect(host.fileMode(ctx.cfg.stateDir + '/store-kind.json')).toBe(0o600)
  expect(host.fileText(vaultDir(ctx.cfg) + '/work.json')).not.toBe(null)
  expect(host.fileMode(vaultDir(ctx.cfg) + '/work.json')).toBe(0o600)
  expect(host.keychain.size).toBe(0)
})

test('store choice: a later session that can open the keychain still uses the file', async () => {
  const host = macMachine(true)
  seedFileLogin(host, 'a')
  await ops.add(await realCtx(host), 'work', false)
  host.keychainLocked = false
  const ctx2 = await realCtx(host)
  expect([ctx2.cfg.storeKind, ctx2.cfg.storeChosen]).toEqual(['file', true])
  const list = await ops.listAccounts(ctx2)
  expect(list.accounts.map(a => a.label)).toEqual(['work'])
  expect(list.storeKind).toBe('file')
})

test('store choice: no choice and a reachable keychain records "keychain"', async () => {
  const host = macMachine(false)
  host.keychain.set(host.kcKey(null, DEFAULT_SVC, 'tester'), JSON.stringify(itemOf('a')))
  host.putFile(host.home + '/.claude.json', JSON.stringify({ oauthAccount: oaOf('a') }, null, 2) + '\n')
  const ctx = await realCtx(host)
  expect([ctx.cfg.storeKind, ctx.cfg.storeChosen]).toEqual(['keychain', false])
  expect(choiceOf(host, ctx)).toBe(null)
  await ops.add(ctx, 'work', false)
  expect(choiceOf(host, ctx)).toBe('keychain')
  // and a later session that cannot open it keeps the choice: it does not move to the file by itself
  host.keychainLocked = true
  const ctx2 = await realCtx(host)
  expect(ctx2.cfg.storeKind).toBe('keychain')
})

test('store choice: accounts saved before the choice existed stay in the keychain', async () => {
  const host = macMachine(false)
  host.keychain.set(host.kcKey(null, DEFAULT_SVC, 'tester'), JSON.stringify(itemOf('a')))
  host.putFile(host.home + '/.claude.json', JSON.stringify({ oauthAccount: oaOf('a') }, null, 2) + '\n')
  await ops.add(await realCtx(host), 'work', false)
  host.remove(host.home + '/Library/Application Support/claude-accounts/store-kind.json')
  host.keychainLocked = true
  expect((await realCtx(host)).cfg.storeKind).toBe('keychain')
})

test('store choice: the file store switches from a session without keychain access and writes the credentials file', async () => {
  const host = macMachine(true)
  seedFileLogin(host, 'a')
  const ctx = await realCtx(host)
  await ops.add(ctx, 'work', false)
  seedFileLogin(host, 'b')
  await ops.add(ctx, 'personal', false)
  const r = await ops.switchTo(ctx, 'work', { auto: false, minGapSec: 0 })
  expect(r.to).toBe('work')
  expect(credLogin(host)).toBe('FAKE-REFRESH-a')
  expect(r.warning).toBeUndefined()
  expect(host.fileMode(host.home + '/.claude/.credentials.json')).toBe(0o600)
  expect(host.keychain.size).toBe(0)
  expect(((JSON.parse(host.fileText(host.home + '/.claude.json') ?? '{}') as { oauthAccount: JsonObject }).oauthAccount).accountUuid).toBe('uuid-a')
  // and back, with no pending keychain sync left to finish anywhere
  await ops.switchTo(ctx, 'personal', { auto: false, minGapSec: 0 })
  expect(credLogin(host)).toBe('FAKE-REFRESH-b')
  expect((await ops.listAccounts(ctx)).pendingKeychainSync).toBe(null)
})

test('store choice: a file-store switch with no credentials file creates it instead of failing', async () => {
  const host = macMachine(true)
  seedFileLogin(host, 'a')
  const ctx = await realCtx(host)
  await ops.add(ctx, 'work', false)
  seedFileLogin(host, 'b')
  await ops.add(ctx, 'personal', false)
  host.remove(host.home + '/.claude/.credentials.json') // the login sits in the keychain only, which this process cannot open
  host.putFile(host.home + '/.claude.json', JSON.stringify({ oauthAccount: oaOf('b') }, null, 2) + '\n')
  const r = await ops.switchTo(ctx, 'work', { auto: false, minGapSec: 0 })
  expect(r.to).toBe('work')
  expect(credLogin(host)).toBe('FAKE-REFRESH-a')
  expect(host.fileText(ctx.cfg.stateDir + '/journal.json')).toBe(null)
})

test('store choice: with the file store and a reachable keychain a switch writes the keychain first, then the file', async () => {
  const host = macMachine(true)
  seedFileLogin(host, 'a')
  await ops.add(await realCtx(host), 'work', false)
  seedFileLogin(host, 'b')
  await ops.add(await realCtx(host), 'personal', false)
  host.keychainLocked = false
  const ctx = await realCtx(host)
  expect(ctx.cfg.storeKind).toBe('file')
  const kcKey = host.kcKey(null, DEFAULT_SVC, 'tester')
  host.keychain.set(kcKey, JSON.stringify(itemOf('b')))
  await ops.switchTo(ctx, 'work', { auto: false, minGapSec: 0 })
  expect((JSON.parse(host.keychain.get(kcKey) ?? '{}') as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken).toBe('FAKE-REFRESH-a')
  expect(credLogin(host)).toBe('FAKE-REFRESH-a')
})

test('store choice: the keychain choice with an unreachable keychain refuses in plain words and changes nothing', async () => {
  const host = macMachine(false)
  host.keychain.set(host.kcKey(null, DEFAULT_SVC, 'tester'), JSON.stringify(itemOf('a')))
  host.putFile(host.home + '/.claude.json', JSON.stringify({ oauthAccount: oaOf('a') }, null, 2) + '\n')
  const ctx = await realCtx(host)
  await ops.add(ctx, 'work', false)
  host.keychainLocked = true
  const e = await fails(ops.switchTo(await realCtx(host), 'work', { auto: false, minGapSec: 0 }))
  expect(['keychain_locked', 'vault_locked']).toContain(e.code)
  expect(/terminal|background|daemon|command/i.test(e.message)).toBe(false)
})

test('store choice: a locked answer from security is logged with its exit code and stderr, never a secret', async () => {
  const host = macMachine(true)
  const lines: string[] = []
  setDiagSink(t => lines.push(t))
  try {
    await realCtx(host)
  } finally {
    setDiagSink(null)
  }
  expect(lines.some(l => l.includes('exit 36') && l.includes('User interaction is not allowed'))).toBe(true)
})

test('store choice: "interaction not allowed" under another exit code counts as unreachable', async () => {
  const host = macMachine(false)
  host.runHandlers.push(argv => (argv[0] === '/usr/bin/security' ? { exitCode: 1, stdout: '', stderr: 'User interaction is not allowed.' } : undefined))
  expect((await resolveConfig(host)).storeKind).toBe('file')
})

test('copy: no message tells the user to open a terminal or run a command', async () => {
  const texts = [LOCKED_MSG, SYNC_PENDING(5), MIRROR_WARNING, STORE_LINE('keychain'), STORE_LINE('file'), friendlyError('keychain_locked'), friendlyError('vault_locked'), friendlyError('token_locked')]
  const w = await twoStores({ locked: true })
  texts.push((await fails(sw(w, 'personal'))).message)
  for (const t of texts) expect(/terminal|background|daemon|run claude|type /i.test(t ?? '')).toBe(false)
})

test('store choice: a keychain that answers lookups but refuses saves picks the file store (the reported bug)', async () => {
  const host = macMachine(false)
  host.keychainWriteLocked = true
  seedFileLogin(host, 'a')
  const ctx = await realCtx(host)
  expect([ctx.cfg.storeKind, ctx.cfg.storeChosen]).toEqual(['file', false])
  const r = await ops.add(ctx, 'work', false)
  expect(r.label).toBe('work')
  expect(choiceOf(host, ctx)).toBe('file')
  expect(host.fileText(vaultDir(ctx.cfg) + '/work.json')).not.toBe(null)
})

test('store choice: the keychain write check leaves no item behind', async () => {
  const host = macMachine(false)
  const ctx = await realCtx(host)
  expect(ctx.cfg.storeKind).toBe('keychain')
  expect([...host.keychain.keys()].filter(k => k.includes('write-check'))).toEqual([])
})

test('limit key: the input pipe path travels as an environment value, never in the command string', () => {
  const w = new World()
  const argv = setupTokenArgv(w.ctx, '/opt/x/claude', '/tmp/p.pid', '/tmp/state/token-1.in')
  expect(argv.includes('CLAUDE_ACCOUNTS_FIFO=/tmp/state/token-1.in')).toBe(true)
  expect((argv[argv.indexOf('-c') + 1] ?? '').includes('/tmp/state/token-1.in')).toBe(false)
})

test('paste code: refused when no limit-key step runs, and a malformed code is refused before anything is written', async () => {
  await expect(sendCode('abc#123')).rejects.toMatchObject({ code: 'no_token_flow' })
  await expect(sendCode('   ')).rejects.toMatchObject({ code: 'bad_code' })
  await expect(sendCode('has space')).rejects.toMatchObject({ code: 'bad_code' })
})

// demo mode (2.0.5): mock data from a folder, no keychain, no network, no real Claude
test('demo mode never runs security and never fetches', async () => {
  const host = new FakeHost({ platform: 'darwin', home: '/demo', now: Date.parse('2026-11-29T09:00:00Z') })
  ;(host as { demoDir?: string }).demoDir = '/demo'
  host.putFile('/usr/bin/security', '', 0o755)
  host.putFile('/System/Library/x', '')
  host.fetchHandler = () => {
    throw new Error('network used')
  }
  host.putFile('/demo/.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: 'demo-access-1', refreshToken: 'demo-refresh-1', expiresAt: 4102444800000 } }))
  host.putFile('/demo/.claude.json', JSON.stringify({ oauthAccount: { accountUuid: 'uuid-1', emailAddress: 'work@example.com', organizationUuid: 'org-1' } }))
  const cfg = await resolveConfig(host)
  const ctx = { host, cfg }
  expect([cfg.stateDir, cfg.storeKind, cfg.claudeKeychain]).toEqual(['/demo/state', 'file', false])
  await ops.add(ctx, 'work', false)
  host.putFile('/demo/demo-usage.json', JSON.stringify({ work: { 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-5h-utilization': '0.86', 'anthropic-ratelimit-unified-5h-reset-in': '9000', 'anthropic-ratelimit-unified-5h-status': 'allowed' } }))
  const r = await ops.probeAll(ctx)
  const five = r.probes.work?.fiveHour
  expect([r.probes.work?.ok, five?.pct, five?.resetsAt]).toEqual([true, 86, '2026-11-29T11:30:00Z'])
  expect(await findClaude(ctx)).toBeNull()
  expect(host.calls.some(c => c.argv[0] === '/usr/bin/security')).toBe(false)
  expect(host.fetches.length).toBe(0)
  const [pr, org] = await probeTokenOrg(ctx, 'demo-not-a-real-token-1')
  expect([pr.ok, org, host.fetches.length]).toEqual([false, null, 0])
})
