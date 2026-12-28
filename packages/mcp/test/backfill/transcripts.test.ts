import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBackfillCli } from '../../src/backfill/engram-backfill-cli.js'
import { createProjectResolver, loadResolverRegistry, type ProjectResolver } from '../../src/backfill/project-resolver.js'
import { BACKFILL_CLIENT_NAME } from '../../src/backfill/send.js'
import { backfillPaths, openStateDir } from '../../src/backfill/state.js'
import { runTranscripts } from '../../src/backfill/transcripts.js'
import { captureEventsEndpoint } from '../../src/capture/endpoint.js'
import { drainSpool } from '../../src/capture/spool-drain.js'
import { relayLogPath, relayTextHash } from '../../src/capture/relay-log.js'
import { spoolTranscript } from '../../src/capture/spool-transcript.js'
import { type CaptureStub, type CaptureStubReply, type CaptureStubRequest, startCaptureStub } from '../capture/stub-server.js'
import { assistantText, at, humanPrompt, turnEnd, uuid, writeTranscript } from '../capture/transcripts.js'

const SESSION = uuid(9101)
const TOKEN = 'test-backfill-capture-token'
const HOUR_MS = 60 * 60_000
const GONE_CWD = '/home/u/work/acme/acme-web-fix-login'

// The secret registry is built once per process from process.env, on the
// first scrub, so its source must be in place before any test runs.
const registryDir = mkdtempSync(join(tmpdir(), 'engram-backfill-secrets-'))
const savedEnv = { SOURCES: process.env.ENGRAM_SECRET_SOURCES_FILE, CACHE: process.env.XDG_CACHE_HOME }

beforeAll(() => {
  writeFileSync(join(registryDir, 'secrets.json'), JSON.stringify({ FIXTURE_SECRET: 'kv8-backfill-fixture-secret-4417' }))
  writeFileSync(join(registryDir, 'sources.json'), JSON.stringify({ sources: [{ path: 'secrets.json', format: 'json-keys' }] }))
  process.env.ENGRAM_SECRET_SOURCES_FILE = join(registryDir, 'sources.json')
  process.env.XDG_CACHE_HOME = join(registryDir, 'cache')
})

afterAll(() => {
  if (savedEnv.SOURCES === undefined) delete process.env.ENGRAM_SECRET_SOURCES_FILE
  else process.env.ENGRAM_SECRET_SOURCES_FILE = savedEnv.SOURCES
  if (savedEnv.CACHE === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = savedEnv.CACHE
  rmSync(registryDir, { recursive: true, force: true })
})

let home: string
let projectsDir: string
let sessionDir: string
let stateDir: string
let tokenFile: string
let registryFile: string
let stub: CaptureStub
let held: Set<string>

/** Accepts each (session, event uuid) once and reports a resend as a duplicate, as the route does. */
function dedupe(request: CaptureStubRequest): CaptureStubReply {
  let accepted = 0
  let duplicates = 0
  for (const event of request.body.events) {
    const key = `${String(event.session_id)}\u0000${String(event.event_uuid)}`
    if (held.has(key)) duplicates++
    else {
      held.add(key)
      accepted++
    }
  }
  return { status: 200, body: { accepted, duplicates, rejected: [] } }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'engram-backfill-transcripts-'))
  projectsDir = join(home, '.claude', 'projects')
  sessionDir = join(projectsDir, '-home-u-work-acme')
  mkdirSync(sessionDir, { recursive: true })
  stateDir = join(home, 'backfill-state')
  tokenFile = join(home, 'capture-token')
  writeFileSync(tokenFile, `${TOKEN}\n`)
  registryFile = join(home, 'registry.json')
  writeFileSync(
    registryFile,
    JSON.stringify({
      version: 1,
      workspaces: { acme: { root: '/home/u/work/acme', vault_folder: null, register_prefix: null } },
      projects: { 'acme-web': { workspace: 'acme', vault_folder: null, register_prefix: null } },
    }),
  )
  held = new Set()
  stub = await startCaptureStub()
  stub.reply = dedupe
})

