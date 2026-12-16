/**
 * Request routing for the Streamable HTTP server, kept apart from the
 * process entry point so the routes, auth and body limits are testable
 * without binding a port or building the memory stack.
 *
 * Routes:
 *   GET  /health, /healthz — liveness, no auth
 *   POST /mcp              — MCP Streamable HTTP, BEARER_TOKEN or
 *                            ENGRAM_CONNECTOR_TOKEN auth; any other method 405
 *   POST /capture          — the capture pipeline (hooks and CLIs), BEARER_TOKEN auth
 *   POST /recall           — recall over the typed item store, BEARER_TOKEN auth
 *   POST /candidates       — what waits for MK's review, BEARER_TOKEN auth
 *   POST /capture/events   — raw capture events, ENGRAM_CAPTURE_TOKEN auth; 503
 *                            while that token is unset
 *   POST /documents/sync   — vault notes, ENGRAM_DOCUMENTS_TOKEN auth; 503 while
 *                            that token is unset
 *
 * Tokens are per route: each route accepts its own token and refuses the
 * others, so a leaked capture or documents client token cannot read memory,
 * and no client token writes through another client's route. The connector
 * token is for a client outside the tailnet (a Claude connector reaching
 * /mcp through the public proxy). It opens the /mcp route only, so it is
 * revoked without touching the laptop's BEARER_TOKEN and never reaches the
 * capture pipeline or /candidates. It is not a narrower credential inside
 * /mcp: every MCP tool, the write, retire and forget tools included, answers
 * it as it answers BEARER_TOKEN, and the connector's own tool permissions are
 * what limit a cloud session.
 */

import type http from 'node:http'
import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import {
  failedCaptureResponse,
  invalidCaptureResponse,
  runCaptureRequest,
  type CaptureResponse,
  type CaptureRouteDeps,
} from './capture-route.js'
import { CAPTURE_EVENTS_BODY_MAX_BYTES } from './capture-events/contract.js'
import {
  CAPTURE_EVENTS_DISABLED_MESSAGE,
  failedCaptureEventsResponse,
  runCaptureEventsRequest,
  unavailableCaptureEventsResponse,
  type CaptureEventsResponse,
  type CaptureEventsRouteDeps,
} from './capture-events/route.js'
import {
  DOCUMENTS_BODY_MAX_BYTES,
  DOCUMENTS_DISABLED_MESSAGE,
  failedDocumentsResponse,
  invalidDocumentsResponse,
  runDocumentsRequest,
  unavailableDocumentsResponse,
  type DocumentsResponse,
  type DocumentsRouteDeps,
} from './documents-route.js'
import { RECALL_BODY_MAX_BYTES, RECALL_FAILED_MESSAGE, runRecallRequest, type RecallRouteDeps } from './recall-route.js'
import { CANDIDATES_BODY_MAX_BYTES, CANDIDATES_FAILED_MESSAGE, runCandidatesRequest, type CandidatesRouteDeps } from './candidates-route.js'

/**
 * A capture carries at most 100,000 content chars plus small metadata. JSON
 * escaping can take a char to six bytes, so 1 MiB holds any valid capture
 * while bounding what an authenticated client can make the server buffer.
 */
export const CAPTURE_BODY_MAX_BYTES = 1024 * 1024

/** The shortest ENGRAM_CAPTURE_TOKEN accepted. */
export const CAPTURE_TOKEN_MIN_CHARS = 32

/** The shortest ENGRAM_DOCUMENTS_TOKEN accepted. */
export const DOCUMENTS_TOKEN_MIN_CHARS = 32

/** The shortest ENGRAM_CONNECTOR_TOKEN accepted. */
export const CONNECTOR_TOKEN_MIN_CHARS = 32

