# @engram-mem/core

The brain of Engram. Core memory engine with 5 cognitive systems, intent-driven retrieval, and consolidation cycles.

## Installation

```bash
npm install @engram-mem/core
```

Requires a storage adapter. See @engram-mem/sqlite (local SQLite + BM25) or @engram-mem/postgrest (any PostgREST endpoint — hosted Supabase or self-hosted Postgres).

## Quick Example

```javascript
import { createMemory } from '@engram-mem/core'
import { sqliteAdapter } from '@engram-mem/sqlite'

const memory = createMemory({ storage: sqliteAdapter() })
await memory.initialize()

// Ingest
await memory.ingest({ role: 'user', content: 'I prefer TypeScript' })

// Recall
const result = await memory.recall('What languages do you like?')
console.log(result.formatted)

await memory.dispose()
```

## API Reference

### createMemory(options)

Factory function that creates a Memory instance.

```typescript
interface MemoryOptions {
  storage: StorageAdapter           // Required: where to store memories
  intelligence?: IntelligenceAdapter // Optional: embeddings + summarization
  consolidation?: {
    schedule: 'auto' | 'manual'     // Default: 'manual'
  }
  tokenizer?: (text: string) => number  // For token budgets (optional)
}
```

### Memory Class

#### `initialize(): Promise<void>`

Initialize storage. Must be called before any operations.

```javascript
await memory.initialize()
```

#### `ingest(message): Promise<void>`

Store a message. Auto-detects salience, extracts entities, creates temporal edges.

```typescript
interface Message {
  sessionId?: string  // Defaults to 'default'
  role: 'user' | 'assistant' | 'system'
  content: string
  metadata?: Record<string, unknown>
}

await memory.ingest({
  role: 'user',
  content: 'My deploy target is AWS ECS',
  metadata: { source: 'slack' }
})
```

#### `ingestBatch(messages): Promise<void>`

Store multiple messages at once. More efficient than calling ingest repeatedly.

```javascript
const messages = [
  { role: 'user', content: 'Message 1' },
  { role: 'assistant', content: 'Response 1' },
  { role: 'user', content: 'Message 2' },
]
await memory.ingestBatch(messages)
```

#### `recall(query, opts?): Promise<RecallResult>`

Intent-analyzed, association-walked, primed recall. The core retrieval operation.

```typescript
interface RecallResult {
  memories: RetrievedMemory[]       // Directly matched memories
  associations: RetrievedMemory[]   // Found via association walk
  intent: IntentResult              // Detected intent
  primed: string[]                  // Topics primed for this conversation's next recalls ([] without conversationKey)
  estimatedTokens: number           // Token count for assembled context
  formatted: string                 // Ready to inject into system prompt
  sessions?: SessionGroup[]         // v0.6: session-completeness ranking (additive)
  synthesis?: SynthesisBlock | null // v0.6: opt-in derived-from-memory block (see below)
}

interface RetrievedMemory {
  id: string
  type: 'episode' | 'digest' | 'semantic' | 'procedural'
  content: string
  relevance: number  // 0-1, including priming boost
  source: 'recall' | 'association' | 'priming'
  metadata: Record<string, unknown>
}

const result = await memory.recall('What are deployment preferences?')
console.log(`Found ${result.memories.length} direct memories`)
console.log(`Plus ${result.associations.length} associated memories`)
console.log(`Context tokens: ${result.estimatedTokens}`)
```

Options:

```typescript
interface RecallOptions {
  embedding?: number[]    // Pre-computed embedding (skip embedding service call)
  tokenBudget?: number    // Cap on estimateTokens(formatted); overrides ENGRAM_RECALL_TOKEN_BUDGET
  projectId?: string      // Per-call project scope (overrides the instance default)
  synthesize?: boolean | SynthesizeOpts  // Opt-in synthesis block (see below)
  now?: Date              // Reference instant: synthesis arithmetic, expansion's date, recency aging
  reconsolidate?: boolean // Default true; false makes the recall read-only
  conversationKey?: string // The caller's conversation, for priming only; never filters results
}

const result = await memory.recall(query, { tokenBudget: 2000 })
```

`tokenBudget` bounds the `formatted` text, not retrieval: `memories` and `associations` still hold the full ranked lists, and `result.payload` says what the text carried (`emittedMemories`, `emittedAssociations`, `emittedFaint`, `truncated`, and the character span of each emitted item). It must be a positive integer (a `RangeError` otherwise) and takes precedence over the `ENGRAM_RECALL_TOKEN_BUDGET` environment variable. Tokens are estimated as `ceil(chars / 4)`, headers included.