afterEach(async () => {
  await stub.close()
  rmSync(home, { recursive: true, force: true })
})

/** Two closed turns: two prompts and two assistant turns. */
function writeSession(dir: string, sessionId: string, ageMs = 2 * HOUR_MS): string {
  const opts = { cwd: GONE_CWD }
  const path = writeTranscript(dir, sessionId, [
    humanPrompt(uuid(1), at(0), 'Rename the login form fields for TST-1', opts),
    assistantText(uuid(2), at(5), 'Renamed both fields.', opts),
    turnEnd(uuid(3), at(6), opts),
    humanPrompt(uuid(4), at(60), 'ok', opts),
    assistantText(uuid(5), at(65), 'Done.', opts),
    turnEnd(uuid(6), at(66), opts),
  ])
  const mtime = (Date.now() - ageMs) / 1000
  utimesSync(path, mtime, mtime)
  return path
}

/** A background session: a prompt a program may have sent, then a typed one. */
function writeBackgroundSession(dir: string): string {
  const bg = { cwd: GONE_CWD, extra: { entrypoint: 'cli', sessionKind: 'bg' } }
  const path = writeTranscript(dir, SESSION, [
    humanPrompt(uuid(1), at(0), 'Run the nightly report', bg),
    assistantText(uuid(2), at(5), 'Ran it.', bg),
    turnEnd(uuid(3), at(6), bg),
    humanPrompt(uuid(4), at(60), 'ok', bg),
    assistantText(uuid(5), at(65), 'Done.', bg),
    turnEnd(uuid(6), at(66), bg),
  ])
  const mtime = (Date.now() - 2 * HOUR_MS) / 1000
  utimesSync(path, mtime, mtime)
  return path
}

async function backfill(...extra: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const argv = [
    'transcripts',
    '--projects-dir',
    projectsDir,
    '--target',
    stub.url,
    '--token-file',
    tokenFile,
    '--registry',
    registryFile,
    '--state-dir',
    stateDir,
    '--json',
    ...extra,
  ]
  const code = await runBackfillCli(argv, { HOME: home }, { out: (t) => (out += t), err: (t) => (err += t) })
  return { code, out, err }
}

function sentEvents(): Array<Record<string, unknown>> {
  return stub.received.flatMap((r) => r.body.events)
}

