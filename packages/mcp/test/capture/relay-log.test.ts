/**
 * The relay log: which prompts and form answers a program on this machine sent
 * into a session, as the program recorded them before sending.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRelayLog, relayLogPath, relayTextHash } from '../../src/capture/relay-log.js'

const SENT = '2026-10-05T10:00:00.000Z'
const SESSION = '00000000-0000-4000-8000-000000007701'
const OTHER_SESSION = '00000000-0000-4000-8000-000000007702'
const after = (ms: number): string => new Date(Date.parse(SENT) + ms).toISOString()

let home: string
let env: Record<string, string>

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'engram-relay-log-'))
  env = { HOME: home }
  mkdirSync(join(home, '.engram'))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const write = (...lines: unknown[]): void =>
  writeFileSync(relayLogPath(env), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
const prompt = (text: string): unknown => ({ v: 1, at: SENT, text_sha256: relayTextHash(text) })

describe('relayTextHash', () => {
  it('is the sha256 of the text with whitespace runs collapsed, the value a writer in another repo must produce', () => {
    expect(relayTextHash('  /review  src/a.ts\n\nplease \u00e9 \n')).toBe(relayTextHash('/review src/a.ts please \u00e9'))
    expect(relayTextHash('/review src/a.ts please \u00e9')).toBe('85ed913ee2f7e5ba7d934e7678533081e00c8b3dc7d6961b74d9bdff207bfc6c')
  })
})

describe('loadRelayLog', () => {
  it('knows nothing when no program ever wrote one', async () => {
    const log = await loadRelayLog(relayLogPath(env))
    expect(log.hasPrompt('anything', SENT, SESSION)).toBe(false)
    expect(log.hasForm('toolu_1')).toBe(false)
  })

  it('refuses a missing log that was named for transcripts from elsewhere, so none is taken for an empty one', async () => {
    await expect(loadRelayLog(relayLogPath(env), { mustExist: true })).rejects.toMatchObject({ name: 'RelayLogError' })
  })

  it('matches a prompt by its text, whitespace aside, from its record until ten minutes later', async () => {
    write(prompt('run the\ntests '))
    const log = await loadRelayLog(relayLogPath(env))
    expect(log.hasPrompt('run the tests', after(0), SESSION)).toBe(true)
    expect(log.hasPrompt('run the tests', after(10 * 60_000), SESSION)).toBe(true)
    expect(log.hasPrompt('run the tests', after(10 * 60_000 + 1), SESSION)).toBe(false)
    expect(log.hasPrompt('run the tests', after(-60_000), SESSION)).toBe(false)
    expect(log.hasPrompt('run the test', after(0), SESSION)).toBe(false)
  })

  it('matches a prompt recorded for a session only in that session', async () => {
    write({ ...(prompt('go') as object), session: SESSION })
    const log = await loadRelayLog(relayLogPath(env))
    expect(log.hasPrompt('go', after(1000), SESSION)).toBe(true)
    expect(log.hasPrompt('go', after(1000), OTHER_SESSION)).toBe(false)
  })

  it('checks every record of a text sent more than once', async () => {
    write({ ...(prompt('go') as object), at: after(-3_600_000) }, prompt('go'))
    expect((await loadRelayLog(relayLogPath(env))).hasPrompt('go', after(1000), SESSION)).toBe(true)
  })

  it('matches a form by its tool call id at any time', async () => {
    write({ v: 1, at: SENT, form: 'toolu_1' })
    const log = await loadRelayLog(relayLogPath(env))
    expect(log.hasForm('toolu_1')).toBe(true)
    expect(log.hasForm('toolu_2')).toBe(false)
  })

  it.each([
    '{"v":1,"at":"2026-10',
    '{"v',
    '{',
    '{"',
    '{"v":1,',
    '{"v":',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","text_sha256":"ab',
    '{"v":1,"form":"toolu_1"',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","text_sha256":"ab","sess',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","text_sha256":"ab","session":"0000',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","form"',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","form":',
    '',
    '   ',
  ])(
    'skips a line a failed write cut short, %j, whose text was never sent',
    async (torn) => {
      write(torn, prompt('go'))
      expect((await loadRelayLog(relayLogPath(env))).hasPrompt('go', SENT, SESSION)).toBe(true)
    },
  )

  it.each([
    'garbage',
    '}{',
    '"v":1,"at":"2026-10-05T10:00:00.000Z","form":"x"}',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","form":"toolu_1",}',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z"}{"v":1',
    '{"v": 1, "form": "x"',
    '{"v":01,"at":"2026-10-05T10:00:00.000Z","text_sha256":"abc"',
    '{"v":01',
    '{"v":"x',
    '{"zz',
    '{"zz":1,',
    '{"v":1,"at":2026',
    '{"v":1,"text":"run the tests"',
    '{"v":1.5,',
    '{"v":-1,',
    '{"v":1,"v":1,"v":1,',
    '{"v":1,"at":"2026-10-05T10:00:00.000Z","a',
    '{"v":1,"form":"toolu_1","text_sha256":"ab',
    '{"v":1,"form":"toolu_1","s',
    '{"v":1,"text_sha256":"ab","form"',
  ])(
    'refuses a line no writer of the log leaves, %j, as it may hide a record',
    async (junk) => {
      write(prompt('go'), junk)
      const refused = loadRelayLog(relayLogPath(env))
      await expect(refused).rejects.toThrow('relay log line 2 is not a record this version reads')
      await expect(refused).rejects.toMatchObject({ name: 'RelayLogError' })
    },
  )

  it.each([
    ['a later version', { v: 2, at: SENT, form: 'x' }],
    ['a time that does not parse', { v: 1, at: 'soon', form: 'x' }],
    ['neither a text nor a form', { v: 1, at: SENT }],
    ['a session that is not text', { v: 1, at: SENT, text_sha256: 'ab', session: 7 }],
    ['a value that is not an object', 7],
  ])('refuses a record with %s, without printing it, under an error a log can name', async (_name, record) => {
    write(prompt('go'), record)
    const refused = loadRelayLog(relayLogPath(env))
    await expect(refused).rejects.toThrow('relay log line 2 is not a record this version reads')
    await expect(refused).rejects.toMatchObject({ name: 'RelayLogError' })
  })

  it('refuses a log that cannot be read', async () => {
    mkdirSync(relayLogPath(env))
    await expect(loadRelayLog(relayLogPath(env))).rejects.toThrow('EISDIR')
  })
})