Repeatable recall. Query expansion and HyDE are sampled model calls, so the same question would get different keyword variants on every call and a different ranking each time. Each `Memory` instance keeps their outputs in an in-memory LRU cache shared by every recall on it, keyed by the step, the query (trimmed, inner whitespace collapsed, case kept) and, for expansion, the calendar date its prompt states (`expansionReferenceDate` on the intelligence adapter; the exact instant when the adapter does not report it; `undated` without `now`). A rejected call, an empty expansion or a blank HyDE document is never cached. `ENGRAM_RECALL_LLM_CACHE_MAX` sets the entry count (non-negative integer, default `1000`, `0` disables the cache) and `ENGRAM_RECALL_LLM_CACHE_TTL_MIN` the minutes an entry is served (positive integer, default `1440`); both are read when the `Memory` is constructed, and a malformed value throws, naming the variable. The recency term ages each row against the recall's `now` when given (else the wall clock, read once per search), so a fixed `now` gives the same scores however much real time passes between calls.

The text is assembled in a fixed section order: Recalled Memories, Related Memories, Knowledge Domain Context, Context, Faint Associations. Each section emits a prefix of its own ranking (the prefix rule): within a section the first item that does not fit ends that section, so a smaller item never jumps a better-ranked one. Under a budget, Related Memories holds a share of the room, no item exceeds the item cap, the first Recalled and Related items are cut to their section's room, and a cut item always keeps at least 40 content chars after its tag or is not emitted; `ENGRAM_RECALL_RELATED_SHARE` and `ENGRAM_RECALL_ITEM_MAX_TOKENS` are described in the `@engram-mem/mcp` README. Two more environment variables shape the text: `ENGRAM_RECALL_EMIT_K` (emit only the first K Recalled memories) and `ENGRAM_RECALL_FAINT` (`on` by default, `off` drops the Faint Associations section). Unset, empty or absent, each means no limit, so `formatted` is the same unbounded text as before; a malformed value throws, naming the variable.

Priming (`conversationKey`). After a recall, every keyword (3+ characters, not a stop word) found in two or more of its results is primed for the next 5 recalls of the same conversation, with boost 0.15 × min(count, 5). A later recall in that conversation adds the summed boost of the primed topics among a candidate's own keywords (whole tokens: a primed `art` does not match `start`), capped at 0.30, to its fused score; the primed topics also seed graph spreading activation as context, and the last intent is passed to the next intent analysis. All of this state belongs to the conversation named by `conversationKey`: two conversations never see each other's priming, and a recall without a key reads and writes none. The 5-recall horizon counts that conversation's recalls only, and a conversation's state is dropped once it has expired. At most 500 conversations (`DEFAULT_MAX_CONVERSATIONS`) are kept; past that the least recently recalled one is dropped. The state lives in process memory and is not persisted. `ENGRAM_RECALL_PRIMING` (`on` by default, read on every recall) set to `off` disables the boost, the context seeds and the intent carry-over even for a keyed recall; any other value throws, naming the variable. A blank `conversationKey` throws. `forget()` previews never read or prime a conversation. Recalls through a `session()` handle use the session id as the key.

Ranking priors (read on every recall call; each is `on` or `off`, default `off`; any other value throws, naming the variable). With both off, ranking is unchanged.

