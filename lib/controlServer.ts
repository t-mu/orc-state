import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { atomicWriteJson } from './atomicWrite.ts';
import { CommandDispatcher, type CommandAuthenticator } from './commandDelivery.ts';
import {
  CONTROL_ENDPOINT_FILE, CONTROL_PROTOCOL_VERSION, CONTROL_PROTOCOL_VERSIONS, CONTROL_TOKEN_FILE, ControlError, OPERATOR_TOKEN_FILE,
  OPERATOR_HEADER, PROTOCOL_HEADER, SESSION_HEADER, defaultSocketPath, localSocketPath,
  type AckState, type ControlEndpoint, type StreamFrame, type SubmitCommandRequest, type TerminalFrame,
} from './controlProtocol.ts';
import { captureCodeIdentity, type CodeIdentity } from './codeIdentity.ts';
import { RUNTIME_SCHEMA, RUNTIME_SCHEMA_VERSION } from './runtimeSchema.ts';
import type { SchemaSupport } from './schemaCompat.ts';
import { readEventBatch, type EventBatchFilter } from './eventLog.ts';
import type { RunWorktreesState } from '../types/run-worktrees.ts';
import { readBacklog, readClaims, findTask } from './stateReader.ts';
import { TASK_STATUSES } from './constants.ts';
import { readProcessStart } from './processIdentity.ts';
import { readControlSnapshot } from './statusProjection.ts';
import { listRuns, RUN_LIST_STATES, type RunListState } from './runList.ts';
import { buildStatus, DEFAULT_STATUS_EVENTS, MAX_STATUS_EVENTS } from './statusView.ts';
import { TerminalBroker } from './terminalBroker.ts';
import { consumeMessage, listMessages, sendMessage, type SendMessageInput } from './messageRouter.ts';
import { resolveControlPrincipal, requirePrincipal, requireProjectAuthor, requireProjectReader, type ControlPrincipal, type SessionPrincipal } from './controlPrincipal.ts';
import { ConflictError, ForbiddenError, InputError, NotFoundError, UnauthenticatedError } from './domainErrors.ts';
import { PROJECT_TASK_SCHEMA, RevisionConflictError } from './projectTaskStore.ts';
import { createProjectTask, describeProjectTask, describeProjectTaskSummary, projectTaskStoreFor, reviseProjectTask, TaskInputError } from './projectTasks.ts';
import { applyLifecycle, authorizeLifecycle, parseLifecycleRequest } from './workerLifecycle.ts';
import { applyOperatorMutation, authorizeOperator, parseOperatorRequest } from './operatorMutations.ts';
import { importPlanMarkdownSources, importTaskMarkdownSources, type TaskMarkdownSource } from './taskMarkdown.ts';
import { PlanValidationError } from './planDocs.ts';
import { readScoutReport } from './scouts.ts';
import { applyStopCheck } from './stopCheck.ts';
import { DEFAULT_WAKE_UP_BUDGET, isWakeUpBudget, readMemoryWakeUp, readRunReviews } from './projectReads.ts';

import { sessionOutputTail } from './sessionOutputTail.ts';

const MAX_BODY_BYTES = 1024 * 1024;
/** A whole backlog directory travels as text in one import request. */
const MAX_IMPORT_BODY_BYTES = 32 * 1024 * 1024;
const ACK_STATES = new Set<AckState>(['accepted', 'running', 'completed', 'failed']);
/** A terminal viewer this far behind is dropped; it reopens and gets a fresh snapshot. */
const MAX_TERMINAL_BACKLOG_BYTES = 8 * 1024 * 1024;
const BACKLOG_GRACE_MS = 10_000;

export interface ControlServerOptions {
  socketPath?: string;
  /** Pass the coordinator's dispatcher once a delivery transport exists. */
  commands?: CommandDispatcher;
  pollMs?: number;
  heartbeatMs?: number;
  terminals?: TerminalBroker;
  /** Package root whose code `/v1/health` reports (default: this package); tests point it at a scratch tree. */
  codeRoot?: string;
}

/** `GET /v1/health`: the code and schema the running coordinator has loaded. */
export interface ControlHealth extends CodeIdentity {
  version: string;
  /** The newest protocol version this coordinator speaks (the max of `protocol_versions`). */
  protocol_version: number;
  /** `[min, max]` protocol versions this coordinator accepts in the protocol header. */
  protocol_versions: readonly [number, number];
  /** The events.db schema this coordinator writes (`schemas.events.version`). */
  schema_version: number;
  /** Per database: the schema this coordinator writes and the oldest code that can read it. */
  schemas: SchemaSupport;
  started_at: string;
  /** Optional additive extensions; absence means unsupported. */
  features?: string[];
}