export interface HttpConfig {
  port: number
  host: string
  bearerToken: string
  /** ENGRAM_CAPTURE_TOKEN; null leaves /capture/events answering 503. */
  captureToken: string | null
  /** ENGRAM_DOCUMENTS_TOKEN; null leaves /documents/sync answering 503. */
  documentsToken: string | null
  /** ENGRAM_CONNECTOR_TOKEN; a second token for /mcp alone. Null: /mcp takes BEARER_TOKEN only. */
  connectorToken: string | null
  allowedHosts: ReadonlySet<string> | null
}

export interface HttpHandlers {
  mcp: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>
  capture: CaptureRouteDeps
  captureBodyMaxBytes?: number
  /** Wired when the capture token is set; absent, /capture/events answers 503. */
  captureEvents?: CaptureEventsRouteDeps
  captureEventsBodyMaxBytes?: number
  /** Wired when the documents token is set; absent, /documents/sync answers 503. */
  documents?: DocumentsRouteDeps
  documentsBodyMaxBytes?: number
  recall: RecallRouteDeps
  recallBodyMaxBytes?: number
  candidates: CandidatesRouteDeps
  candidatesBodyMaxBytes?: number
  logError?: (line: string) => void
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const bearerToken = env['BEARER_TOKEN']
  if (!bearerToken) {
    throw new Error('Missing required environment variable: BEARER_TOKEN')
  }
  const port = Number(env['PORT'] ?? '3849')
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env['PORT']}`)
  }
  const host = env['HOST'] ?? '0.0.0.0'
  const allowedHostsEnv = env['ALLOWED_HOSTS']
  const allowedHosts = allowedHostsEnv
    ? new Set(allowedHostsEnv.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean))
    : null
  const captureToken = env['ENGRAM_CAPTURE_TOKEN'] || null
  if (captureToken !== null && captureToken.length < CAPTURE_TOKEN_MIN_CHARS) {
    throw new Error(`ENGRAM_CAPTURE_TOKEN must be at least ${CAPTURE_TOKEN_MIN_CHARS} characters`)
  }
  if (captureToken !== null && captureToken === bearerToken) {
    throw new Error('ENGRAM_CAPTURE_TOKEN must differ from BEARER_TOKEN')
  }
  const documentsToken = env['ENGRAM_DOCUMENTS_TOKEN'] || null
  if (documentsToken !== null && documentsToken.length < DOCUMENTS_TOKEN_MIN_CHARS) {
    throw new Error(`ENGRAM_DOCUMENTS_TOKEN must be at least ${DOCUMENTS_TOKEN_MIN_CHARS} characters`)
  }
  if (documentsToken !== null && (documentsToken === bearerToken || documentsToken === captureToken)) {
    throw new Error('ENGRAM_DOCUMENTS_TOKEN must differ from BEARER_TOKEN and ENGRAM_CAPTURE_TOKEN')
  }
  const connectorToken = env['ENGRAM_CONNECTOR_TOKEN'] || null
  // checkAuth trims the header's token, so a padded value could never match.
  if (connectorToken !== null && connectorToken !== connectorToken.trim()) {
    throw new Error('ENGRAM_CONNECTOR_TOKEN must not start or end with whitespace')
  }
  if (connectorToken !== null && connectorToken.length < CONNECTOR_TOKEN_MIN_CHARS) {
    throw new Error(`ENGRAM_CONNECTOR_TOKEN must be at least ${CONNECTOR_TOKEN_MIN_CHARS} characters`)
  }
  if (connectorToken !== null && [bearerToken, captureToken, documentsToken].includes(connectorToken)) {
    throw new Error('ENGRAM_CONNECTOR_TOKEN must differ from BEARER_TOKEN, ENGRAM_CAPTURE_TOKEN and ENGRAM_DOCUMENTS_TOKEN')
  }
  return { port, host, bearerToken, captureToken, documentsToken, connectorToken, allowedHosts }
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a)
  const bBuf = Buffer.from(b)
  if (aBuf.length !== bBuf.length) {
    // Still compare against same-length buffer to avoid trivial timing leak,
    // but the result is always false.
    const filler = Buffer.alloc(aBuf.length)
    timingSafeEqual(aBuf, filler)
    return false
  }
  return timingSafeEqual(aBuf, bBuf)
}

export function checkAuth(req: http.IncomingMessage, expected: string): boolean {
  const header = req.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const token = header.slice('Bearer '.length).trim()
  return constantTimeEqual(token, expected)
}

function checkHost(req: http.IncomingMessage, allowed: ReadonlySet<string> | null): boolean {
  if (!allowed) return true
  const host = (req.headers['host'] ?? '').toLowerCase()
  // Strip port for comparison
  const bareHost = host.includes(':') ? host.split(':')[0]! : host
  return allowed.has(host) || allowed.has(bareHost)
}

function logRequest(req: http.IncomingMessage): void {
  if (process.env.ENGRAM_HTTP_DEBUG === '1') {
    process.stdout.write(`[engram-mcp-http] ${req.method} ${req.url} accept="${req.headers['accept'] ?? ''}" ua="${req.headers['user-agent'] ?? ''}"\n`)
  }
}

type BodyRead = { body: Buffer } | { tooLarge: true }

/**
 * Reads the request body up to maxBytes. An oversized body is drained rather
 * than cut off, so the client reads the 413 instead of a reset connection.
 */
function readBody(req: http.IncomingMessage, maxBytes: number): Promise<BodyRead> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    let tooLarge = Number.isFinite(declared) && declared > maxBytes
    const chunks: Buffer[] = []
    let received = 0
    req.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (received > maxBytes) tooLarge = true
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? { tooLarge: true } : { body: Buffer.concat(chunks) }))
    req.on('error', reject)
  })
}

function sendCapture(res: http.ServerResponse, response: CaptureResponse): void {
  res.writeHead(response.status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response.body))
}

async function handleCapture(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handlers: HttpHandlers,
  logError: (line: string) => void,
): Promise<void> {
  const model = handlers.capture.captureModel
  if (req.method !== 'POST') {
    req.resume()
    res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' })
    res.end('Method not allowed\n')
    return
  }
  const maxBytes = handlers.captureBodyMaxBytes ?? CAPTURE_BODY_MAX_BYTES
  let read: BodyRead
  try {
    read = await readBody(req, maxBytes)
  } catch (err) {
    // A capture client reads every answer as a capture outcome, so a broken
    // upload is a retryable outcome too, not the MCP route's JSON-RPC error.
    logError(`[engram-mcp-http] capture body read failed: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent && !res.destroyed) sendCapture(res, failedCaptureResponse(model))
    return
  }
  if ('tooLarge' in read) {
    sendCapture(res, invalidCaptureResponse(model, `body exceeds ${maxBytes} bytes`, 413))
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(read.body.toString('utf8'))
  } catch {
    sendCapture(res, invalidCaptureResponse(model, 'the body is not valid JSON'))
    return
  }
  sendCapture(res, await runCaptureRequest(handlers.capture, parsed))
}