describe('engram-backfill transcripts', () => {
  it('reads only the main-session file beside a subagent transcript', async () => {
    writeSession(sessionDir, SESSION)
    const subagents = join(sessionDir, SESSION, 'subagents')
    mkdirSync(subagents, { recursive: true })
    writeSession(subagents, 'agent-1')

    const run = await backfill('--apply')

    expect(run.code).toBe(0)
    expect(JSON.parse(run.out).files).toMatchObject({ found: 1, read: 1 })
    expect(new Set(sentEvents().map((e) => e.session_id))).toEqual(new Set([SESSION]))
  })

  it('sends every event once, framed by session markers, and nothing on a second run', async () => {
    writeSession(sessionDir, SESSION)

    const first = await backfill('--apply')
    const summary = JSON.parse(first.out)
    const types = sentEvents().map((e) => e.type)

    expect(first.code).toBe(0)
    expect(types).toEqual(['session_start', 'user_prompt', 'assistant_turn', 'user_prompt', 'assistant_turn', 'session_end'])
    expect(summary).toMatchObject({ accepted: 6, duplicates: 0, rejected: {}, stopped: null })
    expect(summary.events).toEqual({ session_start: 1, user_prompt: 2, assistant_turn: 2, session_end: 1 })
    expect(stub.received.every((r) => r.body.client.name === 'engram-backfill')).toBe(true)
    expect(stub.received.every((r) => r.path === '/capture/events' && r.authorization === `Bearer ${TOKEN}`)).toBe(true)

    const sentBefore = stub.received.length
    const second = await backfill('--apply')

    expect(second.code).toBe(0)
    expect(stub.received.length).toBe(sentBefore)
    expect(JSON.parse(second.out)).toMatchObject({ accepted: 0, duplicates: 0, events: {}, files: { skipped_unchanged: 1 } })
  })

  it('marks a background prompt a program on this machine recorded as relayed, from the relay log under HOME', async () => {
    writeBackgroundSession(sessionDir)
    mkdirSync(join(home, '.engram'), { recursive: true })
    writeFileSync(
      join(home, '.engram', 'relayed.jsonl'),
      `${JSON.stringify({ v: 1, at: at(0), text_sha256: relayTextHash('Run the nightly report') })}\n`,
    )

    const run = await backfill('--apply')

    expect(run.code).toBe(0)
    expect(sentEvents().filter((e) => e.type === 'user_prompt').map((e) => e.payload)).toEqual([
      expect.objectContaining({ text: 'Run the nightly report', relayed_by: 'relay-log' }),
      expect.not.objectContaining({ relayed_by: expect.anything() }),
    ])
  })

  it('refuses a background transcript from another projects directory until that machine\'s relay log is named', async () => {
    const foreignDir = join(home, 'from-workvm', 'projects', '-home-u-work-acme')
    mkdirSync(foreignDir, { recursive: true })
    writeBackgroundSession(foreignDir)
    mkdirSync(join(home, '.engram'), { recursive: true })
    writeFileSync(join(home, '.engram', 'relayed.jsonl'), '')
    projectsDir = join(home, 'from-workvm', 'projects')

    const run = await backfill('--apply')

    expect(run.code).toBe(1)
    expect(JSON.parse(run.out).stopped).toContain('--relay-log')
    expect(sentEvents()).toEqual([])
  })

  it('reads a background transcript from another projects directory against the relay log it is given', async () => {
    const foreignDir = join(home, 'from-workvm', 'projects', '-home-u-work-acme')
    mkdirSync(foreignDir, { recursive: true })
    writeBackgroundSession(foreignDir)
    const foreignLog = join(home, 'from-workvm', 'relayed.jsonl')
    writeFileSync(foreignLog, `${JSON.stringify({ v: 1, at: at(0), text_sha256: relayTextHash('Run the nightly report') })}\n`)
    projectsDir = join(home, 'from-workvm', 'projects')

    const run = await backfill('--apply', '--relay-log', foreignLog)

    expect(run.code).toBe(0)
    expect(sentEvents().filter((e) => e.type === 'user_prompt').map((e) => e.payload)).toEqual([
      expect.objectContaining({ text: 'Run the nightly report', relayed_by: 'relay-log' }),
      expect.not.objectContaining({ relayed_by: expect.anything() }),
    ])
  })

  it('reads an interactive transcript from another projects directory without a relay log', async () => {
    const foreignDir = join(home, 'from-workvm', 'projects', '-home-u-work-acme')
    mkdirSync(foreignDir, { recursive: true })
    writeSession(foreignDir, SESSION)
    projectsDir = join(home, 'from-workvm', 'projects')

    const run = await backfill('--apply')

    expect(run.code).toBe(0)
    expect(JSON.parse(run.out)).toMatchObject({ accepted: 6, stopped: null })
  })

  it('sends the files before a refused background transcript and says where the run stopped', async () => {
    const foreignDir = join(home, 'from-workvm', 'projects', '-home-u-work-acme')
    mkdirSync(foreignDir, { recursive: true })
    writeSession(foreignDir, uuid(9102), 3 * HOUR_MS)
    writeBackgroundSession(foreignDir)
    projectsDir = join(home, 'from-workvm', 'projects')

    const run = await backfill('--apply')
    const summary = JSON.parse(run.out)

    expect(run.code).toBe(1)
    expect(new Set(sentEvents().map((e) => e.session_id))).toEqual(new Set([uuid(9102)]))
    expect(summary.files).toMatchObject({ found: 2, read: 1, not_reached: 1 })
    expect(summary.stopped).toContain('--relay-log')
  })

  it('takes ~/.claude/projects named with a trailing slash or through a link for this machine\'s own', async () => {
    writeBackgroundSession(sessionDir)
    mkdirSync(join(home, '.engram'), { recursive: true })
    writeFileSync(
      join(home, '.engram', 'relayed.jsonl'),
      `${JSON.stringify({ v: 1, at: at(0), text_sha256: relayTextHash('Run the nightly report') })}\n`,
    )
    symlinkSync(join(home, '.claude', 'projects'), join(home, 'projects-link'))
    projectsDir = join(home, 'projects-link') + '/'

    const run = await backfill('--apply')

    expect(run.code).toBe(0)
    expect(sentEvents().filter((e) => e.type === 'user_prompt').map((e) => e.payload)).toEqual([
      expect.objectContaining({ relayed_by: 'relay-log' }),
      expect.not.objectContaining({ relayed_by: expect.anything() }),
    ])
  })

  it('refuses a relay log that is a directory', async () => {
    writeSession(sessionDir, SESSION)

    const run = await backfill('--apply', '--relay-log', home)

    expect(run.code).toBe(2)
    expect(run.err).toContain('--relay-log')
    expect(sentEvents()).toEqual([])
  })

  it('refuses a relay log that does not exist', async () => {
    writeSession(sessionDir, SESSION)

    const run = await backfill('--apply', '--relay-log', join(home, 'no-such-relayed.jsonl'))

    expect(run.code).toBe(2)
    expect(run.err).toContain('--relay-log')
    expect(sentEvents()).toEqual([])
  })

  it('resolves the project of a working directory that no longer exists', async () => {
    writeSession(sessionDir, SESSION)

    await backfill('--apply')

    for (const event of sentEvents()) {
      expect(event.project).toMatchObject({ id: 'acme-web', workspace: 'acme', repo_root: null, worktree: null })
    }
  })

  it('reports a session live capture already sent as duplicates', async () => {
    const path = writeSession(sessionDir, SESSION)
    const liveEnv = { HOME: join(home, 'live'), ENGRAM_SERVER_URL: stub.url, ENGRAM_CAPTURE_TOKEN_FILE: tokenFile }
    await spoolTranscript(path, { env: liveEnv, forceClose: true })
    const live = await drainSpool({ env: liveEnv })
    expect(live.accepted).toBe(4)
    expect(stub.received.every((r) => r.body.client.name === 'engram-capture')).toBe(true)
    const liveRequests = stub.received.length

    const run = await backfill('--apply')

    expect(JSON.parse(run.out)).toMatchObject({ duplicates: live.accepted, accepted: 2 })
    expect(stub.received.slice(liveRequests).every((r) => r.body.client.name === 'engram-backfill')).toBe(true)
  })

  it('makes no request and writes no state on a dry run', async () => {
    writeSession(sessionDir, SESSION)

    const run = await backfill()

    expect(run.code).toBe(0)
    expect(stub.received).toHaveLength(0)
    expect(existsSync(stateDir)).toBe(false)
    expect(JSON.parse(run.out)).toMatchObject({
      apply: false,
      accepted: 0,
      events: { session_start: 1, user_prompt: 2, assistant_turn: 2, session_end: 1 },
    })
  })

  it('skips a file modified within the last hour', async () => {
    writeSession(sessionDir, SESSION, 300_000)

    const run = await backfill('--apply')

    expect(stub.received).toHaveLength(0)
    expect(JSON.parse(run.out).files).toMatchObject({ found: 1, read: 0, skipped_recent: 1 })
  })

  it('ends a session only past what a read consumed, leaving a turn written during the read for the next run', async () => {
    const path = writeSession(sessionDir, SESSION)
    const opts = { cwd: GONE_CWD }
    const tail = [
      humanPrompt(uuid(7), at(120), 'One more field: the remember-me box', opts),
      assistantText(uuid(8), at(125), 'Renamed it too.', opts),
      turnEnd(uuid(9), at(126), opts),
    ]
    const env = { HOME: home }
    const registry = loadResolverRegistry(registryFile, env)
    const resolve = createProjectResolver({ registry, overrides: new Map() }, env)
    let appended = false
    // The reader resolves the gone working directory while it reads, after it fixed where the read ends.
    const resolver: ProjectResolver = (raw) => {
      if (!appended) {
        appended = true
        appendFileSync(path, tail.map((e) => `${JSON.stringify({ sessionId: SESSION, ...e })}\n`).join(''))
      }
      return resolve(raw)
    }
    const paths = backfillPaths(stateDir)
    const endpoint = captureEventsEndpoint(stub.url)
    await openStateDir(paths, endpoint)
    const send = { env, spool: paths.spool, endpoint, tokenFile, client: { name: BACKFILL_CLIENT_NAME, version: 'test' } }
    const run = () =>
      runTranscripts({ env, projectsDir, relayLog: { path: relayLogPath(env), mustExist: false }, registry, resolver, paths, send })

    await run()

    expect(appended).toBe(true)
    expect(sentEvents().map((e) => e.type)).toEqual(['session_start', 'user_prompt', 'assistant_turn', 'user_prompt', 'assistant_turn'])

    const aged = (Date.now() - 2 * HOUR_MS) / 1000
    utimesSync(path, aged, aged)
    await run()

    expect(sentEvents().filter((e) => e.type === 'session_end').map((e) => e.occurred_at)).toEqual([at(126)])
    expect(sentEvents().filter((e) => e.type === 'user_prompt').map((e) => (e.payload as { text: string }).text)).toEqual([
      'Rename the login form fields for TST-1',
      'ok',
      'One more field: the remember-me box',
    ])
  })

  it('starts a session whose first read found only a line still being written', async () => {
    const opts = { cwd: GONE_CWD }
    const path = join(sessionDir, `${SESSION}.jsonl`)
    const line = (e: object): string => JSON.stringify({ sessionId: SESSION, ...e })
    const age = (): void => {
      const aged = (Date.now() - 2 * HOUR_MS) / 1000
      utimesSync(path, aged, aged)
    }
    writeFileSync(path, line(humanPrompt(uuid(1), at(0), 'Rename the login form fields for TST-1', opts)))
    age()

    const first = await backfill('--apply')

    expect(first.code).toBe(0)
    expect(sentEvents()).toEqual([])

    appendFileSync(path, `\n${line(assistantText(uuid(2), at(5), 'Renamed both fields.', opts))}\n${line(turnEnd(uuid(3), at(6), opts))}\n`)
    age()
    const second = await backfill('--apply')

    expect(second.code).toBe(0)
    expect(sentEvents().map((e) => e.type)).toEqual(['session_start', 'user_prompt', 'assistant_turn', 'session_end'])
  })

  it('keeps the cursor when the server does not acknowledge', async () => {
    writeSession(sessionDir, SESSION)
    stub.reply = { status: 503, body: { error: 'unavailable' } }

    const failed = await backfill('--apply')

    expect(failed.code).toBe(1)
    expect(JSON.parse(failed.out).stopped).toBe('retry_later')
    expect(readdirSync(join(stateDir, 'cursors')).filter((n) => n.endsWith('.json'))).toEqual([])
  })

  it('exits 2 on an unknown command or flag', async () => {
    let err = ''
    const io = { out: () => {}, err: (t: string) => (err += t) }
    expect(await runBackfillCli(['replay'], {}, io)).toBe(2)
    expect(await runBackfillCli(['transcripts', '--everything'], {}, io)).toBe(2)
    expect(err).toContain('unknown command "replay"')
    expect(err).toContain('unknown flag "--everything"')
  })
})