- `ENGRAM_RECALL_HUB_DAMPING` — damps memories recalled far more often than their tier. For episode, semantic and procedural candidates, T = max(p99 of the tier's access_count, 10); the factor is 1 when access ≤ T, else `1 / (1 + ln(access / T))`. Digests get 1. The p99 comes from the storage's `accessCountQuantile` and is cached per storage instance for 10 minutes. On PostgREST it needs the `engram_access_count_quantile` function, so re-apply `packages/postgrest/schema.sql` before turning this on; with the function missing, hub damping is a no-op that logs one warning per process.
- `ENGRAM_RECALL_SEMANTIC_CONFIDENCE` — semantic candidates are scaled by `0.5 + 0.5 · clamp(confidence, 0, 1)`.

The prior is the product of the enabled factors. It multiplies each primary candidate's score, and after reranking it multiplies the rerank component again: `blended = w · rerank · prior + (1 − w) · relevance`. Graph associations are unaffected. A memory whose prior is not 1 carries it as `rankPrior`.

Exposure (`shown_count`, `last_shown`), co-recalled edges and graph edge weights are recorded only for the memories and associations the text emitted, with one `recordShown` call per tier. Recall never changes access counts or confidence: `access_count` counts recurrence (a near-duplicate ingest, a fact consolidation extracts again), so the ranking bonus it feeds is not raised by display. On PostgREST exposure needs the `engram_record_shown` function, so re-apply `packages/postgrest/schema.sql`; the SQLite store records no exposure. `reconsolidate: false` records nothing, for measurement harnesses and previews that must not change those counts.

Recall links (read on every recall call; a malformed value throws, naming the variable, before any search runs). Recall writes links because of what it displayed, and the association walk follows them on the next recall: a new `co_recalled` edge starts at strength 0.2, the walk's minimum. These switches turn each part off; their defaults are the behaviour above, and with all three at their defaults recall output and every storage and graph call are unchanged.

- `ENGRAM_RECALL_CORECALL` — `on` (default) or `off`. `off` creates and strengthens no `co_recalled` edge.
- `ENGRAM_RECALL_GRAPH_REINFORCE` — `on` (default) or `off`. `off` skips `strengthenTraversedEdges`, which otherwise adds weight to the graph relationships between consecutive emitted memories.
- `ENGRAM_RECALL_WALK_EXCLUDE` — a comma list of edge types (`temporal`, `causal`, `topical`, `supports`, `contradicts`, `elaborates`, `derives_from`, `co_recalled`) the SQL association walk does not follow at any hop, e.g. `co_recalled`. That walk runs when no graph is configured or the graph has no node for any seed; graph spreading activation is not affected. Unset or empty excludes nothing; an entry that is not an edge type throws. On PostgREST this needs `engram_association_walk` with the `p_exclude_types` parameter, so re-apply `packages/postgrest/schema.sql` before setting it; with nothing excluded the adapter sends the same request as before. The SQLite store's walk does not support the exclusion and follows every type.

Exposure is recorded whatever these are set to.

Graph fan effect (`ENGRAM_RECALL_FAN`, read on every recall call; a value other than `on`, `off` or empty throws, naming the variable). `off` (default, also when unset or empty) leaves recall unchanged. `on` changes only recall's graph association stage: it passes `fanEffect: true` to `spreadActivation` and does not seed the Project node, since the vector and lexical stages already apply the project boost and every project member would tie from that node. Under the fan effect each step's strength is the decay times the fan factor `ln(N / deg) / ln(N)` of the node the step leaves (`N` the Memory count, `deg` that node's relationship count), and Project nodes and the default Session never relay. Edge weights only decide which edges a path may use (`minWeight`); they are not multiplied in, because they mix per-type ingest constants, shares of a digest's sources and time decay that only some relationship types receive, so they are not comparable across types. A neighbour's activation adds up over every distinct route from a seed (paths that revisit no node; parallel relationships between the same nodes count once) and then across seeds, so it can exceed 1. Dream-cycle replay and attribute pattern completion never set the option and spread exactly as before.

Fusion config (`ENGRAM_RECALL_FUSION`). The weights, thresholds and candidate counts that merge the vector and lexical legs, trigger the HyDE and pattern-completion passes and blend in the reranker are one validated config, resolved per recall and per key from, highest precedence first: the call's `strategyOverride: { fusion }` (a `Partial<FusionConfig>`), the `ENGRAM_RECALL_FUSION` environment variable (a JSON object, read on every call; empty means unset), and the defaults (`DEFAULT_FUSION_CONFIG`). With neither override set, ranking is byte-identical to the built-in constants. An unknown key, a non-number or an out-of-range value throws an error naming the key. The env variable is meant only for adopting a config that a measured grid (`packages/bench`, `fusion-grid`) has shown to beat the defaults, not for hand tuning.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `lexicalWeight` | `0.15` | [0, 1] | weight of the lexical boost added to a candidate's score |
| `lexicalCandidateFactor` | `5` | integer 1–50 | lexical candidates requested per result slot (`maxResults × factor`) |
| `vectorCandidateFactor` | `4` | integer 1–50 | vector candidates requested per result slot |
| `recencyDecayHours` | `720` | > 0 | time constant of the recency term, `recencyBias × exp(-ageHours / this)` |
| `accessBoostPerAccess` | `0.01` | [0, 1] | score added per recorded access |
| `accessBoostCap` | `0.1` | [0, 1] | upper bound of the summed access boost |
| `assistantRoleBoost` | `0.05` | [0, 1] | score added to assistant-role memories |
| `recallFailurePenalty` | `0.4` | [0, 1] | multiplier for an assistant message that only reports a failed recall |
| `lexicalReserveShare` | `0.5` | [0, 1] | share of `maxResults` reserved for lexical hits that missed the fused cut (only when a reranker follows) |
| `hydeTopScoreBelow` | `0.3` | ≥ 0 | HyDE fires when the top fused score is below this |
| `patternTopScoreBelow` | `0.2` | ≥ 0 | pattern completion fires when the top score after HyDE is below this |
| `rrfK` | `60` | ≥ 0 | k of the reciprocal-rank fusion of the direct and HyDE lists |
| `rerankWeight` | `0.7` | [0, 1] | reranker share of the blended score, single-hop queries |
| `rerankWeightMultiHop` | `0.85` | [0, 1] | reranker share of the blended score, multi-hop and temporal queries |

Thresholds are bounded below only because fused scores are sums of several terms and can exceed 1.

##### Synthesize mode (v0.6)

`synthesize: true` computes a **derived-from-memory block** over the recalled memories, returns it as `result.synthesis`, and appends its text to `formatted`. The `memories` array is byte-identical whether synthesis runs or not, and an explicit block header tells the answerer to verify against the memories above (abstention safety).

```typescript
const result = await memory.recall('write the commit message', { synthesize: true })
// result.synthesis?.text →
// ### Derived from memory (computed deterministically — verify against the memories above; …)
// - [constraint] Stated user preference (s42, 2026-07-01): "no attribution lines
//   in commit messages" Apply this stated preference when answering — do not
//   merely mention it.
```

By default only **preference constraint-surfacing** renders: stated user preferences quoted verbatim with session/date citations. This path is code-only — zero LLM calls at recall time — and it is the synthesis component with a significant judged gain under a current answerer (LongMemEval-S preference questions: 30.0% → 53.3% strict accuracy, p = 0.016).

```typescript
interface SynthesizeOpts {
  maxEvidenceSessions?: number   // Cap evidence to the first K distinct sessions (rank order)
  includeComputeNotes?: boolean  // Default false — see below
}
```

`includeComputeNotes: true` additionally renders the **temporal date-arithmetic** and **aggregation counting** sections: an LLM evidence-selection call per fired recall, deterministic arithmetic and template rendering, a date-anchoring hard guard (any block citing a calendar date absent from the source evidence is dropped), and no-LLM degradation tiers when no selection adapter is available. Leave it off for current thinking-tier answerers — they recompute dates and counts from the raw sessions themselves, and injected notes measured noise-level to slightly negative on judged benchmarks. Opt in for weak answerers that cannot do their own date/count arithmetic.

The structured block:

```typescript
interface SynthesisBlock {
  intent: 'temporal' | 'aggregation' | 'preference'
  method: 'date-arithmetic' | 'count-enumerate' | 'constraint-surface'
        | 'temporal-grounding' | 'evidence-index'   // last two = no-LLM degradation tier
  text: string                // Rendered block (also appended to `formatted`)
  items: SynthesisItem[]      // Machine-readable derivation trace with citations
  evidenceCount: number
  llmSelectionUsed: boolean
}
```

#### `expand(memoryId): Promise<{ episodes: Episode[] }>`

Drill into a digest to see original episodes. Useful for understanding summarized memories.

```javascript
const result = await memory.recall('deployment')
const digest = result.memories.find(m => m.type === 'digest')

if (digest) {
  const { episodes } = await memory.expand(digest.id)
  console.log(`This summary was created from ${episodes.length} original messages`)
}
```

#### `consolidate(cycle?): Promise<ConsolidateResult>`

Run consolidation cycles. Usually automatic, but can be called manually.

Cycles:
- `'light'` — Episodes → Digests (summaries)
- `'deep'` — Digests → Semantic & Procedural memories
- `'dream'` — Extract new associations between memories
- `'decay'` — Prune low-confidence items and stale edges
- `'all'` (default) — Run all cycles in sequence

```javascript
// Run light sleep consolidation
const result = await memory.consolidate('light')
console.log(`Created ${result.digestsCreated} digests`)

// Run all cycles
const fullResult = await memory.consolidate('all')
console.log(`Promoted ${fullResult.promoted} semantic memories`)
console.log(`Created ${fullResult.procedural} procedural memories`)
```

##### Fact extraction in deep sleep

Deep sleep extracts each digest's facts once. A run takes up to `maxDigests` (default 50) due digests (see the backoff queue below), oldest first, and does nothing while fewer than `minDigests` (default 3) are due. For each digest it reads the digest's live source episodes (forgotten ones are skipped) and passes them, whole and in statement-time order, to the intelligence adapter's `extractFacts` with the digest's project; each returned fact is stored with its statement as content, the episodes it cites as `sourceEpisodeIds` and the digest as its source digest, through the dedup and supersession path below. Then the digest is stamped. Without `extractFacts`, the first-person patterns ("I prefer …", "we decided …") run on the user turns instead. Procedures are read from the digest summary either way.

The pending set is a backoff queue. A run takes the digests that are due now: `factsExtractedAt` unset, fewer than `maxExtractionAttempts` (default 3) counted failures, and `factsNextAttemptAt` unset or past. The auto-consolidation gate counts the same due digests. Each digest is one unit: extract its facts, store them, stamp it. The digest stays pending until the stamp succeeds. Every failed unit, wherever it failed (the extractor call, a promote write, the stamp), backs its digest off: it gains one failure (`factExtractionFailures`) and is not due again for 60 s × 2^(failures − 1), at most 6 h (`factExtractionBackoffMs`). A digest that keeps failing therefore yields the head of the oldest-first queue to the digests behind it (`ConsolidateResult.extractionBackedOff` counts the digests backed off in a run).

One function, `classifyExtractionError`, decides what else a failure does. It reads an HTTP status only from a numeric `err.status` (the openai SDK's `APIError` carries one), never from message text, and matches named errors by name as well as by class:

- `transient`, a later call can succeed with the same digest and the failure says nothing about it: status 408, 429 or 5xx; 404 (a missing or retired model, a wrong endpoint) and 409 (which the SDK retries itself); 401, 402 or 403 (a key, billing or permission problem, logged at error level); `CircuitOpenError`; network failures (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND` and other socket codes, `fetch failed`, abort, timeout, the SDK's connection errors); and `EmptyFactReplyError`, a 200 with no choice or no content, cut off at `max_tokens` or not. The digest is backed off uncounted and the run's extraction loop ends; the digests after it stay due (`extractionDeferred` counts the digest that hit the failure and every later one), so an outage or a model typo cannot exhaust any digest.
- `held`, anything else: status 400, 413 or 422 (an episode over the context window and a content filter, but also a parameter the model always rejects), a `FactExtractionError` (a reply with text that was cut off at `max_tokens` or does not parse), and anything unclassified (promote and stamp storage errors among them). The digest is backed off and the run goes on; whether the failure counts is decided when the run ends. It counts against the digest (`extractionFailed`) only when another unit in the same run got through the same step: an extract over live episodes, a promote that inserted or updated at least one row, a stamp. Then the step works and this digest is what fails it. Otherwise the failure may be systemic and nothing is counted. A digest with no live episode makes no extractor call, so it proves nothing about extraction. At the cap a digest leaves the pending set unstamped (`extractionExhausted` counts the digests that reach it in a run); a rederive resets the count to 0.

A retried digest changes nothing for what an earlier partial run of it stored: a semantic duplicate whose source digests include it is neither inserted nor boosted, and a matching procedure whose recorded source digests (procedure `metadata.sourceDigestIds`) include it does not gain another observation.

Each failure writes one warning line naming the digest, the step, the class, whether it counted, the next attempt time and the error name.

A digest with no live episode is stamped with nothing extracted (`noEpisodes`). `extractDigestFacts` (one digest to candidates, no writes) and `promoteFactCandidates` (candidates through dedup, supersession and graph writes) are exported, so a rederive pass runs the same code.

##### Fact supersession in deep sleep

When deep sleep promotes a semantic fact, it compares it with the fact's neighbours: the 10 nearest stored facts by cosine (`semantic.findNearest`), keeping only live facts in the new fact's project (a shared, NULL-project fact pairs only with shared facts) at cosine ≥ `ENGRAM_SUPERSESSION_MIN_COSINE` (default `0.6`, a number in [-1, 1]), at most 5, nearest first. A neighbour above cosine 0.88, or (without an embedding) one with the same normalised text in the same project, is a duplicate: it is boosted and the new fact is not stored.

`ENGRAM_SUPERSESSION` decides when a newer fact retires a stored one. Deep sleep reads no environment variable itself: pass `supersession: { mode, minCosine }` to `createMemory` (used by `consolidate()` and auto-consolidation), to `startConsolidationWorker`, or to `deepSleep(storage, intelligence, { supersession })`. `supersessionSettingsFromEnv()` parses `ENGRAM_SUPERSESSION` and `ENGRAM_SUPERSESSION_MIN_COSINE` (unset or empty means the default; any other value throws, naming the variable); call it once at startup, as the MCP server does. With no settings, deep sleep uses `regex` at cosine 0.6.

- `regex` (default) — the duplicate check above, then a fixed list of English contradiction pairs ("I prefer X" vs "I don't like X", "I always" vs "I never", …) against the fact's search hits.
- `llm` — the intelligence adapter's `judgeSupersession` runs first, over the neighbours, each read again by id first so the judge sees its topic and source digests (vector-recall rows carry neither), and a neighbour retired since the nearest-neighbour read is dropped. The judge names the relation of each neighbour to the new fact, `same` or `conflicts` (both assert the current value of the same attribute of the same subject and cannot both be true now; a different review, run, release, PR aspect, workload or component is a different subject), and labels every fact `state` (what is currently true, including a decision or choice in force: what was chosen, what is used, what the plan is now), `event` (a one-off happening: released, shipped, completed, found, merged, migrated) or `plan` (an intention or a future step). The statement times decide the direction, and a fixed rule in code (`supersessionRuleOutcome`) decides whether a conflict may retire anything: the earlier fact must be a `state` and the later one a `state` or an `event`. An event stays true of its time and a plan ends nothing. A conflict the rule rejects changes nothing and is counted in `keptNotState`; a conflict where either fact's kind is missing or invalid also changes nothing and is counted in `kindMissing`, and the run logs one warning line when that count is above zero. A neighbour whose text equals the new fact's is never taken as a conflict: identical text cannot conflict. For the conflicts the rule allows:
  - new fact stated later → every such neighbour is retired (`markSuperseded`, which bumps `updated_at`, plus a `CONTRADICTS` graph edge), and the new fact's `supersedes` holds the first;
  - neighbour stated later → the new fact is stale and not stored (`stale`);
  - stated at the same (or an unknown) time, both facts `state` → nothing is stored or retired (`tie`).
  - Otherwise a neighbour the judge calls the same claim, or the duplicate check above, makes the fact a duplicate; else it is stored as new. Neighbours the judge called conflicting are left out of the cosine part of that check only; the exact-text part still applies.

  So an update that differs from the old fact by one word replaces it instead of being dropped as its duplicate, and a fact extracted late from an older conversation (a retried or rederived digest) never retires the fact that replaced it. No call is made when there are no neighbours. If the judge throws, that fact takes the `regex` path and one warning line with the neighbour ids is logged. With no `judgeSupersession` on the adapter, or no embedding for the fact, `llm` behaves as `regex`.
- `off` — the duplicate check only; no stored fact is retired.

A fact's statement time is the latest `createdAt` of the episodes it cites (`factStatementClock`). A fact that cites none falls back to the latest `createdAt` among the source episodes of its source digests, or a digest's own `createdAt` when none of its episodes can be read (`statementClock`). A stored fact whose sources cannot be read falls back to its own `createdAt`. Insert time cannot order facts: a digest whose extraction failed is retried on a later run, so a fact inserted later can come from an older conversation. Digests are processed oldest first.

`ConsolidateResult.supersessionJudged` counts the judge calls of the run; `stale` and `tie` count the new facts not stored for the two reasons above; `keptNotState` counts the judged conflicts the kind rule left alone, and `kindMissing` the judged conflicts left alone because a kind was missing or invalid.

#### `stats(): Promise<MemoryStats>`

Get memory statistics across all systems.

```typescript
interface MemoryStats {
  episodes: number        // Raw conversation turns
  digests: number         // Session summaries
  semantic: number        // Extracted facts
  procedural: number      // Learned workflows
  associations: number    // Graph edges
}

const stats = await memory.stats()
console.log(`Memory contains ${stats.semantic} semantic facts`)
```

#### `forget(query, opts?)` and `forgetByIds(ids)`

Forgetting takes two steps. `forget(query)` only previews: it lists what the query matches and never writes. `forgetByIds(ids)` tombstones exactly the ids the caller approved. No relevance score decides a deletion. A tombstone hides a memory from every recall path; the row stays in storage, so it is reversible there.

```typescript
interface ForgetPreview {
  count: number
  candidates: Array<{
    id: string
    type: 'episode' | 'semantic' | 'procedural'
    content: string
    relevance: number
    projectId: string | null
    date: string | null            // YYYY-MM-DD
  }>
}

interface ForgetByIdsResult {
  forgotten: Array<{ id: string; type: 'episode' | 'digest' | 'semantic' | 'procedural' }>
  notFound: string[]
  outOfScope: string[]      // tagged with another project than a scoped instance's
}

// 1. Preview (optional tier filter)
const preview = await memory.forget('legacy API endpoint', { tier: 'semantic' })

// 2. Tombstone the ones you approved (1–50 ids per call)
const approved = preview.candidates.filter(c => c.content.includes('/v1/export')).map(c => c.id)
const result = await memory.forgetByIds(approved)
console.log(`Forgot ${result.forgotten.length} memories`)
```

#### `session(sessionId?): SessionHandle`

Get or create a session-scoped handle. Sessions partition memories by conversation.

```typescript
interface SessionHandle {
  readonly sessionId: string
  ingest(message: Omit<Message, 'sessionId'>): Promise<void>
  recall(query: string, opts?: RecallOptions): Promise<RecallResult>
}

// Auto-generate sessionId
const sess = memory.session()
console.log(`Created session: ${sess.sessionId}`)

// Or provide your own
const sess2 = memory.session('user-123-conversation-abc')

// All ingests automatically tagged with sessionId
await sess.ingest({ role: 'user', content: 'Hello' })

// Recalls search every session; priming carries over only between this session's recalls
const result = await sess.recall('previous context?')
```

#### `dispose(): Promise<void>`

Release resources. Conversation priming state is in-process only and is discarded.

```javascript
await memory.dispose()
```

## Recall core

`runRecall(deps, request, { signal }?)` answers one recall over the typed item store and returns `{ response, trace }` (the optional signal is below, under the rerank queue). It is a separate path from `Memory.recall`, which keeps the old engine.

**Request.** `{ query, channel, scope, classes?, kinds?, excludeSessionId?, asOf?, limit?, maxChars?, budgetChars?, includeHistory? }`. `channel` is one of `prompt`, `agent_dispatch`, `executor_start`, `hand_recall`, `session_start`, `mcp`, `replay`, `calibration`; `scope` holds `projectId`, `workspaceId`, `planSlugs` or `atRoot` and orders results without removing any.

**Channel defaults** (`effectiveFilters`). Without `classes`: utterances, MK statements, observations, artifacts and document sections. The history kinds (`assistant_turn`, `relayed_prompt`, `relayed_answer`, `commit`, `pr`, `plan_ledger_log`, `session`) and the `session_index` class come only with `includeHistory`, and naming one without it is an error; `legacy` comes only when named. A kind filter is one flat list across the classes searched; a kind no searched class has is an error. The `prompt` channel shows observations only up to `PROMPT_OBSERVATION_MAX_TRUST`: `2`, so verified observations (every evidence pointer checked) appear and unverified ones never do. Every other channel takes observations of any trust.

**Pipeline.**
1. Refuse with `RecallNotCalibratedError`, before any store call, when no floor is recorded for the reranker in use.
2. In parallel, through `ModelSteps`: the query embedding; expansion for a temporal, multi-hop or lookup question; HyDE for a temporal or multi-hop one. Each runs at temperature 0 behind a persistent cache (`RecallStore.cacheGet` and `cachePut`), keyed by the step version, the expansion's reference date and the normalised input; vectors are rounded to single precision on both the fresh and the cached path, so every call searches with the same numbers.
3. One candidate call with the effective filters, every input that is set, the lexical terms of the query and expansion (identifiers such as `index.ts` stay whole) and the entities the extraction rules find in the query.
4. Reciprocal rank fusion (k = 60) with a full tie-break; the slate is the first 50.
5. The reranker scores subject plus search text against the query; items below the floor are dropped; band A is at or above the strong score.
6. If nothing passed and HyDE did not run: HyDE's vector alone gets one more candidate call and the next 50 unscored items are reranked.
7. Supersession as of `asOf`: a replaced item gives its place to its current successor, which names what it replaced. Superseded, retired and legacy-superseded items appear only with `includeHistory`. A chain end is checked against the same filters, and one from the excluded session hides its predecessors.

Order: band, scope tier (project or plan, workspace, the rest), trust ascending, score, newest, id. A failed embedding, expansion, HyDE or reranker degrades the recall and names it in `degraded`; a failed store read fails it. A recall writes no item state.

**Rerank queue and stopping.** `runRecall(deps, request, { signal })` takes an optional `AbortSignal` for the caller's lifetime. A run reads `performance.now()` once when it starts, and every rerank call it makes (the slate, the HyDE rescue, the associations) passes that reading as its `priority`, with the signal and an `onSettled` that adds the call's queue wait to `timings.queue`. A queueing reranker (`@engram-mem/rerank-onnx`) therefore runs an older recall's queued passes before a newer one's. `timings.queue` is the time the run's rerank calls waited behind other calls, in ms; it is part of `timings.rerank` and `timings.associations`, so the timings do not add up.

When the signal aborts, the run rejects with `RecallAbortedError` (`stage`, and `queueMs` so far) at the next point it checks:

| `stage` | Where |
|---|---|
| `entry` | before the first store read |
| `inputs` | after the model steps and registry reads |
| `slate-rerank`, `rescue-rerank`, `association-rerank` | a rerank call failed and the signal had aborted |
| `slate` | after the first slate is scored |
| `rescue` | after the HyDE rescue |
| `resolved` | after the query items are resolved, before associations |
| `packed` | after associations, before the closing store version |

A rerank failure while the signal aborted is a stop, never a degraded recall. Model and store calls already in flight finish first. `scoreSlate` passes a priority and no signal.

**Flags** (sorted): `as_of:<date>` and, at trust 3, `verify_live` on observations and legacy rows; `contradicted_by:<register id>` on a document section naming an active register entry's token; `restated:<n>`; `source_truncated`; `supersedes:<id>`; `successor_retired`; `legacy_superseded`.

**Floor.** `FLOOR_CALIBRATIONS` holds one measured `{ reranker, floor, strong, calibratedAt, dataset, neededInSlate, neededBelowFloor }` per reranker id; a rerank score means something only for the model and dtype that produced it. The table is empty until a floor is measured on real memory, and until then every recall refuses; so does a recall whose floor was recorded for another reranker than the one serving it.

## Memory Systems Explained

### Sensory Buffer (Working Memory)

In-memory recall context, one per conversation (`conversationKey`), volatile.

- **Primed Topics** — Boosted for that conversation's next recalls, expire after 5 of them
- **Active Intent** — The last recall's intent, passed to the next analysis

Bounded by an LRU over conversations and never persisted. See Priming under `recall`.

### Episodic System

Lossless store of every conversation turn. Ground truth. Never deleted.

- Includes role (user/assistant/system), content, timestamp
- Auto-scored for salience (importance)
- Can be marked "consolidated" but stays retrievable
- Linked temporally to nearby episodes

### Semantic System

Extracted facts and concepts. The agent's knowledge.

- Decays by confidence score (0-1)
- Confidence floor at 0.05 (below retrieval threshold)
- Supersession tracking (newer facts replace older ones; see "Fact supersession in deep sleep")
- Reconstructed from digests during deep sleep

### Procedural System

Learned workflows, preferences, habits. The agent's expertise.

- Category: workflow, preference, habit, pattern, convention
- Trigger: conditions that activate this procedure
- Procedure: what to do when triggered
- Confidence + observation count drive retrieval weight

### Associative Network

Graph edges between all memories. 8 edge types:

- **temporal** — Episodes that happened near in time
- **causal** — One event caused another
- **topical** — Share a topic/entity
- **supports** — One fact supports another
- **contradicts** — One fact contradicts another
- **elaborates** — One fact elaborates on another
- **derives_from** — Fact derives from procedure
- **co_recalled** — Often retrieved together

Followed during association walk phase of recall.

## Intent Types

Engram auto-detects query intent and chooses retrieval strategy:

- `TASK_START` — Beginning new task (procedure-heavy)
- `TASK_CONTINUE` — Continuing task (recent episodic)
- `QUESTION` — Information request (semantic + associations)
- `RECALL_EXPLICIT` — "Remember when..." (episodic)
- `DEBUGGING` — Problem-solving (procedural + semantic)
- `PREFERENCE` — User preferences (procedural)
- `REVIEW` — Reviewing past work (episodic + digests)
- `CONTEXT_SWITCH` — Switching topics (reset priming)
- `EMOTIONAL` — Emotional expression (limited recall)
- `SOCIAL` — Social interaction (limited recall)
- `INFORMATIONAL` — General information (semantic)

No manual tuning needed — intent is inferred from query text.

## Types Reference

See `src/types.ts` for full type definitions:

```typescript
// Core types
export type MemoryType = 'episode' | 'digest' | 'semantic' | 'procedural'
export type EdgeType = 'temporal' | 'causal' | 'topical' | 'supports' | 'contradicts' | 'elaborates' | 'derives_from' | 'co_recalled'
export type IntentType = /* 11 types listed above */

// Memory records
export interface Episode { /* ... */ }
export interface Digest { /* ... */ }
export interface SemanticMemory { /* ... */ }
export interface ProceduralMemory { /* ... */ }
export interface Association { /* ... */ }

// Results
export interface RecallResult { /* ... */ }
export interface ConsolidateResult { /* ... */ }

// Adapters
export interface StorageAdapter { /* ... */ }
export interface IntelligenceAdapter { /* ... */ }
```

## Performance Notes

- **SQLite backend** — Single-file, no server. Great for local agents. Can handle millions of memories.
- **BM25 search** — Keyword-based, instant. Embed into vectors for semantic search.
- **Intent analysis** — Heuristic (fast, local). Future LLM-powered version available at Level 3.
- **Consolidation** — CPU-bound. Light sleep: ~100ms per batch. Deep sleep: ~1-2s. Dream cycle: ~2-5s depending on graph size.

## Troubleshooting

**Q: Memory not initialized error**

A: Call `await memory.initialize()` before any operations.

**Q: No memories found on recall**

A: Check that messages were ingested with matching sessionId (or default). Wait for consolidation to run to create semantic/procedural memories from episodes.

**Q: High token estimate**

A: Pass `tokenBudget` (or set `ENGRAM_RECALL_TOKEN_BUDGET` / `ENGRAM_RECALL_EMIT_K`) to bound `formatted`. Memories are ranked by relevance and the text keeps a prefix of that ranking, so the top results always survive.

**Q: Priming does not carry over between recalls**

A: Priming is per conversation. Pass the same `conversationKey` on each recall of a conversation (or recall through a `session()` handle), and check that `ENGRAM_RECALL_PRIMING` is not `off`. The state is in process memory only, so a restart starts every conversation fresh.

## Contributing

Contributions welcome! See [CONTRIBUTING.md](../../CONTRIBUTING.md) at repo root.

## License

MIT