function sendCaptureEvents(res: http.ServerResponse, response: CaptureEventsResponse): void {
  res.writeHead(response.status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response.body))
}

async function handleCaptureEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: HttpConfig,
  handlers: HttpHandlers,
  logError: (line: string) => void,
): Promise<void> {
  if (config.captureToken === null) {
    req.resume()
    sendCaptureEvents(res, unavailableCaptureEventsResponse(CAPTURE_EVENTS_DISABLED_MESSAGE))
    return
  }
  if (!checkAuth(req, config.captureToken)) {
    req.resume()
    res.writeHead(401, {
      'content-type': 'application/json',
      'www-authenticate': 'Bearer realm="engram-capture"',
    })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }
  if (req.method !== 'POST') {
    req.resume()
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
    res.end(JSON.stringify({ error: 'method not allowed' }))
    return
  }
  const maxBytes = handlers.captureEventsBodyMaxBytes ?? CAPTURE_EVENTS_BODY_MAX_BYTES
  let read: BodyRead
  try {
    read = await readBody(req, maxBytes)
  } catch (err) {
    logError(`[engram-mcp-http] capture events body read failed: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent && !res.destroyed) sendCaptureEvents(res, failedCaptureEventsResponse())
    return
  }
  if ('tooLarge' in read) {
    sendCaptureEvents(res, { status: 413, body: { error: `body exceeds ${maxBytes} bytes` } })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(read.body.toString('utf8'))
  } catch {
    sendCaptureEvents(res, { status: 400, body: { error: 'the body is not valid JSON' } })
    return
  }
  if (!handlers.captureEvents) {
    sendCaptureEvents(res, unavailableCaptureEventsResponse())
    return
  }
  sendCaptureEvents(res, await runCaptureEventsRequest(handlers.captureEvents, parsed))
}

function sendDocuments(res: http.ServerResponse, response: DocumentsResponse): void {
  res.writeHead(response.status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response.body))
}

async function handleDocuments(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: HttpConfig,
  handlers: HttpHandlers,
  logError: (line: string) => void,
): Promise<void> {
  if (config.documentsToken === null) {
    req.resume()
    sendDocuments(res, unavailableDocumentsResponse(DOCUMENTS_DISABLED_MESSAGE))
    return
  }
  if (!checkAuth(req, config.documentsToken)) {
    req.resume()
    res.writeHead(401, {
      'content-type': 'application/json',
      'www-authenticate': 'Bearer realm="engram-documents"',
    })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }
  if (req.method !== 'POST') {
    req.resume()
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
    res.end(JSON.stringify({ error: 'method not allowed' }))
    return
  }
  const maxBytes = handlers.documentsBodyMaxBytes ?? DOCUMENTS_BODY_MAX_BYTES
  let read: BodyRead
  try {
    read = await readBody(req, maxBytes)
  } catch (err) {
    logError(`[engram-mcp-http] documents body read failed: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent && !res.destroyed) sendDocuments(res, failedDocumentsResponse())
    return
  }
  if ('tooLarge' in read) {
    sendDocuments(res, invalidDocumentsResponse(`body exceeds ${maxBytes} bytes`, 413))
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(read.body.toString('utf8'))
  } catch {
    sendDocuments(res, invalidDocumentsResponse('the body is not valid JSON'))
    return
  }
  if (!handlers.documents) {
    sendDocuments(res, unavailableDocumentsResponse())
    return
  }
  sendDocuments(res, await runDocumentsRequest(handlers.documents, parsed))
}

