/**
 * What one engram_extraction_turn_groups call costs on real Postgres as the
 * turns earlier runs observed pile up. The pending read calls it for every
 * session on each worker tick. Each open prompt shows the latest turn before
 * it when an earlier run observed that turn; that lookup must run once per
 * open prompt. Postgres cannot estimate how many turn ids the runs'
 * stats.observation_sources hold, and a plan that repeats the lookup for
 * every observed turn costs observed turns times open prompts: on the
 * production backlog that call ran past the client's timeout on every tick.
 *
 * With the open prompts fixed, ten times the observed turns must cost less
 * than twice the shared buffers, and the call must return the same rows: one
 * per open prompt, observed exactly when a run listed its turn.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { realPgImage, startRealPg, type RealPg } from './harness.js'

const SETUP_TIMEOUT_MS = 120_000
const TEST_TIMEOUT_MS = 300_000
const VERSION = 'extract-test'
const OPEN_SESSIONS = 60
const TURNS_PER_RUN = 100
const BASE_TIME = '2026-10-01 09:00:00+00'

/**
 * Turns earlier runs observed, in one history session whose prompts all have
 * a succeeded run, so the history adds no row to the output:
 * - `seen` assistant turns, one a minute;
 * - one prompt per TURNS_PER_RUN turns after them, each with a succeeded run
 *   listing its share of the turns in stats.observation_sources.
 * Then OPEN_SESSIONS sessions of one assistant turn and the open prompt after
 * it. The first history run also lists the turns of the even open sessions.
 */
function seedSql(seen: number): string {
  const runs = Math.ceil(seen / TURNS_PER_RUN)
  return `
    TRUNCATE public.memory_items, public.memory_extraction_runs CASCADE;
    INSERT INTO public.memory_items (class, kind, speaker, trust, session_id, content, search_text, occurred_at, source)
    SELECT 'utterance', 'assistant_turn', 'assistant', 3, 'tst-hist', 'turn ' || i, 'turn ' || i,
           timestamptz '${BASE_TIME}' + i * interval '1 minute',
           jsonb_build_object('type', 'transcript', 'event_key', 'hist-turn:' || i)
      FROM generate_series(1, ${seen}) AS i;
    INSERT INTO public.memory_items (class, kind, speaker, trust, session_id, content, search_text, occurred_at, source)
    SELECT 'utterance', 'user_prompt', 'mk', 0, 'tst-hist', 'prompt ' || j, 'prompt ' || j,
           timestamptz '${BASE_TIME}' + (${seen} + j) * interval '1 minute',
           jsonb_build_object('type', 'transcript', 'event_key', 'hist-prompt:' || j)
      FROM generate_series(1, ${runs}) AS j;
    INSERT INTO public.memory_items (class, kind, speaker, trust, session_id, content, search_text, occurred_at, source)
    SELECT 'utterance', u.kind, u.speaker, u.trust, format('tst-open-%s', lpad(n::text, 3, '0')), u.kind || ' ' || n,
           u.kind || ' ' || n, timestamptz '${BASE_TIME}' + (n * 10 + u.minute) * interval '1 minute',
           jsonb_build_object('type', 'transcript', 'event_key', format('open-%s:%s', u.kind, n))
      FROM generate_series(1, ${OPEN_SESSIONS}) AS n,
           (VALUES ('assistant_turn', 'assistant', 3, 0), ('user_prompt', 'mk', 0, 1)) AS u(kind, speaker, trust, minute);
    INSERT INTO public.memory_extraction_runs (session_id, anchor_item_id, extractor_version, model, started_at,
                                               finished_at, status, stats)
    SELECT 'tst-hist', p.id, '${VERSION}', 'test-model', timestamptz '${BASE_TIME}', timestamptz '${BASE_TIME}',
           'succeeded',
           jsonb_build_object('observation_sources',
             (SELECT jsonb_agg(t.id ORDER BY t.id)
                FROM public.memory_items t
               WHERE (t.session_id = 'tst-hist' AND t.kind = 'assistant_turn'
                      AND (split_part(t.source ->> 'event_key', ':', 2)::int - 1) / ${TURNS_PER_RUN} + 1
                          = split_part(p.source ->> 'event_key', ':', 2)::int)
                  OR (split_part(p.source ->> 'event_key', ':', 2) = '1' AND t.kind = 'assistant_turn'
                      AND t.session_id LIKE 'tst-open-%'
                      AND split_part(t.source ->> 'event_key', ':', 2)::int % 2 = 0)))
      FROM public.memory_items p
     WHERE p.session_id = 'tst-hist' AND p.kind = 'user_prompt';
    ANALYZE public.memory_items;
    ANALYZE public.memory_extraction_runs;`
}

/** The call's rows in its own order, with each id named by its event key so both seeds compare. */
const OUTPUT = `
  SELECT coalesce(string_agg(concat_ws('|', g.session_id, tk.source ->> 'event_key', ok.source ->> 'event_key',
                                       ak.source ->> 'event_key', g.observed), ',' ORDER BY g.ord), '')
    FROM public.engram_extraction_turn_groups('${VERSION}', NULL, true) WITH ORDINALITY AS g(session_id, turn_id, owner_id, anchor_id, observed, ord)
    LEFT JOIN public.memory_items tk ON tk.id = g.turn_id
    LEFT JOIN public.memory_items ok ON ok.id = g.owner_id
    LEFT JOIN public.memory_items ak ON ak.id = g.anchor_id;`

interface Measured {
  buffers: number
  rows: string[]
}

describe.skipIf(!realPgImage)('engram_extraction_turn_groups cost on real Postgres', () => {
  let pg: RealPg

  beforeAll(async () => {
    pg = await startRealPg()
    await pg.applySchema()
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await pg?.stop()
  }, TEST_TIMEOUT_MS)

  async function measure(seen: number): Promise<Measured> {
    await pg.psql(seedSql(seen))
    const plan = JSON.parse(
      await pg.psql(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*) FROM public.engram_extraction_turn_groups('${VERSION}', NULL, true);`,
      ),
    ) as Array<{ Plan: Record<string, number> }>
    const top = plan[0]!.Plan
    const output = await pg.psql(OUTPUT)
    return {
      buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0),
      rows: output === '' ? [] : output.split(','),
    }
  }

  function expectedRows(): string[] {
    return Array.from({ length: OPEN_SESSIONS }, (_, i) => {
      const n = i + 1
      const sid = `tst-open-${String(n).padStart(3, '0')}`
      return `${sid}|open-assistant_turn:${n}|open-user_prompt:${n}|open-user_prompt:${n}|${n % 2 === 0 ? 't' : 'f'}`
    })
  }

  it(
    'reads less than twice the buffers for ten times the observed turns, and returns the same rows',
    async () => {
      const small = await measure(200)
      const large = await measure(2000)

      expect(small.rows).toEqual(expectedRows())
      expect(large.rows).toEqual(expectedRows())
      expect(large.rows.filter((row) => row.endsWith('|t'))).toHaveLength(OPEN_SESSIONS / 2)
      expect(large.buffers).toBeLessThan(2 * small.buffers)
    },
    TEST_TIMEOUT_MS,
  )
})