/** The schemas this code writes, as a coordinator records them in its pid lock, control endpoint and `/v1/health`. */
export function codeSchemaSupport(): SchemaSupport {
  return { events: { ...RUNTIME_SCHEMA }, runtime: { ...PROJECT_TASK_SCHEMA } };
}

export interface ControlServer {
  endpoint: ControlEndpoint;
  close(): Promise<void>;
}

/**
 * A running session's secret is the caller's actor credential (task 231), so
 * a session id read from the state directory proves nothing. Same-user processes can still open the state
 * databases directly; the provider sandbox, not this check, stops that.
 */
export function sessionAuthenticator(stateDir: string): CommandAuthenticator {
  return (credential) => {
    try {
      const principal = resolveControlPrincipal(stateDir, credential, false);
      return principal && principal.kind !== 'operator' && principal.running
        ? { agentId: principal.agentId, sessionId: principal.sessionId } : null;
    } catch (error) {
      if (error instanceof ControlError && error.code === 'unauthenticated') return null;
      throw error;
    }
  };
}

function digest(value: string): Buffer { return createHash('sha256').update(value).digest(); }

function classify(error: unknown): ControlError {
  if (error instanceof ControlError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof NotFoundError) return new ControlError('not_found', message, 404);
  if (error instanceof ConflictError || error instanceof RevisionConflictError) return new ControlError('conflict', message, 409);
  if (error instanceof InputError || error instanceof TaskInputError || error instanceof PlanValidationError) return new ControlError('bad_request', message, 400);
  if (error instanceof ForbiddenError) return new ControlError('forbidden', message, 403);
  if (error instanceof UnauthenticatedError) return new ControlError('unauthenticated', message, 401);
  return new ControlError('internal', message, 500);
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ControlError('bad_request', `Malformed path segment: ${segment}`, 400);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, error: unknown): void {
  const failure = classify(error);
  send(res, failure.status, { protocol_version: CONTROL_PROTOCOL_VERSION, ok: false, error: { code: failure.code, message: failure.message } });
}

async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ControlError('bad_request', 'Request body too large', 413);
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new ControlError('bad_request', 'Request body must be a JSON object', 400);
  }
}

/** The `{ path, text }` files an import request carries. */
function importFiles(body: Record<string, unknown>): TaskMarkdownSource[] {
  if (!Array.isArray(body.files) || body.files.some((file: unknown) => !file || typeof file !== 'object'
    || typeof (file as Record<string, unknown>).path !== 'string' || typeof (file as Record<string, unknown>).text !== 'string')) {
    // An older client sent a coordinator-side path; say which side to update instead of a bare shape error.
    throw new InputError(typeof body.path === 'string'
      ? 'This coordinator takes imported specs as text, not a path: the client is older than the coordinator; update orc on the client'
      : 'files must be a list of { path, text }');
  }
  return body.files as TaskMarkdownSource[];
}

function actorField(body: Record<string, unknown>): string | undefined {
  if (body.actor_id !== undefined && typeof body.actor_id !== 'string') throw new InputError('actor_id must be a string');
  return body.actor_id;
}

function readRunWorktreesFile(stateDir: string): RunWorktreesState {
  try {
    return JSON.parse(readFileSync(join(stateDir, 'run-worktrees.json'), 'utf8')) as RunWorktreesState;
  } catch {
    return { version: '1', runs: [] };
  }
}

function optionalIntParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) throw new ControlError('bad_request', `${name} must be a non-negative integer`, 400);
  return Number(raw);
}

function seqParam(url: URL, name: string): number {
  const raw = url.searchParams.get(name) ?? '0';
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new ControlError('bad_request', `${name} must be a non-negative integer`, 400);
  return value;
}

/** Refuse to steal a live socket; remove one left behind by a crashed daemon. */
async function clearStaleSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const live = await new Promise<boolean>((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  if (live) throw new Error(`Control socket already in use: ${path}`);
  unlinkSync(path);
}

async function listenSocket(server: Server, path: string): Promise<void> {
  await clearStaleSocket(path);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(path);
  });
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    // A successful bind does not imply socket permissions work on this
    // filesystem. Close and remove this endpoint before trying a local one.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
}