interface JsonRouteResponse {
  status: number
  body: unknown
}

function sendJson(res: http.ServerResponse, response: JsonRouteResponse): void {
  res.writeHead(response.status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response.body))
}

interface JsonRoute {
  /** Names the route in stderr lines. */
  name: string
  maxBytes: number
  failedMessage: string
  /** `signal` aborts when the client goes away before the response is written. */
  run(body: unknown, signal: AbortSignal): Promise<JsonRouteResponse>
}

/**
 * A JSON POST route that reads memory, on the MCP bearer, which the capture
 * and documents tokens never may: 401 before anything is read, 405 for any
 * other method, 413 past the body cap, 400 for a body that is not JSON.
 */
async function handleJsonRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: HttpConfig,
  route: JsonRoute,
  logError: (line: string) => void,
): Promise<void> {
  if (!checkAuth(req, config.bearerToken)) {
    req.resume()
    res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="engram-mcp"' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }
  if (req.method !== 'POST') {
    req.resume()
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
    res.end(JSON.stringify({ error: 'method not allowed' }))
    return
  }
  let read: BodyRead
  try {
    read = await readBody(req, route.maxBytes)
  } catch (err) {
    logError(`[engram-mcp-http] ${route.name} body read failed: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent && !res.destroyed) sendJson(res, { status: 500, body: { error: route.failedMessage } })
    return
  }
  if ('tooLarge' in read) {
    sendJson(res, { status: 413, body: { error: `body exceeds ${route.maxBytes} bytes` } })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(read.body.toString('utf8'))
  } catch {
    sendJson(res, { status: 400, body: { error: 'the body is not valid JSON' } })
    return
  }
  // 'close' also fires after a response is written, so only a close before the
  // response finished means the client left. (A client that leaves mid-body
  // fails readBody above and never gets here.) The destroyed check covers a
  // close that landed between the body read and this listener; Node does not
  // normally open that window, so it is a guard, not a path a test reaches.
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  if (res.destroyed) controller.abort()
  sendJson(res, await route.run(parsed, controller.signal))
}

async function route(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: HttpConfig,
  handlers: HttpHandlers,
  logError: (line: string) => void,
): Promise<void> {
  logRequest(req)
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok\n')
    return
  }

  if (!checkHost(req, config.allowedHosts)) {
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('Forbidden host\n')
    return
  }

  const url = req.url ?? ''
  const path = url.split('?')[0]
  if (path === '/capture/events') {
    await handleCaptureEvents(req, res, config, handlers, logError)
    return
  }
  if (path === '/documents/sync') {
    await handleDocuments(req, res, config, handlers, logError)
    return
  }

  if (path === '/recall') {
    const route: JsonRoute = {
      name: 'recall',
      maxBytes: handlers.recallBodyMaxBytes ?? RECALL_BODY_MAX_BYTES,
      failedMessage: RECALL_FAILED_MESSAGE,
      run: (body, signal) => runRecallRequest(handlers.recall, body, signal),
    }
    await handleJsonRoute(req, res, config, route, logError)
    return
  }

  if (path === '/candidates') {
    const route: JsonRoute = {
      name: 'candidates',
      maxBytes: handlers.candidatesBodyMaxBytes ?? CANDIDATES_BODY_MAX_BYTES,
      failedMessage: CANDIDATES_FAILED_MESSAGE,
      run: (body) => runCandidatesRequest(handlers.candidates, body),
    }
    await handleJsonRoute(req, res, config, route, logError)
    return
  }

  if (path !== '/mcp' && path !== '/capture') {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('Not found\n')
    return
  }

  const isConnectorOnMcp = path === '/mcp' && config.connectorToken !== null && checkAuth(req, config.connectorToken)
  if (!isConnectorOnMcp && !checkAuth(req, config.bearerToken)) {
    req.resume()
    res.writeHead(401, {
      'content-type': 'text/plain',
      'www-authenticate': 'Bearer realm="engram-mcp"',
    })
    res.end('Unauthorized\n')
    return
  }

  if (path === '/capture') {
    await handleCapture(req, res, handlers, logError)
    return
  }

  // Engram is a stateless Streamable HTTP server with no server-initiated
  // messages, so it offers no standalone SSE stream. Handing a GET to the SDK's
  // stateless transport opens a text/event-stream that never carries a byte;
  // Claude Code's MCP logs show it aborting such a stream after ~360 s and
  // reconnecting the whole transport after three aborts. The spec's answer for
  // a server without that stream is 405, which clients read as "POST only".
  // DELETE (session end) has nothing to end either. Health probes use /health.
  if (req.method !== 'POST') {
    req.resume()
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    }))
    return
  }

  await handlers.mcp(req, res)
}

export function createRequestListener(
  config: HttpConfig,
  handlers: HttpHandlers,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const logError = handlers.logError ?? ((line: string) => process.stderr.write(`${line}\n`))
  return (req, res) => {
    void (async () => {
      try {
        await route(req, res, config, handlers, logError)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        logError(`[engram-mcp-http] Request error: ${msg}`)
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          }))
        } else {
          res.end()
        }
      }
    })()
  }
}
