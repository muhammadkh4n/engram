/**
 * The extraction RPCs that read turn groups (turn_groups itself included)
 * end their own call before the client gives up on it. Node's fetch abandons
 * a response after 300 seconds,
 * and PostgREST does not cancel the query when the client leaves, so a call
 * that outlived its client kept running while the next tick started another.
 * PostgREST hoists a function's statement_timeout to the request's
 * transaction: through a real PostgREST, a function's own timeout ends the
 * call with SQLSTATE 57014 and leaves no backend running it, while a function
 * without one runs past that bound (no role default is doing the work).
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

const TEST_FUNCTIONS = `
  CREATE FUNCTION public.tst_bounded_sleep() RETURNS integer
    LANGUAGE plpgsql SET statement_timeout TO '1s'
    AS $$ BEGIN PERFORM pg_sleep(4); RETURN 1; END $$;
  CREATE FUNCTION public.tst_unbounded_sleep() RETURNS integer
    LANGUAGE plpgsql
    AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN 1; END $$;
  GRANT EXECUTE ON FUNCTION public.tst_bounded_sleep() TO service_role;
  GRANT EXECUTE ON FUNCTION public.tst_unbounded_sleep() TO service_role;`

interface RpcResult {
  status: number
  code: string | null
  ms: number
}

describe.skipIf(!realPgImage || !postgrestImage)('extraction RPC timeouts through PostgREST on real Postgres', () => {
  let pg: RealPg
  let endpoint: PostgrestEndpoint

  beforeAll(async () => {
    pg = await startRealPg({ withPostgrest: true })
    await pg.applySchema()
    await pg.psql(TEST_FUNCTIONS)
    endpoint = await pg.startPostgrest()
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await pg?.stop()
  }, TEST_TIMEOUT_MS)

  async function rpc(name: string): Promise<RpcResult> {
    const started = Date.now()
    const response = await fetch(`${endpoint.url}/rpc/${name}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.serviceJwt}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const body = (await response.json()) as { code?: string }
    return { status: response.status, code: response.ok ? null : (body.code ?? null), ms: Date.now() - started }
  }

  it('sets statement_timeout on every RPC that reads turn groups', async () => {
    const out = await pg.psql(
      `SELECT string_agg(p.proname || '=' || coalesce(array_to_string(p.proconfig, ';'), ''), ',' ORDER BY p.proname)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = ANY (ARRAY['${BOUNDED_RPCS.join("','")}']);`,
    )
    expect(out.split(',')).toEqual(BOUNDED_RPCS.map((name) => `${name}=search_path=public;statement_timeout=270s`))
  })

  it(
    "ends a call at the function's statement_timeout and leaves no backend running it",
    async () => {
      const bounded = await rpc('tst_bounded_sleep')
      expect(bounded).toMatchObject({ status: 500, code: '57014' })
      // Ended by the 1 s bound, before the 4 s sleep would have returned.
      expect(bounded.ms).toBeLessThan(4_000)
      const running = await pg.psql(
        `SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%tst_bounded_sleep%' AND pid <> pg_backend_pid();`,
      )
      expect(Number(running)).toBe(0)

      const unbounded = await rpc('tst_unbounded_sleep')
      expect(unbounded).toMatchObject({ status: 200, code: null })
      expect(unbounded.ms).toBeGreaterThanOrEqual(1_000)
    },
    TEST_TIMEOUT_MS,
  )
})
