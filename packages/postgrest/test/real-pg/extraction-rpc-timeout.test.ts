/**
 * The extraction RPCs that read turn groups (turn_groups itself included)
 * end their own call before the client gives up on it. Node's fetch abandons
 * a response after 300 seconds, and PostgREST does not cancel the query when
 * the client leaves, so a call that outlived its client kept running while
 * the next tick started another. PostgREST hoists a function's
 * statement_timeout to the request's transaction. Through a real PostgREST:
 * - schema.sql gives the four RPCs a 270 s statement_timeout;
 * - engram_extraction_pending, waiting on a lock past its own timeout (lowered
 *   to 1 s here so the test can reach it), ends with SQLSTATE 57014 and
 *   leaves no backend running it;
 * - a function without a timeout of its own runs past that bound, so no role
 *   default is doing the work.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { postgrestImage, realPgImage, startRealPg, type PostgrestEndpoint, type RealPg } from './harness.js'

const SETUP_TIMEOUT_MS = 120_000
const TEST_TIMEOUT_MS = 60_000

const BOUNDED_RPCS = [
  'engram_extraction_pending',
  'engram_extraction_session_anchors',
  'engram_extraction_turn_groups',
  'engram_extraction_window',
]

const PENDING_SIGNATURE = 'public.engram_extraction_pending(text, integer, integer, timestamp with time zone)'

const UNBOUNDED_SLEEP = `
  CREATE FUNCTION public.tst_unbounded_sleep() RETURNS integer
    LANGUAGE plpgsql
    AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN 1; END $$;
  GRANT EXECUTE ON FUNCTION public.tst_unbounded_sleep() TO service_role;`

interface RpcResult {
  status: number
  code: string | null
  ms: number
}

describe.skipIf(!realPgImage || !postgrestImage)('extraction RPC timeouts through PostgREST on real Postgres', () => {
  let pg: RealPg
  let endpoint: PostgrestEndpoint
  let appliedConfigs: string

  beforeAll(async () => {
    pg = await startRealPg({ withPostgrest: true })
    await pg.applySchema()
    appliedConfigs = await pg.psql(
      `SELECT string_agg(p.proname || '=' || coalesce(array_to_string(p.proconfig, ';'), ''), ',' ORDER BY p.proname)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = ANY (ARRAY['${BOUNDED_RPCS.join("','")}']);`,
    )
    // Lowered before PostgREST loads its schema cache, which holds the
    // function settings it hoists.
    await pg.psql(`ALTER FUNCTION ${PENDING_SIGNATURE} SET statement_timeout TO '1s';`)
    await pg.psql(UNBOUNDED_SLEEP)
    endpoint = await pg.startPostgrest()
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await pg?.stop()
  }, TEST_TIMEOUT_MS)

  async function rpc(name: string, args: Record<string, unknown> = {}): Promise<RpcResult> {
    const started = Date.now()
    const response = await fetch(`${endpoint.url}/rpc/${name}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.serviceJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    })
    const body = (await response.json()) as { code?: string }
    return { status: response.status, code: response.ok ? null : (body.code ?? null), ms: Date.now() - started }
  }

  it('gives every RPC that reads turn groups a 270 s statement_timeout', () => {
    expect(appliedConfigs.split(',')).toEqual(
      BOUNDED_RPCS.map((name) => `${name}=search_path=public;statement_timeout=270s`),
    )
  })

  it(
    'ends engram_extraction_pending at its own statement_timeout and leaves no backend running it',
    async () => {
      const locker = await pg.session()
      try {
        await locker.run('BEGIN; LOCK TABLE public.memory_extraction_runs IN ACCESS EXCLUSIVE MODE;')
        const pending = await rpc('engram_extraction_pending', {
          p_version: 'extract-test',
          p_limit: 20,
          p_idle_seconds: 1800,
          p_now: '2026-10-01T09:00:00Z',
        })
        expect(pending).toMatchObject({ status: 500, code: '57014' })
        // Ended by the 1 s bound while the lock was still held.
        expect(pending.ms).toBeLessThan(4_000)
        const running = await pg.psql(
          `SELECT count(*) FROM pg_stat_activity
            WHERE state = 'active' AND query LIKE '%engram_extraction_pending%' AND pid <> pg_backend_pid();`,
        )
        expect(Number(running)).toBe(0)
      } finally {
        await locker.run('ROLLBACK;')
        await locker.close()
      }
    },
    TEST_TIMEOUT_MS,
  )

  it(
    'lets a function without a statement_timeout of its own run past that bound',
    async () => {
      const unbounded = await rpc('tst_unbounded_sleep')
      expect(unbounded).toMatchObject({ status: 200, code: null })
      expect(unbounded.ms).toBeGreaterThanOrEqual(1_000)
    },
    TEST_TIMEOUT_MS,
  )
})