export async function startControlServer(stateDir: string, options: ControlServerOptions = {}): Promise<ControlServer> {
  let socketPath = options.socketPath ?? defaultSocketPath(stateDir);
  const pollMs = options.pollMs ?? 200;
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  const commands = options.commands ?? new CommandDispatcher(stateDir, {
    send: () => Promise.reject(new Error('Command transport is not configured')),
  }, sessionAuthenticator(stateDir));
  const terminals = options.terminals ?? new TerminalBroker(stateDir);
  const health: ControlHealth = {
    version: (JSON.parse(readFileSync(new URL(import.meta.url.endsWith('.ts') ? '../package.json' : '../../package.json', import.meta.url), 'utf8')) as { version: string }).version,
    protocol_version: CONTROL_PROTOCOL_VERSION,
    protocol_versions: CONTROL_PROTOCOL_VERSIONS,
    schema_version: RUNTIME_SCHEMA_VERSION,
    schemas: codeSchemaSupport(),
    features: ['session_output_tail_v1', 'terminal_modes_v1', 'terminal_paste_v1', 'terminal_snapshot_sequence_v1'],
    started_at: new Date().toISOString(),
    ...captureCodeIdentity(options.codeRoot),
  };
  const token = randomBytes(32).toString('hex');
  const tokenDigest = digest(token);
  const operatorToken = randomBytes(32).toString('hex');
  const operatorDigest = digest(operatorToken);
  const isOperator = (req: IncomingMessage): boolean => {
    const presented = req.headers[OPERATOR_HEADER];
    return typeof presented === 'string' && presented.length > 0 && timingSafeEqual(digest(presented), operatorDigest);
  };
  const streams = new Set<ServerResponse>();
  const eventStreams = new Set<ServerResponse>();
  let closing = false;
  const assertOpen = (): void => {
    if (closing) throw new ControlError('unavailable', 'Control daemon is shutting down', 503);
  };

  function authenticated(req: IncomingMessage): void {
    const header = req.headers.authorization ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!presented || !timingSafeEqual(digest(presented), tokenDigest)) {
      throw new ControlError('unauthenticated', 'Missing or invalid control token', 401);
    }
  }

  /**
   * Who reads a worker-facing route: a session (by its secret) or the
   * operator (by its token); the bearer token alone is not enough. `runId` is
   * the run a worker session is limited to, null for the master and the operator.
   */
  function principal(req: IncomingMessage): ControlPrincipal | null {
    const credential = req.headers[SESSION_HEADER];
    return resolveControlPrincipal(stateDir, typeof credential === 'string' && credential ? credential : null, isOperator(req));
  }

  /**
   * Whole-project reads (snapshot, events) and terminals belong to the master
   * and the operator. A worker session sees only its own run through the
   * scoped routes, so it is refused here even though it holds the bearer token.
   */
  function projectReader(req: IncomingMessage): void {
    requireProjectReader(principal(req));
  }

  /** Messages, like commands, need a running session: the operator and a recoverable or unknown session are not authenticated for them. */
  function messageSession(req: IncomingMessage): SessionPrincipal {
    const caller = principal(req);
    if (!caller || caller.kind === 'operator' || !caller.running) throw new ControlError('unauthenticated', 'Messages require a running session', 401);
    return caller;
  }

  function actorCredential(req: IncomingMessage): string {
    const credential = req.headers[SESSION_HEADER];
    if (typeof credential !== 'string' || !credential) throw new ControlError('unauthenticated', 'Session credential required for mutations', 401);
    return credential;
  }

  function stream(res: ServerResponse, after: number): void {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    streams.add(res);
    eventStreams.add(res);
    let cursor = after;
    let draining = false;
    let lastWrite = Date.now();
    const write = (frame: StreamFrame): boolean => {
      if (res.writableEnded) return true;
      lastWrite = Date.now();
      return res.write(`${JSON.stringify(frame)}\n`);
    };
    const pump = (): void => {
      if (draining || res.destroyed || res.writableEnded) return;
      try {
        for (;;) {
          const rows = readEventBatch(join(stateDir, 'events.db'), cursor, 500);
          for (const row of rows) {
            cursor = row.seq;
            if (!write({ type: 'event', seq: row.seq, event: row.event })) {
              draining = true;
              res.once('drain', () => { draining = false; pump(); });
              return;
            }
          }
          if (rows.length < 500) break;
        }
        if (Date.now() - lastWrite >= heartbeatMs) write({ type: 'heartbeat', cursor });
      } catch (error) {
        res.destroy(error as Error);
      }
    };
    const timer = setInterval(pump, pollMs);
    res.on('close', () => { clearInterval(timer); streams.delete(res); eventStreams.delete(res); });
    write({ type: 'heartbeat', cursor });
    pump();
  }

  /** NDJSON terminal frames. Headers go out with the first frame, so a refused open is still a JSON error. */
  function terminalStream(res: ServerResponse, terminalId: string, url: URL): void {
    const leaseId = url.searchParams.get('lease_id');
    const columns = optionalIntParam(url, 'columns');
    const rows = optionalIntParam(url, 'rows');
    const write = (frame: TerminalFrame): void => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      res.write(`${JSON.stringify(frame)}\n`);
      if (res.writableLength > MAX_TERMINAL_BACKLOG_BYTES) {
        // The backlog is what the viewer never read: drop it and end with the reason instead of resetting the connection.
        res.end(`${JSON.stringify({ type: 'exit', reason: 'backlog' } satisfies TerminalFrame)}\n`);
        // A viewer that never reads cannot hold the connection open forever.
        setTimeout(() => res.destroy(), BACKLOG_GRACE_MS).unref();
      }
    };
    const close = terminals.stream(terminalId, { send: write, end: () => res.end() }, {
      ...(columns === undefined ? {} : { columns }), ...(rows === undefined ? {} : { rows }),
      ...(leaseId === null ? {} : { leaseId }),
    });
    streams.add(res);
    const heartbeat = setInterval(() => write({ type: 'heartbeat' }), heartbeatMs);
    res.on('close', () => { clearInterval(heartbeat); streams.delete(res); close(); });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    assertOpen();
    const url = new URL(req.url ?? '/', 'http://orc.local');
    const ok = (result: unknown, status = 200) => send(res, status, { protocol_version: CONTROL_PROTOCOL_VERSION, ok: true, result });
    // Any holder of the bearer token may ask what code this coordinator runs: worker, master or operator.
    // Health needs no protocol header, so a client of any version can read `protocol_versions` first.
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      authenticated(req);
      return ok(health);
    }
    const version = req.headers[PROTOCOL_HEADER];
    const [minVersion, maxVersion] = CONTROL_PROTOCOL_VERSIONS;
    if (typeof version !== 'string' || !/^\d+$/.test(version) || Number(version) < minVersion || Number(version) > maxVersion) {
      throw new ControlError('unsupported_protocol_version',
        `Unsupported protocol version ${String(version ?? '(missing)')}; this coordinator supports [${minVersion}, ${maxVersion}]`, 400);
    }
    authenticated(req);
    if (req.method === 'GET' && url.pathname === '/v1/snapshot') {
      projectReader(req);
      return ok(readControlSnapshot(stateDir));
    }
    if (req.method === 'GET' && url.pathname === '/v1/runs') {
      projectReader(req);
      const state = url.searchParams.get('state') ?? 'active';
      if (!RUN_LIST_STATES.includes(state as RunListState)) throw new ControlError('bad_request', `state must be one of ${RUN_LIST_STATES.join(', ')}`, 400);
      const staleAfterMs = optionalIntParam(url, 'stale_after_ms');
      if (staleAfterMs !== undefined && !Number.isSafeInteger(staleAfterMs)) throw new ControlError('bad_request', 'stale_after_ms must be a non-negative integer', 400);
      return ok(listRuns(stateDir, { state, stale_after_ms: staleAfterMs }));
    }
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      projectReader(req);
      const events = optionalIntParam(url, 'events') ?? DEFAULT_STATUS_EVENTS;
      if (events > MAX_STATUS_EVENTS) throw new ControlError('bad_request', `events must be between 0 and ${MAX_STATUS_EVENTS}`, 400);
      return ok(buildStatus(stateDir, { events }));
    }
    if (url.pathname === '/v1/messages') {
      const caller = messageSession(req);
      const messageActor = { agentId: caller.agentId, sessionId: caller.sessionId };
      if (req.method === 'GET') return ok({ messages: listMessages(stateDir, messageActor, url.searchParams.get('include_consumed') === '1') });
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.run_id !== 'string' || typeof body.idempotency_key !== 'string'
          || typeof body.kind !== 'string' || typeof body.text !== 'string') throw new ControlError('bad_request', 'Message fields are required', 400);
        const input: SendMessageInput = { runId: body.run_id,
          ...(body.recipient_session_id === undefined ? {} : { recipientSessionId: body.recipient_session_id as string }),
          ...(body.recipient_agent_id === undefined ? {} : { recipientAgentId: body.recipient_agent_id as string }),
          idempotencyKey: body.idempotency_key, kind: body.kind as SendMessageInput['kind'], text: body.text,
          ...(body.artifact_refs === undefined ? {} : { artifactRefs: body.artifact_refs as string[] }),
          ...(body.parent_message_id === undefined ? {} : { parentMessageId: body.parent_message_id as string }),
        };
        return ok({ message: sendMessage(stateDir, messageActor, input, commands) }, 202);
      }
    }
    const messageAck = /^\/v1\/messages\/([^/]+)\/consume$/.exec(url.pathname);
    if (req.method === 'POST' && messageAck) {
      const caller = messageSession(req);
      return ok({ message: consumeMessage(stateDir, { agentId: caller.agentId, sessionId: caller.sessionId }, decodePathSegment(messageAck[1])) });
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      projectReader(req);
      const after = seqParam(url, 'after');
      const limit = Number(url.searchParams.get('limit') ?? '100');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new ControlError('bad_request', 'limit must be between 1 and 1000', 400);
      const filter: EventBatchFilter = {};
      for (const name of ['run_id', 'agent_id', 'event_type'] as const) {
        const value = url.searchParams.get(name);
        if (value === '') throw new ControlError('bad_request', `${name} must not be empty`, 400);
        if (value !== null) filter[name] = value;
      }
      const rows = readEventBatch(join(stateDir, 'events.db'), after, limit, filter);
      return ok({ events: rows, cursor: rows.at(-1)?.seq ?? after });
    }
    const runDetail = /^\/v1\/runs\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && runDetail) {
      projectReader(req);
      const runId = decodePathSegment(runDetail[1]);
      const claim = readClaims(stateDir).claims.find((entry) => entry.run_id === runId);
      if (!claim) throw new NotFoundError(`Run not found: ${runId}`);
      const worktree = readRunWorktreesFile(stateDir).runs.find((entry) => entry.run_id === runId);
      return ok({ run: {
        ...claim,
        task_title: findTask(readBacklog(stateDir), claim.task_ref)?.title ?? null,
        worktree_path: worktree?.worktree_path ?? null,
        session: terminals.sessions().find((session) => session.run_id === runId) ?? null,
      } });
    }
    const reviews = /^\/v1\/runs\/([^/]+)\/reviews$/.exec(url.pathname);
    if (req.method === 'GET' && reviews) {
      const runId = decodePathSegment(reviews[1]);
      // A worker session reads only its own run's reviews; a scout none; the operator and the master any.
      const reader = requirePrincipal(principal(req));
      if ((reader.kind === 'worker' || reader.kind === 'scout') && reader.runId !== runId) throw new ControlError('forbidden', `Session is not scoped to run ${runId}`, 403);
      return ok({ reviews: readRunReviews(stateDir, runId) });
    }
    if (req.method === 'POST' && url.pathname === '/v1/stop-check') {
      // A worker's Stop hook asks whether its session may end its turn; the run is the session's own.
      const caller = requirePrincipal(principal(req));
      if (caller.kind !== 'worker') throw new ControlError('forbidden', 'Only a worker session may check its run before stopping', 403);
      const body = await readBody(req);
      if (body.stop_hook_active !== undefined && typeof body.stop_hook_active !== 'boolean') {
        throw new ControlError('bad_request', 'stop_hook_active must be a boolean', 400);
      }
      assertOpen();
      return ok(applyStopCheck(stateDir, { runId: caller.runId, agentId: caller.agentId, stopHookActive: body.stop_hook_active === true }));
    }
    if (req.method === 'GET' && url.pathname === '/v1/memory/wake-up') {
      // Memories belong to the project: any authenticated session or the operator reads them.
      requirePrincipal(principal(req));
      const budget = Number(url.searchParams.get('budget') ?? DEFAULT_WAKE_UP_BUDGET);
      if (!isWakeUpBudget(budget)) throw new ControlError('bad_request', 'budget must be a positive integer', 400);
      return ok(readMemoryWakeUp(stateDir, { wing: url.searchParams.get('wing'), budget }));
    }
    if (req.method === 'GET' && url.pathname === '/v1/events/stream') {
      projectReader(req);
      return stream(res, seqParam(url, 'after'));
    }
    // A terminal (a worker's provider session, or a shell the coordinator starts outside any sandbox) is never a worker's to open.
    if (url.pathname.startsWith('/v1/terminals/') || url.pathname === '/v1/sessions') projectReader(req);
    const outputRoute = /^\/v1\/sessions\/([^/]+)\/output-tail$/.exec(url.pathname);
    if (req.method === 'GET' && outputRoute) {
      projectReader(req);
      for (const key of url.searchParams.keys()) {
        if (key !== 'max_bytes') throw new ControlError('bad_request', 'Only max_bytes is accepted', 400);
      }
      const raw = url.searchParams.get('max_bytes');
      if (raw !== null && !/^\d+$/.test(raw)) throw new ControlError('bad_request', 'max_bytes must be an integer', 400);
      return ok(await sessionOutputTail(stateDir, decodePathSegment(outputRoute[1]), raw === null ? undefined : Number(raw)));
    }
    if (req.method === 'GET' && url.pathname === '/v1/sessions') return ok({ sessions: terminals.sessions() });
    if (req.method === 'POST' && url.pathname === '/v1/terminals/provider') {
      // By run (a worker's session) or by agent (any agent's running session, the master and scouts included).
      const body = await readBody(req);
      const given = (['run_id', 'agent_id'] as const).filter((key) => body[key] !== undefined);
      const value = body[given[0]];
      if (given.length !== 1 || typeof value !== 'string' || !value) throw new ControlError('bad_request', 'Exactly one of run_id or agent_id is required', 400);
      return ok({ terminal: given[0] === 'agent_id' ? terminals.providerForAgent(value) : terminals.provider(value) });
    }
    if (req.method === 'POST' && url.pathname === '/v1/terminals/shell') {
      const body = await readBody(req);
      if (typeof body.run_id !== 'string' || !body.run_id) throw new ControlError('bad_request', 'run_id is required', 400);
      return ok({ terminal: terminals.shell(body.run_id) });
    }
    const terminalRoute = /^\/v1\/terminals\/([^/]+)\/(stream|lease|input|resize)$/.exec(url.pathname);
    if (terminalRoute) {
      const terminalId = decodePathSegment(terminalRoute[1]);
      const action = terminalRoute[2];
      if (req.method === 'GET' && action === 'stream') return terminalStream(res, terminalId, url);
      if (req.method === 'POST' && action !== 'stream') {
        const body = await readBody(req);
        if (action === 'lease') {
          if (body.action === 'takeover' && principal(req)?.kind !== 'operator') {
            throw new ControlError('forbidden', 'Only the operator can take over a terminal', 403);
          }
          if (body.action === 'acquire' || body.action === 'takeover') {
            return ok(terminals.acquire(terminalId, body.owner_id as string, body.ttl_ms === undefined ? undefined : Number(body.ttl_ms),
              { takeover: body.action === 'takeover' }));
          }
          if (typeof body.lease_id !== 'string') throw new ControlError('bad_request', 'lease_id is required', 400);
          if (body.action === 'renew') { terminals.renew(terminalId, body.lease_id); return ok({}); }
          if (body.action === 'release') { terminals.release(terminalId, body.lease_id); return ok({}); }
          throw new ControlError('bad_request', 'Invalid lease action', 400);
        }
        if (typeof body.lease_id !== 'string') throw new ControlError('bad_request', 'lease_id is required', 400);
        if (action === 'input') { await terminals.input(terminalId, body.lease_id, body.data as string, body.kind as import('./controlProtocol.ts').TerminalInputKind | undefined); return ok({}); }
        if (action === 'resize') { terminals.resize(terminalId, body.lease_id, Number(body.columns), Number(body.rows)); return ok({}); }
      }
    }
    if (url.pathname === '/v1/tasks' || url.pathname.startsWith('/v1/tasks/')) {
      const store = projectTaskStoreFor(stateDir);
      if (!store) throw new ControlError('not_found', 'Task API requires a project state directory', 404);
      if (req.method === 'POST' && url.pathname === '/v1/tasks/import') {
        // Authorize before reading a body; the specs arrive as text, so the coordinator never opens a caller's path.
        const caller = requireProjectReader(principal(req));
        const body = await readBody(req, MAX_IMPORT_BODY_BYTES);
        const actor = requireProjectAuthor(stateDir, caller, actorField(body));
        const files = importFiles(body);
        if (body.strict !== undefined && typeof body.strict !== 'boolean') throw new InputError('strict must be a boolean');
        assertOpen();
        return ok({ imported: importTaskMarkdownSources(stateDir, files, { strict: body.strict === true, actorId: actor }) });
      }
      const match = /^\/v1\/tasks(?:\/([^/]+)(\/revisions)?)?$/.exec(url.pathname);
      if (!match) throw new ControlError('not_found', `No route for ${req.method} ${url.pathname}`, 404);
      const ref = match[1] === undefined ? null : decodePathSegment(match[1]);
      if (req.method === 'GET') projectReader(req);
      if (req.method === 'GET' && ref === null) {
        const status = url.searchParams.get('status');
        if (status !== null && !TASK_STATUSES.includes(status)) throw new ControlError('bad_request', `status must be one of ${TASK_STATUSES.join(', ')}`, 400);
        const fields = url.searchParams.get('fields');
        if (fields !== null && fields !== 'summary') throw new ControlError('bad_request', "fields must be 'summary'", 400);
        const tasks = store.listTasks().filter((task) => status === null || task.status === status);
        return ok({ tasks: tasks.map(fields === 'summary' ? describeProjectTaskSummary : describeProjectTask) });
      }
      if (req.method === 'GET' && !match[2]) {
        const task = store.getTask(ref!);
        if (!task) throw new NotFoundError(`Task not found: ${ref}`);
        return ok({ task: describeProjectTask(task) });
      }
      if (req.method === 'GET') {
        if (!store.getTask(ref!)) throw new NotFoundError(`Task not found: ${ref}`);
        return ok({ revisions: store.listRevisions(ref!) });
      }
      if (req.method === 'POST') {
        const caller = requireProjectReader(principal(req));
        const body = await readBody(req);
        const actor = requireProjectAuthor(stateDir, caller, actorField(body));
        delete body.actor_id;
        assertOpen();
        if (ref === null) return ok({ task: describeProjectTask(createProjectTask(stateDir, body, actor)) }, 201);
        if (match[2]) {
          const { expected_revision: expectedRevision, ...changes } = body;
          const { task, changed } = reviseProjectTask(stateDir, ref, expectedRevision, changes, actor);
          return ok({ task: describeProjectTask(task), changed });
        }
      }
      throw new ControlError('not_found', `No route for ${req.method} ${url.pathname}`, 404);
    }
    if (req.method === 'POST' && url.pathname === '/v1/plans/import') {
      // Like a task import: authorize first, and the plans arrive as text, so the coordinator never opens a caller's path.
      const caller = requireProjectReader(principal(req));
      const body = await readBody(req, MAX_IMPORT_BODY_BYTES);
      requireProjectAuthor(stateDir, caller, actorField(body));
      const files = importFiles(body);
      assertOpen();
      return ok({ imported: importPlanMarkdownSources(stateDir, files) });
    }
    const scoutReport = /^\/v1\/scouts\/([^/]+)\/report$/.exec(url.pathname);
    if (req.method === 'GET' && scoutReport) {
      // Scouts are the master's: the master and the operator read them, a worker or scout does not.
      projectReader(req);
      return ok(await readScoutReport(stateDir, decodePathSegment(scoutReport[1])));
    }
    if (req.method === 'POST' && url.pathname === '/v1/lifecycle') {
      const credential = actorCredential(req);
      const request = parseLifecycleRequest(await readBody(req));
      assertOpen();
      const { live } = authorizeLifecycle(stateDir, credential, request);
      // An ended session may still poll, but never renews a lease (a superseded session's run may be someone else's now).
      const scoped = !live && request.op === 'input-poll' ? { ...request, heartbeat: false } : request;
      return ok(applyLifecycle(stateDir, scoped));
    }
    if (req.method === 'POST' && url.pathname === '/v1/operator') {
      // Authenticate before reading a body; which ops the caller may send depends on the parsed request.
      const caller = requirePrincipal(principal(req));
      const request = parseOperatorRequest(await readBody(req));
      assertOpen();
      const { actorId } = authorizeOperator(stateDir, caller, request);
      // A scout request is only registered here; its launch continues in the background (202).
      return ok(await applyOperatorMutation(stateDir, { ...request, actor_id: actorId }), request.op === 'request-scout' ? 202 : 200);
    }
    if (req.method === 'POST' && url.pathname === '/v1/commands') {
      const credential = actorCredential(req);
      const body = await readBody(req) as unknown as SubmitCommandRequest;
      assertOpen();
      for (const field of ['run_id', 'recipient_session_id', 'idempotency_key', 'kind'] as const) {
        if (typeof body[field] !== 'string' || !body[field]) throw new ControlError('bad_request', `${field} is required`, 400);
      }
      const command = commands.enqueue(credential, {
        runId: body.run_id, recipientSessionId: body.recipient_session_id, idempotencyKey: body.idempotency_key,
        kind: body.kind, payload: body.payload ?? null,
        ...(body.side_effecting === undefined ? {} : { sideEffecting: body.side_effecting }),
        ...(body.max_attempts === undefined ? {} : { maxAttempts: body.max_attempts }),
        ...(body.deadline_at === undefined ? {} : { deadlineAt: body.deadline_at }),
      });
      return ok({ command }, 202);
    }
    const ack = /^\/v1\/commands\/([^/]+)\/ack$/.exec(url.pathname);
    if (req.method === 'POST' && ack) {
      const credential = actorCredential(req);
      const body = await readBody(req);
      assertOpen();
      if (!ACK_STATES.has(body.state as AckState)) throw new ControlError('bad_request', 'state must be accepted, running, completed or failed', 400);
      return ok({ command: commands.acknowledge(credential, decodePathSegment(ack[1]), body.state as AckState) });
    }
    throw new ControlError('not_found', `No route for ${req.method} ${url.pathname}`, 404);
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendError(res, error);
      else res.destroy();
    });
  });

  try {
    await listenSocket(server, socketPath);
  } catch (error) {
    // virtio-fs and other shared filesystems can store the databases but reject
    // Unix socket creation. Keep persistent state in place; only move the socket.
    if (options.socketPath !== undefined || !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    const fallback = localSocketPath(stateDir);
    if (fallback === socketPath) throw error;
    socketPath = fallback;
    await listenSocket(server, socketPath);
  }
  const terminalSweep = setInterval(() => {
    try { terminals.reconcile(); } catch { /* next sweep retries; requests still report errors */ }
  }, 5_000);
  terminalSweep.unref();
  const tokenPath = join(stateDir, CONTROL_TOKEN_FILE);
  writeFileSync(tokenPath, token, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  const operatorTokenPath = join(stateDir, OPERATOR_TOKEN_FILE);
  writeFileSync(operatorTokenPath, operatorToken, { mode: 0o600 });
  chmodSync(operatorTokenPath, 0o600);
  const endpoint: ControlEndpoint = {
    protocol_version: CONTROL_PROTOCOL_VERSION, transport: 'unix', path: socketPath,
    pid: process.pid, started_at: new Date().toISOString(), process_start: readProcessStart(process.pid),
    schemas: codeSchemaSupport(),
  };
  const endpointPath = join(stateDir, CONTROL_ENDPOINT_FILE);
  atomicWriteJson(endpointPath, endpoint);

  return {
    endpoint,
    // Endpoint cleanup is synchronous so a caller that exits right away leaves no stale descriptor.
    close: () => {
      closing = true;
      clearInterval(terminalSweep);
      terminals.close();
      // Terminal streams just ended with an exit frame; destroying them would drop it.
      for (const res of streams) {
        if (res.writableEnded) continue;
        if (eventStreams.has(res)) res.end(`${JSON.stringify({ type: 'closed', reason: 'control daemon is shutting down' } satisfies StreamFrame)}\n`);
        else res.destroy();
      }
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      let ours = true;
      try {
        const current = JSON.parse(readFileSync(endpointPath, 'utf8')) as ControlEndpoint;
        ours = current.pid === endpoint.pid && current.started_at === endpoint.started_at;
      } catch { /* missing descriptor */ }
      // Leave files alone if another daemon has since taken over the endpoint.
      if (ours) {
        for (const path of [endpointPath, tokenPath, operatorTokenPath, socketPath]) {
          try { unlinkSync(path); } catch { /* already gone */ }
        }
      }
      return closed;
    },
  };
}
