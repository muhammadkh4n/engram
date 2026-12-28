/**
 * Re-applying schema.sql converges a database whose memory_items predates the
 * embedding attempt and claim columns, their constraints, the version_of
 * constraint, the current pending-embedding predicate and the claiming RPC
 * signatures. CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT EXISTS leave
 * an existing table and index as they are, so each of these must arrive by
 * its own idempotent statement:
 * - the database is brought to the earlier shape (no embedding_attempts,
 *   embedding_error or claim columns, no memory_items_version_of_check or
 *   claim check, the index without the attempts clause, the pending read and
 *   the failure record without a claimant) and holds an item;
 * - two applies then exit 0, add the columns and the three constraints,
 *   rebuild the index with the attempts clause, drop the signatures without a
 *   claimant, keep the item pending, and the second apply changes nothing in
 *   the schema dump.
 * - memory_items_trust_check under its earlier rule (every evidenced
 *   observation at trust 2) is replaced by the current one, which keeps an
 *   unverified evidenced observation at trust 3, and a second apply keeps it.
 * - memory_items_kind_check and memory_items_speaker_check under their rules
 *   from before relayed utterances, or with either one missing, become a fresh
 *   database's rules, keeping the rows stored under the earlier ones.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { realPgImage, startRealPg, type RealPg } from './harness.js'

const SETUP_TIMEOUT_MS = 120_000
const TEST_TIMEOUT_MS = 120_000
const ITEM_KEY = 'schema-upgrade:existing'

const EARLIER_SHAPE = `
DROP INDEX public.idx_items_pending_embedding;
ALTER TABLE public.memory_items DROP CONSTRAINT memory_items_version_of_check;
ALTER TABLE public.memory_items DROP CONSTRAINT memory_items_embedding_claim_check;
ALTER TABLE public.memory_items DROP COLUMN embedding_error, DROP COLUMN embedding_attempts,
  DROP COLUMN embedding_claimed_by, DROP COLUMN embedding_claimed_until;
DROP FUNCTION public.engram_items_pending_embedding(integer, uuid);
DROP FUNCTION public.engram_items_renew_embedding_claims(uuid[], uuid);
DROP FUNCTION public.engram_items_record_embedding_failures(jsonb, uuid);
CREATE FUNCTION public.engram_items_pending_embedding(p_limit integer DEFAULT 32) RETURNS TABLE(id uuid, search_text text)
  LANGUAGE sql STABLE AS 'SELECT NULL::uuid, NULL::text WHERE false';
CREATE FUNCTION public.engram_items_record_embedding_failures(p_rows jsonb) RETURNS integer
  LANGUAGE sql AS 'SELECT 0';
CREATE INDEX idx_items_pending_embedding ON public.memory_items USING btree (created_at, id)
  WHERE (embedding IS NULL AND forgotten_at IS NULL AND NOT (class = 'utterance' AND speaker = 'assistant')
         AND class NOT IN ('session_index', 'legacy'));
`

describe.skipIf(!realPgImage)('re-applying schema.sql over an earlier memory_items', () => {
  let pg: RealPg

  beforeAll(async () => {
    pg = await startRealPg()
    await pg.applySchema()
    await pg.psql(EARLIER_SHAPE)
    await pg.psqlAs(
      'service_role',
      `SELECT count(*) FROM public.engram_insert_items(jsonb_build_array(jsonb_build_object(
         'class', 'artifact', 'kind', 'ledger_decision', 'speaker', 'artifact', 'trust', 1,
         'content', 'Keep the sample cache at 5 minutes.', 'search_text', 'Keep the sample cache at 5 minutes.',
         'occurred_at', '2026-01-05T09:00:00Z',
         'source', jsonb_build_object('type', 'ledger', 'event_key', '${ITEM_KEY}', 'version_of', 'ledger-decision:sample-plan:cache'))));`,
    )
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await pg?.stop()
  }, TEST_TIMEOUT_MS)

  const shape = (): Promise<string> =>
    pg.psql(`
      SELECT string_agg(line, E'\\n' ORDER BY line) FROM (
        SELECT 'column ' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, 'none') AS line
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'memory_items'
           AND column_name IN ('embedding_attempts', 'embedding_error', 'embedding_claimed_by', 'embedding_claimed_until')
        UNION ALL
        SELECT 'constraint ' || conname
          FROM pg_constraint
         WHERE conrelid = 'public.memory_items'::regclass
           AND conname IN ('memory_items_version_of_check', 'memory_items_embedding_attempts_check',
                           'memory_items_embedding_claim_check')
        UNION ALL
        SELECT 'index ' || pg_get_expr(x.indpred, x.indrelid)
          FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
         WHERE c.relname = 'idx_items_pending_embedding'
        UNION ALL
        SELECT 'function ' || p.oid::regprocedure::text
          FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('engram_items_pending_embedding', 'engram_items_renew_embedding_claims',
                             'engram_items_record_embedding_failures')
      ) s;`)

  it(
    'starts without the columns, the constraints or the attempts clause',
    async () => {
      const before = await shape()
      expect(before).not.toContain('column ')
      expect(before).not.toContain('constraint ')
      expect(before).not.toContain('embedding_attempts')
      expect(before).toContain('function engram_items_pending_embedding(integer)')
      expect(before).toContain('function engram_items_record_embedding_failures(jsonb)')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'adds them on the first apply, changes nothing on the second, and keeps the existing item pending',
    async () => {
      await pg.applySchema()
      const once = await shape()
      expect(once.split('\n').filter((l) => !l.startsWith('index '))).toEqual([
        'column embedding_attempts smallint NO 0',
        'column embedding_claimed_by uuid YES none',
        'column embedding_claimed_until timestamp with time zone YES none',
        'column embedding_error text YES none',
        'constraint memory_items_embedding_attempts_check',
        'constraint memory_items_embedding_claim_check',
        'constraint memory_items_version_of_check',
        'function engram_items_pending_embedding(integer,uuid)',
        'function engram_items_record_embedding_failures(jsonb,uuid)',
        'function engram_items_renew_embedding_claims(uuid[],uuid)',
      ])
      expect(once).toMatch(/^index .*\(embedding_attempts < 5\)/m)
      expect(once).not.toContain('session_index')
      const dumpOnce = await pg.dumpSchema()

      await pg.applySchema()
      expect(await shape()).toBe(once)
      expect(await pg.dumpSchema()).toBe(dumpOnce)

      expect(
        await pg.psql(
          `SELECT embedding_attempts FROM public.memory_items WHERE source ->> 'event_key' = '${ITEM_KEY}';`,
        ),
      ).toBe('0')
      expect(
        await pg.psqlAs(
          'service_role',
          `SELECT count(*) FROM public.engram_items_pending_embedding(256, gen_random_uuid()) p
             JOIN public.memory_items i ON i.id = p.id
            WHERE i.source ->> 'event_key' = '${ITEM_KEY}';`,
        ),
      ).toBe('1')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'rebuilds an index that has the attempts clause but still leaves session indexes out',
    async () => {
      await pg.psql(`
        DROP INDEX public.idx_items_pending_embedding;
        CREATE INDEX idx_items_pending_embedding ON public.memory_items USING btree (created_at, id)
          WHERE (embedding IS NULL AND forgotten_at IS NULL AND embedding_attempts < 5
                 AND NOT (class = 'utterance' AND speaker = 'assistant') AND class NOT IN ('session_index', 'legacy'));`)
      expect(await shape()).toContain('session_index')
      await pg.applySchema()
      const index = (await shape()).split('\n').find((l) => l.startsWith('index '))
      expect(index).toMatch(/\(embedding_attempts < 5\)/)
      expect(index).not.toContain('session_index')
      expect(index).not.toContain('legacy')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'rebuilds an index that still leaves legacy items out',
    async () => {
      await pg.psql(`
        DROP INDEX public.idx_items_pending_embedding;
        CREATE INDEX idx_items_pending_embedding ON public.memory_items USING btree (created_at, id)
          WHERE (embedding IS NULL AND forgotten_at IS NULL AND embedding_attempts < 5
                 AND NOT (class = 'utterance' AND speaker = 'assistant') AND class <> 'legacy');`)
      expect(await shape()).toContain('legacy')
      await pg.applySchema()
      const index = (await shape()).split('\n').find((l) => l.startsWith('index '))
      expect(index).toMatch(/\(embedding_attempts < 5\)/)
      expect(index).not.toContain('legacy')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'refuses a version_of over 512 characters by its own constraint',
    async () => {
      const out = await pg
        .psqlAs(
          'service_role',
          `SELECT count(*) FROM public.engram_insert_items(jsonb_build_array(jsonb_build_object(
             'class', 'artifact', 'kind', 'ledger_decision', 'speaker', 'artifact', 'trust', 1,
             'content', 'A sample decision.', 'search_text', 'A sample decision.', 'occurred_at', '2026-01-05T09:00:00Z',
             'source', jsonb_build_object('type', 'ledger', 'event_key', 'schema-upgrade:long', 'version_of', repeat('v', 513)))));`,
        )
        .then(
          () => 'accepted',
          (err: unknown) => String(err),
        )
      expect(out).toContain('memory_items_version_of_check')
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'replaces the earlier observation trust rule, so an evidenced observation can be stored at trust 3',
    async () => {
      await pg.psql(`
        ALTER TABLE public.memory_items DROP CONSTRAINT memory_items_trust_check,
          ADD CONSTRAINT memory_items_trust_check CHECK (trust = CASE class
            WHEN 'utterance' THEN (CASE WHEN speaker = 'mk' THEN 0 ELSE 3 END)
            WHEN 'mk_statement' THEN 0
            WHEN 'observation' THEN (CASE WHEN jsonb_typeof(source -> 'evidence') = 'array' AND source -> 'evidence' <> '[]'::jsonb THEN 2 ELSE 3 END)
            WHEN 'artifact' THEN 1 WHEN 'document_section' THEN 1 WHEN 'session_index' THEN 1 WHEN 'legacy' THEN 3
            ELSE -1 END);
        INSERT INTO public.memory_subjects (id, label) VALUES ('01930000-0000-7000-8000-00000000a001', 'tst upgrade subject');`)
      const observationAt = (trust: number, key: string): string => `
        INSERT INTO public.memory_items (class, kind, speaker, trust, subject_id, content, search_text, occurred_at, source)
        VALUES ('observation', 'fact', 'assistant', ${trust}, '01930000-0000-7000-8000-00000000a001',
                'The worker parks a failing event.', 'The worker parks a failing event.', '2026-01-05T09:00:00Z',
                jsonb_build_object('type', 'extraction', 'event_key', '${key}',
                                   'evidence', jsonb_build_array(jsonb_build_object('type', 'commit', 'ref', 'c0ffee5d1e9a'))));`
      await pg.psql(observationAt(2, 'schema-upgrade:trust-2'))
      const before = await pg.psql(observationAt(3, 'schema-upgrade:trust-3-before')).then(
        () => 'accepted',
        (err: unknown) => String(err),
      )
      expect(before).toContain('memory_items_trust_check')

      await pg.applySchema()
      await pg.psql(observationAt(3, 'schema-upgrade:trust-3-after'))
      const dumpOnce = await pg.dumpSchema()
      await pg.applySchema()
      expect(await pg.dumpSchema()).toBe(dumpOnce)
      expect(
        await pg.psql(
          `SELECT string_agg(trust::text, ',' ORDER BY trust) FROM public.memory_items WHERE class = 'observation';`,
        ),
      ).toBe('2,3')
    },
    TEST_TIMEOUT_MS,
  )

  const OLD_KIND_RULE = `CHECK (CASE class
    WHEN 'utterance' THEN kind IN ('user_prompt', 'user_answer', 'assistant_turn')
    WHEN 'mk_statement' THEN kind IN ('ruling', 'fact', 'correction')
    WHEN 'observation' THEN kind IN ('fact', 'procedure', 'finding')
    WHEN 'artifact' THEN kind IN ('commit', 'pr', 'ledger_decision', 'ledger_ruling', 'ruling_entry')
    WHEN 'document_section' THEN kind IN ('note', 'plan_readme', 'plan_phase', 'plan_ledger', 'plan_ledger_log', 'finding', 'audit', 'research')
    WHEN 'session_index' THEN kind IN ('session')
    WHEN 'legacy' THEN kind IN ('legacy_episode', 'legacy_digest', 'legacy_fact')
    ELSE false END)`
  const OLD_SPEAKER_RULE = `CHECK (CASE class
    WHEN 'utterance' THEN (CASE WHEN kind = 'assistant_turn' THEN speaker = 'assistant' ELSE speaker = 'mk' END)
    WHEN 'mk_statement' THEN speaker = 'mk' WHEN 'observation' THEN speaker = 'assistant'
    WHEN 'artifact' THEN speaker = 'artifact' WHEN 'document_section' THEN speaker = 'artifact'
    WHEN 'session_index' THEN speaker = 'system'
    WHEN 'legacy' THEN speaker IN ('mk', 'assistant', 'system', 'artifact')
    ELSE false END)`

  /** Both rules as Postgres prints them, or `missing`. */
  const utteranceRules = (): Promise<string> =>
    pg.psql(`
      SELECT string_agg(n || ': ' || coalesce((SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                                                WHERE c.conrelid = 'public.memory_items'::regclass AND c.conname = n), 'missing'),
                        E'\n' ORDER BY n)
        FROM unnest(ARRAY['memory_items_kind_check', 'memory_items_speaker_check']) AS n;`)

  const utterance = (kind: string, speaker: string, trust: number, key: string): string => `
    INSERT INTO public.memory_items (class, kind, speaker, trust, content, search_text, occurred_at, source)
    VALUES ('utterance', '${kind}', '${speaker}', ${trust}, 'Check the timer.', 'Check the timer.', '2026-01-05T09:00:00Z',
            jsonb_build_object('type', 'transcript', 'event_key', '${key}'));`
  const outcome = (sql: string): Promise<string> => pg.psql(sql).then(() => 'accepted', String)

  it(
    'replaces the earlier utterance kind and speaker rules, so relayed text can be stored as the assistant\'s',
    async () => {
      // The table was created by this schema.sql, so its rules are a fresh database's.
      const fresh = await utteranceRules()
      expect(fresh).toContain('relayed_prompt')
      await pg.psql(`
        ALTER TABLE public.memory_items DROP CONSTRAINT memory_items_kind_check, DROP CONSTRAINT memory_items_speaker_check,
          ADD CONSTRAINT memory_items_kind_check ${OLD_KIND_RULE},
          ADD CONSTRAINT memory_items_speaker_check ${OLD_SPEAKER_RULE};`)
      expect(await utteranceRules()).not.toBe(fresh)
      for (const [kind, speaker, trust] of [['user_prompt', 'mk', 0], ['user_answer', 'mk', 0], ['assistant_turn', 'assistant', 3]] as const) {
        expect(await outcome(utterance(kind, speaker, trust, `schema-upgrade:old-${kind}`))).toBe('accepted')
      }
      expect(await outcome(utterance('relayed_prompt', 'assistant', 3, 'schema-upgrade:relayed-before'))).toContain('memory_items_kind_check')

      await pg.applySchema()
      const dumpOnce = await pg.dumpSchema()
      await pg.applySchema()
      expect(await pg.dumpSchema()).toBe(dumpOnce)
      expect(await utteranceRules()).toBe(fresh)
      expect(
        await pg.psql(`SELECT count(*) FROM public.memory_items WHERE source ->> 'event_key' LIKE 'schema-upgrade:old-%';`),
      ).toBe('3')
      expect(await outcome(utterance('relayed_prompt', 'assistant', 3, 'schema-upgrade:relayed'))).toBe('accepted')
      expect(await outcome(utterance('relayed_answer', 'assistant', 3, 'schema-upgrade:relayed-answer'))).toBe('accepted')
      expect(await outcome(utterance('relayed_prompt', 'mk', 0, 'schema-upgrade:relayed-mk'))).toContain('memory_items_speaker_check')
      expect(await outcome(utterance('user_prompt', 'assistant', 3, 'schema-upgrade:typed-assistant'))).toContain('memory_items_speaker_check')
    },
    TEST_TIMEOUT_MS,
  )

  it.each([
    ['the kind rule current and the speaker rule earlier', `DROP CONSTRAINT memory_items_speaker_check, ADD CONSTRAINT memory_items_speaker_check ${OLD_SPEAKER_RULE}`],
    ['the speaker rule current and the kind rule earlier', `DROP CONSTRAINT memory_items_kind_check, ADD CONSTRAINT memory_items_kind_check ${OLD_KIND_RULE}`],
    ['the speaker rule missing', 'DROP CONSTRAINT memory_items_speaker_check'],
    ['both rules missing', 'DROP CONSTRAINT memory_items_kind_check, DROP CONSTRAINT memory_items_speaker_check'],
  ])(
    'brings each utterance rule to the current one on its own, from %s',
    async (_name, change) => {
      const fresh = await utteranceRules()
      // An earlier rule cannot hold the relayed rows the test before this one stored.
      await pg.psql(`DELETE FROM public.memory_items WHERE kind IN ('relayed_prompt', 'relayed_answer');`)
      await pg.psql(`ALTER TABLE public.memory_items ${change};`)
      expect(await utteranceRules()).not.toBe(fresh)
      await pg.applySchema()
      expect(await utteranceRules()).toBe(fresh)
    },
    TEST_TIMEOUT_MS,
  )
})
