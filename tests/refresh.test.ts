import { expect, test } from 'claude-code/testing'

import { readAll, tick } from '../hooks/helper'
import type { Engine } from '../hooks/helper'

// Simulate the demo folder in memory, including a lease held by a second session.
test('manual refresh checks every account even when another session runs background checks', async () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  const labels = ['one', 'two', 'three', 'four', 'five']
  const accounts = Object.fromEntries(labels.map((label, order) => [label, { order, autoSwitch: order !== 1 }]))
  const usage = Object.fromEntries(labels.map((label, i) => [label, { 'anthropic-ratelimit-unified-5h-utilization': (i + 1) / 10 }]))
  const files = new Map([
    ['/demo/state/state.json', JSON.stringify({ accounts })],
    ['/demo/state/lease.json', JSON.stringify({ holder: 'other', expires: now / 1000 + 600 })],
    ['/demo/demo-usage.json', JSON.stringify(usage)],
  ])
  let checks = 0
  const messages: string[] = []
  const atoms = new Map<string, unknown>()
  const engine = {
    state: {
      get: async ({ key }: { key: string }) => ({ value: atoms.get(key), version: 0 }),
      set: async ({ key }: { key: string }, value: unknown) => {
        atoms.set(key, value)
        return { isSet: true }
      },
    },
    ui: { toast: (text: string) => messages.push(text), log: () => {}, invalidate: () => {} },
    session: { id: async () => 'here' },
    clock: { now: async () => now },
    store: { get: async () => undefined, set: async () => {} },
    fs: {
      exists: async (path: string) => path.startsWith('/demo'),
      read: async (path: string) => {
        if (path === '/demo/demo-usage.json') checks++
        return files.get(path) ?? null
      },
    },
    process: {
      run: async (argv: string[], opts: { stdin?: string }) => {
        if (argv.includes('/usr/bin/stat')) return { exitCode: 1, stderr: 'No such file' }
        if (argv[0] === '/bin/sh' && opts.stdin && argv[6]) files.set(argv[6], opts.stdin)
        return { exitCode: 0, stdout: argv[1] === 'CLAUDE_ACCOUNTS_DEMO' ? '/demo' : '' }
      },
    },
  } as unknown as Engine

  await tick(engine, 'timer')
  await tick(engine, 'live')
  expect(checks).toBe(0)
  expect((await readAll(engine)).snap?.accounts.length).toBe(5)
  await tick(engine, 'manual')
  expect(checks).toBe(5)
  expect(messages).toEqual(['Refreshed 5 of 5 accounts.'])
  expect((await readAll(engine)).snap?.accounts.map(a => a.probe?.fiveHour?.pct)).toEqual([10, 20, 30, 40, 50])
  expect(JSON.parse(files.get('/demo/state/lease.json')!).holder).toBe('other')
  // A failed reading must not prevent checks on the other accounts.
  delete usage.five
  files.set('/demo/demo-usage.json', JSON.stringify(usage))
  await Promise.all([tick(engine, 'timer'), tick(engine, 'manual'), tick(engine, 'manual')])
  expect(checks).toBe(10)
  expect(messages[1]).toContain('Refreshed 4 of 5 accounts.')
  expect(messages.length).toBe(2)
  // The lease holder still respects the timer interval, but a click overrides it.
  files.delete('/demo/state/lease.json')
  await tick(engine, 'timer')
  expect(checks).toBe(10)
  await tick(engine, 'manual')
  expect(checks).toBe(15)
  expect(JSON.parse(files.get('/demo/state/lease.json')!).holder).toBe('here')
  expect((await readAll(engine)).v.checking).toBe(false)
})
