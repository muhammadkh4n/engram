/**
 * The relay log, `~/.engram/relayed.jsonl`: what programs on this machine sent
 * into Claude Code sessions as if someone had typed it. A prompt given with
 * `claude --bg` and a form answered through a terminal look exactly like the
 * user's own typing in the transcript, so the program that sends one records it
 * here first, and must not send when that write fails.
 *
 * One JSON object per line:
 * - `{"v":1,"at":<ISO time>,"text_sha256":<relayTextHash(text)>,"session":<session id>}` for a
 *   prompt; `session` is left out where the program cannot know the id yet, as when it starts a
 *   session, and such a record matches the text in any session;
 * - `{"v":1,"at":<ISO time>,"form":<tool_use id>}` for a form's answers.
 *
 * The hash keeps the text itself out of the file. `at` is this machine's clock,
 * which also stamps the transcript.
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const RECORD_VERSION = 1
/**
 * How long after its record a prompt may appear in a transcript: the time a session takes to
 * stop, resume and take it. Past it, the same words are taken for the user's own typing.
 */
const PROMPT_WINDOW_MS = 10 * 60_000

export interface RelayLog {
  /** Whether a prompt with this text, stamped `timestamp` in session `sessionId`, was sent by a program. */
  hasPrompt(text: string, timestamp: string, sessionId: string): boolean
  /** Whether the form of this tool call was answered by a program. */
  hasForm(toolUseId: string): boolean
}

export const NO_RELAYS: RelayLog = { hasPrompt: () => false, hasForm: () => false }

/** `~/.engram/relayed.jsonl`, under the env's HOME. */
export function relayLogPath(env: Record<string, string | undefined>): string {
  return join(env.HOME || homedir(), '.engram', 'relayed.jsonl')
}

/**
 * The sha256 of a prompt with each whitespace run as one space and none at its ends: a slash
 * command is read back from its tags, which do not keep the spacing it was sent with.
 */
export function relayTextHash(text: string): string {
  return createHash('sha256').update(text.replace(/\s+/g, ' ').trim(), 'utf8').digest('hex')
}

/**
 * A relay log this version cannot read. Its message names the line, never its content; its
 * name is what a capture log records, so the cause is visible without the text.
 */
export class RelayLogError extends Error {
  override name = 'RelayLogError'
}

interface PromptRecord {
  at: number
  session: string | null
}

/**
 * The start of a record as a writer writes it, cut anywhere: JSON.stringify of a flat object whose
 * values are numbers or strings with no quote or backslash (a version, an ISO time, a hash, a session
 * or tool call id), so whole pairs, then at most part of one, and no closing brace.
 */
const CUT_SHORT_RECORD = /^\{(?:"[a-z0-9_]+":(?:\d+|"[^"\\]*"),)*(?:"[a-z0-9_]*(?:"(?::(?:\d+|"[^"\\]*"?)?)?)?)?$/

/**
 * Whether a line that is not JSON is what a failed write leaves: nothing, or the start of a
 * record. A writer starts each record on a line of its own and sends nothing when its write
 * fails, so such a line held no text that was sent. Any other line came from elsewhere and may
 * hide a record.
 */
function isCutShortRecord(line: string): boolean {
  const text = line.trim()
  return text === '' || CUT_SHORT_RECORD.test(text)
}

function parseJson(line: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(line) }
  } catch {
    return null
  }
}

/**
 * Where a log comes from: this machine's own, whose absence means nothing was ever relayed, or
 * one named for transcripts written elsewhere, which must exist.
 */
export interface RelayLogSource {
  path: string
  mustExist: boolean
}

/**
 * Reads the log. A missing file means nothing was ever relayed, unless the source must exist. Any
 * other read error, and a record this version does not understand, throws: guessing would store a
 * program's text as the user's words for good. An empty line, or the start of a record that is not
 * whole, is a write that failed part-way, whose text was therefore never sent; any other line that
 * is not JSON throws too.
 */
export async function loadRelayLog(path: string, opts: { mustExist?: boolean } = {}): Promise<RelayLog> {
  let content: string
  try {
    content = await fs.readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    if (opts.mustExist) throw new RelayLogError(`relay log ${path} does not exist`)
    return NO_RELAYS
  }
  const prompts = new Map<string, PromptRecord[]>()
  const forms = new Set<string>()
  for (const [index, line] of content.split('\n').entries()) {
    const parsed = parseJson(line)
    if (parsed === null && isCutShortRecord(line)) continue
    if (parsed === null) throw new RelayLogError(`relay log line ${index + 1} is not a record this version reads`)
    const record = (parsed.value ?? {}) as Record<string, unknown>
    const at = typeof record.at === 'string' ? Date.parse(record.at) : Number.NaN
    const known = record.v === RECORD_VERSION && !Number.isNaN(at)
    const session = record.session === undefined ? null : record.session
    if (known && typeof record.form === 'string') forms.add(record.form)
    else if (known && typeof record.text_sha256 === 'string' && (session === null || typeof session === 'string')) {
      prompts.set(record.text_sha256, [...(prompts.get(record.text_sha256) ?? []), { at, session }])
    } else throw new RelayLogError(`relay log line ${index + 1} is not a record this version reads`)
  }
  return {
    hasPrompt: (text, timestamp, sessionId) => {
      const stamped = Date.parse(timestamp)
      return (prompts.get(relayTextHash(text)) ?? []).some(
        ({ at, session }) =>
          (session === null || session === sessionId) && stamped >= at && stamped - at <= PROMPT_WINDOW_MS,
      )
    },
    hasForm: (toolUseId) => forms.has(toolUseId),
  }
}
