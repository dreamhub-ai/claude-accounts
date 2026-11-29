// The limit key: runs `claude setup-token` for the person (no terminal of theirs), takes the
// sign-in address and the key out of its screen, checks the key with the API and stores it.
//
// `claude setup-token` draws an interactive screen and needs a terminal. On macOS (and Linux) the
// stock /usr/bin/script gives the child a pseudo-terminal. The child's output is read here, only
// the sign-in address goes out as an event, and the key never leaves this function's variables.
// Runs the limit-key step (claude setup-token) under script.
import type { Ctx, Host, Keychain, SetupTokenOptions, TokenResult } from './types'
import { fail, SimulatedCrash } from './errors'
import { checkLabel, storeToken } from './ops'
import { load } from './state'
import { diag } from './config'

const BUF_CAP = 512 * 1024
const URL_MAX = 2048
const HOSTS = ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com']
const REFUSALS = ['policy does not permit']
const TICK_MS = 250
const GRACE_MS = 5000
const DROP_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CI']

// Everything a terminal screen puts between the characters we care about.
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const CSI = /\x1b\[([0-?]*)[ -/]*([@-~])/g
const OTHER = /\x1b[()#][0-9A-Za-z]|\x1b[@-Z\\-_=>]/g
const OSC8 = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
const URL_RE = /https:\/\/[^\s\x00-\x1f"'<>\\^`{|}]+/g
const TOKEN_OAT = new RegExp('sk-ant-' + 'oat\\d{2}-[A-Za-z0-9_-]{20,}', 'g')
const TOKEN_ANY = /sk-ant-[A-Za-z0-9_-]{40,}/g
const MOVES = 'ABCDEFGHJKSTf' // cursor moves and erases: they separate words

export function validToken(t: string): boolean {
  return t.startsWith('sk-ant-') && t.length >= 40 && !/\s/.test(t)
}

// Terminal output as plain text: escapes removed, cursor moves turned into line breaks.
export function clean(raw: string): string {
  let t = raw.replace(OSC, '')
  t = t.replace(CSI, (_m, _p, final: string) => (MOVES.includes(final) ? '\n' : ''))
  t = t.replace(OTHER, '')

  return t.replaceAll('\r', '')
}

export function findUrls(raw: string): string[] {
  const cands = [...raw.matchAll(OSC8)].map(m => m[1] ?? '').concat(clean(raw).match(URL_RE) ?? [])
  const out: string[] = []
  for (const c of cands) {
    const u = c.replace(/[.,);:]+$/, '')
    if (!u || u.length > URL_MAX || out.includes(u)) continue
    let p: URL
    try {
      p = new URL(u)
    } catch {
      continue
    }
    if (p.protocol === 'https:' && HOSTS.includes(p.hostname)) out.push(u)
  }

  return out
}

// A complete key: it must be followed by something that is not part of a key, so a key cut in
// half by a read boundary is never taken. At the end of the child's output the end counts.
export function findToken(text: string, final: boolean): string | null {
  for (const [rx, strict] of [[TOKEN_OAT, false], [TOKEN_ANY, true]] as const) {
    for (const m of text.matchAll(rx)) {
      if (m.index + m[0].length >= text.length && !final) continue
      if (strict && !validToken(m[0])) continue

      return m[0]
    }
  }

  return null
}

const CLAUDE_PATH = /^\/[A-Za-z0-9._/@+-]+$/

export async function findClaude(ctx: Ctx): Promise<string | null> {
  const { host, cfg } = ctx
  if (host.demoDir !== undefined) return null // demo mode never starts the real Claude
  if (cfg.testMode) {
    // Never fall through to the real claude: it would open a real sign-in and make a real key.
    const b = cfg.claudeBin
    if (b && b !== 'claude' && CLAUDE_PATH.test(b) && (await host.exists(b))) return b

    return null
  }
  for (const c of [`${host.home}/.local/bin/claude`, `${host.home}/.claude/local/claude`, '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (CLAUDE_PATH.test(c) && (await host.exists(c))) return c
  }
  try {
    const r = await host.run(['/bin/sh', '-c', 'command -v claude'], { timeoutMs: 5000 })
    const p = r.stdout.trim()
    if (r.exitCode === 0 && CLAUDE_PATH.test(p)) return p
  } catch {
    // no claude on the path
  }

  return null
}

// The input side is a private pipe (FIFO) held open by `cat`: a pasted sign-in code (headless machines,
// where the browser shows a code) is written into it and reaches setup-token as typed input.
// `script` with a closed stdin sends Ctrl-D to the child (it could end setup-token); a pipe held
// open from a `sleep` does not. Killing `script` takes the child down. Verified by hand on macOS.
const WRAP_TAIL = [
  'S=$!',
  'stop() { C=$(/usr/bin/pgrep -P "$S"); for c in $C; do kill -TERM -- "-$c" 2>/dev/null; kill -TERM "$c" 2>/dev/null; done; kill "$S" 2>/dev/null; /usr/bin/pkill -P $$ -x sleep; /usr/bin/pkill -P $$ -x cat; exit 143; }',
  'trap stop TERM INT HUP',
  'while kill -0 "$S" 2>/dev/null; do /bin/sleep 1; done',
  '/usr/bin/pkill -P $$ -x sleep',
  '/usr/bin/pkill -P $$ -x cat',
  'wait "$S"; exit $?',
]
// The wrapper writes its own pid first: the mod ends the child with kill, not with the stream's return().
const PID_LINE = 'echo $$ > "$CLAUDE_ACCOUNTS_PID" 2>/dev/null'
export const WRAP_DARWIN = [PID_LINE, `( if [ -p "$CLAUDE_ACCOUNTS_FIFO" ]; then exec 3<>"$CLAUDE_ACCOUNTS_FIFO"; exec /bin/cat <&3; else exec /bin/sleep 86400; fi ) | /usr/bin/script -q /dev/null /bin/sh -c 'stty cols 1000 rows 50 2>/dev/null; exec "$0" setup-token' "$1" &`, ...WRAP_TAIL].join('\n')
// Not verified on Linux. The path travels as an environment value, never inside the command string.
export const WRAP_LINUX = [PID_LINE, `( if [ -p "$CLAUDE_ACCOUNTS_FIFO" ]; then exec 3<>"$CLAUDE_ACCOUNTS_FIFO"; exec /bin/cat <&3; else exec /bin/sleep 86400; fi ) | /usr/bin/script -q -e -c 'stty cols 1000 rows 50 2>/dev/null; exec "$CLAUDE_ACCOUNTS_BIN" setup-token' /dev/null &`, ...WRAP_TAIL].join('\n')

export function setupTokenArgv(ctx: Ctx, claude: string, pidFile: string | null = null, fifo: string | null = null): string[] {
  const unset = DROP_ENV.flatMap(n => ['-u', n])
  const term = ['TERM=xterm-256color', 'COLUMNS=1000', 'LINES=50', 'CLAUDE_ACCOUNTS_PID=' + (pidFile ?? '/dev/null'), 'CLAUDE_ACCOUNTS_FIFO=' + (fifo ?? '')]
  if (ctx.host.platform === 'darwin') return ['/usr/bin/env', ...unset, ...term, '/bin/sh', '-c', WRAP_DARWIN, 'claude-accounts', claude]

  return ['/usr/bin/env', ...unset, ...term, 'CLAUDE_ACCOUNTS_BIN=' + claude, '/bin/sh', '-c', WRAP_LINUX, 'claude-accounts']
}

const s = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

// Ends the child out of band. The stream's return() queues behind a pending next(), and a silent child
// (waiting for the browser) never settles it, so kill comes first and stop() never gets unbounded time.
async function endChild(ctx: Ctx, handle: { stop(): Promise<void> }, pidFile: string): Promise<void> {
  const { host } = ctx
  const kill = (sig: string, pid: string) => host.run(['/bin/kill', sig, pid], { timeoutMs: 5000 }).catch(() => null)
  try {
    const pid = ((await host.readFile(pidFile).catch(() => null)) ?? '').trim()
    if (/^[0-9]{1,9}$/.test(pid) && Number(pid) > 1) {
      const term = await kill('-TERM', pid)
      // A child that is already gone answers non-zero: nothing to wait for.
      if (term !== null && term.exitCode === 0) {
        await host.sleep(500)
        if ((await kill('-0', pid))?.exitCode === 0) {
          await host.sleep(1500)
          await kill('-KILL', pid)
        }
      }
    }
  } catch {
    // the stop below is still tried
  }
  await Promise.race([handle.stop().catch(() => undefined), host.sleep(2000)])
  await host.remove(pidFile).catch(() => undefined)
}

// The input pipe of the running limit-key step, if any.
let liveInput: { host: Host; path: string } | null = null
export const canSendCode = (): boolean => liveInput !== null

// Sends the code the browser shows (headless sign-in) to the running limit-key step, as typed input
// followed by Enter. The code travels on stdin, never in argv, and is never logged.
export async function sendCode(code: string): Promise<void> {
  const c = code.trim()
  if (c === '' || c.length > 2048 || !/^[\x21-\x7e]+$/.test(c)) fail('bad_code', 'That does not look like a sign-in code. Copy the whole code from the browser and paste it again.')
  const li = liveInput
  if (li === null) fail('no_token_flow', 'The limit-key step is not running any more. Start it again with "Get limit key".')
  // Text and Enter go in two writes: a terminal app that gets "code\r" in one read takes it all as
  // pasted text and never sees the Enter key.
  const put = (text: string) => li.host.run(['/bin/sh', '-c', 'cat > "$1"', 'claude-accounts', li.path], { stdin: text, timeoutMs: 5000 })
  const r = await put(c)
  if (r.exitCode !== 0) fail('bad_code', 'The code could not be sent. Try again.')
  await li.host.sleep(600)
  const enter = await put('\r')
  if (enter.exitCode !== 0) fail('bad_code', 'The code could not be sent. Try again.')
}

type Wait = { kind: 'chunk'; r: IteratorResult<{ stream: 'stdout' | 'stderr'; text: string }, { code: number | null; signal: string | null }> } | { kind: 'tick' } | { kind: 'cancel' }

export async function runToken(ctx: Ctx, label: string, opts: SetupTokenOptions, kc?: Keychain): Promise<TokenResult> {
  const { host, cfg } = ctx
  checkLabel(label)
  const lo = cfg.testMode ? 1000 : 60000
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < lo || opts.timeoutMs > 900000) fail('usage', 'The time limit must be between 60 and 900 seconds.')
  const st = await load(ctx)
  const entry = st.accounts[label]
  if (entry === undefined) fail('unknown_label', 'No saved account with that label.')
  const claude = await findClaude(ctx)
  if (claude === null) fail('no_claude', 'Claude Code was not found on this machine, so the limit key cannot be made here.')
  // The identity the key is checked against is read BEFORE the capture.
  const expect = { accountUuid: s(entry.accountUuid), organizationUuid: s(entry.organizationUuid), email: s(entry.email) }
  const emit = async (ev: Parameters<SetupTokenOptions['onEvent']>[0]): Promise<void> => {
    try {
      await opts.onEvent(ev)
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e
    }
  }

  let tok: string | null = null
  let buf = ''
  const runId = host.randomId()
  const pidFile = `${cfg.stateDir}/token-${runId}.pid`
  await host.mkdirp(cfg.stateDir, 0o700)
  let fifo: string | null = `${cfg.stateDir}/token-${runId}.in`
  try {
    const mk = await host.run(['/usr/bin/mkfifo', '-m', '600', fifo], { timeoutMs: 5000 })
    if (mk.exitCode !== 0) fifo = null
  } catch {
    fifo = null // no pasting then; the browser hand-back still works
  }
  const handle = host.spawn(setupTokenArgv(ctx, claude, pidFile, fifo), { cwd: host.home })
  liveInput = fifo === null ? null : { host, path: fifo }
  try {
    await emit({ event: 'started' })
    const deadline = (await host.now()) + opts.timeoutMs
    let wasCancelled = false
    const cancelP = opts.cancelled
      ? opts.cancelled.then((): Wait => {
          wasCancelled = true

          return { kind: 'cancel' }
        })
      : null
    const urlsSent: string[] = []
    let graceEnd: number | null = null
    let ended = false
    let refused = false
    let pending: Promise<Wait> | null = null
    for (;;) {
      if (wasCancelled) fail('cancelled', 'Cancelled.')
      const now = await host.now()
      if (graceEnd === null && now >= deadline) fail('setup_token_timeout', 'Sign-in took too long and was stopped. Try again.')
      if (graceEnd !== null && now >= graceEnd) break
      pending ??= handle.next().then((r): Wait => ({ kind: 'chunk', r }))
      const waits: Promise<Wait>[] = [pending, host.sleep(TICK_MS).then((): Wait => ({ kind: 'tick' }))]
      if (cancelP !== null) waits.push(cancelP)
      const w = await Promise.race(waits)
      if (w.kind === 'cancel') fail('cancelled', 'Cancelled.')
      if (w.kind === 'tick') continue
      pending = null
      if (w.r.done) ended = true
      else {
        buf += w.r.value.text
        if (buf.length > BUF_CAP) buf = buf.slice(buf.length - BUF_CAP)
      }
      if (tok === null) {
        for (const u of findUrls(buf)) {
          if (!urlsSent.includes(u)) {
            urlsSent.push(u)
            await emit({ event: 'url', url: u })
          }
        }
        const text = clean(buf)
        tok = findToken(text, ended)
        if (tok !== null) {
          await emit({ event: 'verifying' })
          graceEnd = (await host.now()) + GRACE_MS
        } else if (REFUSALS.some(x => text.includes(x))) {
          refused = true
          break
        }
      }
      if (ended) break
    }
    if (tok === null) {
      if (refused) {
        fail('token_not_allowed', "Your organization's policy does not allow long-lived keys, so the limit key cannot be made for this account. It is still saved and can be switched to.")
      }
      fail('setup_token_failed', 'Sign-in did not finish, so no limit key was made. Try again and finish signing in in your browser.')
    }
  } finally {
    if (tok === null) {
      // What the sign-in screen said last, for the debug log: keys and codes removed, never the token.
      const tail = clean(buf).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[key]').replace(/[A-Za-z0-9_-]{24,}(#[A-Za-z0-9_-]+)?/g, '[code]').replace(/\s+/g, ' ').trim().slice(-300)
      diag(`limit key did not finish: ${tail}`)
      await host.writeFileAtomic(`${cfg.stateDir}/last-limit-key-try.txt`, tail + '\n', 0o600).catch(() => undefined)
    }
    liveInput = null
    await endChild(ctx, handle, pidFile)
    if (fifo !== null) await host.remove(fifo).catch(() => undefined)
    buf = ''
  }
  try {
    if (tok === null) fail('setup_token_failed', 'Sign-in did not finish, so no limit key was made.')

    return await storeToken(ctx, label, expect.organizationUuid, tok, expect.email, true, expect, kc)
  } finally {
    tok = null
  }
}
