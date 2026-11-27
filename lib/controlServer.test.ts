import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { Server as NetServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanupTempStateDir, createTempStateDir, seedState } from '../test-fixtures/stateHelpers.ts';
import { appendSequencedEvent, closeAllDatabases, initEventsDb, readEventBatch, withEventDb, withEventDbTransaction } from './eventLog.ts';
import { commitClaims } from './runStore.ts';
import { CommandDispatcher, markSendStarted, markSent, reserveCommand } from './commandDelivery.ts';
import { buildStatus } from './statusView.ts';
import { RUNTIME_SCHEMA, RUNTIME_SCHEMA_VERSION } from './runtimeSchema.ts';
import { ORC_PACKAGE_ROOT } from './paths.ts';
import { ControlClient, controlSocketFromEnv, type EventRow } from './controlClient.ts';
import { readBuildId } from './codeIdentity.ts';
import { CONTROL_ENDPOINT_FILE, CONTROL_PROTOCOL_VERSION, CONTROL_TOKEN_FILE, ControlError, OPERATOR_HEADER, OPERATOR_TOKEN_FILE, PROTOCOL_HEADER, defaultSocketPath, localSocketPath } from './controlProtocol.ts';
import { sessionAuthenticator, startControlServer, type ControlServer } from './controlServer.ts';
import Database from 'better-sqlite3';
import { closeProjectTaskStores, initProjectTaskStore } from './projectTasks.ts';
import { PROJECT_TASK_SCHEMA, ProjectTaskStore } from './projectTaskStore.ts';
import { credentialHash } from './sessionCredentials.ts';
import { closeMemoryDb, storeDrawer } from './memoryStore.ts';
import type { Claim } from '../types/claims.ts';
import { normalizeWorkerEnv } from './workerRuntime.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, chmodSync: vi.fn(fs.chmodSync) };
});

const exec = promisify(execFile);
const repoRoot = join(import.meta.dirname, '..');
let dir: string;
let server: ControlServer;

function claim(runId: string, agentId: string, taskRef: string): Claim {
  return {
    run_id: runId, task_ref: taskRef, agent_id: agentId, state: 'in_progress',
    claimed_at: '2026-01-01T00:00:00.000Z', started_at: '2026-01-01T00:00:01.000Z',
    lease_expires_at: '2099-01-01T00:00:00.000Z',
  };
}

beforeEach(async () => {
  dir = createTempStateDir('orch-control-');
  seedState(dir);
  // Sessions resolve their kind from the registered agent; the master always is one.
  writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
    { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
  ] }));
  initEventsDb(dir);
  commitClaims(dir, { version: '1', claims: [claim('run-a', 'worker-a', 'orch/task-a'), claim('run-b', 'worker-b', 'orch/task-b')] });
  withEventDbTransaction(dir, (db) => {
    db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, credential_hash)
      VALUES ('session-master', NULL, 'master', 'codex', 'running', '2026-01-01', '2026-01-01', ?),
        ('session-a', 'run-a', 'worker-a', 'claude', 'running', '2026-01-01', '2026-01-01', ?),
        ('session-b', 'run-b', 'worker-b', 'claude', 'running', '2026-01-01', '2026-01-01', ?)`).run(credentialHash('session-master'), credentialHash('session-a'), credentialHash('session-b'));
  });
  server = await startControlServer(dir, { pollMs: 20 });
});

afterEach(async () => {
  await server.close();
  closeProjectTaskStores();
  closeAllDatabases();
  cleanupTempStateDir(dir);
});

function cli(...args: string[]) {
  return exec(process.execPath, args, {
    cwd: repoRoot, encoding: 'utf8',
    env: { ...process.env, ORC_STATE_DIR: dir, ORC_SESSION_ID: '', ORC_SESSION_TOKEN: '' },
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }),
  );
}

function rawGet(headers: Record<string, string>, path = '/v1/snapshot'): Promise<{ status: number; body: { ok: boolean; error?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: server.endpoint.path, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function rawPost(headers: Record<string, string>, path: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = request({ socketPath: server.endpoint.path, path, method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

/** The operator's header, which whole-project reads need beyond the bearer token. */
function operator(): Record<string, string> {
  return { [OPERATOR_HEADER]: readFileSync(join(dir, OPERATOR_TOKEN_FILE), 'utf8').trim() };
}

function heartbeats(count: number): void {
  for (let i = 0; i < count; i += 1) {
    appendSequencedEvent(dir, {
      ts: new Date().toISOString(), event: 'heartbeat', actor_type: 'agent', actor_id: 'worker-a',
      run_id: 'run-a', task_ref: 'orch/task-a', agent_id: 'worker-a', payload: {},
    });
  }
}

function commandCount(): number {
  return withEventDb(dir, (db) => (db.prepare('SELECT COUNT(*) AS n FROM commands').get() as { n: number }).n);
}

async function take<T = EventRow>(stream: AsyncGenerator<T>, count: number): Promise<T[]> {
  const rows: T[] = [];
  for await (const row of stream) {
    rows.push(row);
    if (rows.length >= count) break;
  }
  return rows;
}

const submit = (client: ControlClient, key: string, run = 'run-a', recipient = 'session-a') => client.submitCommand({
  run_id: run, recipient_session_id: recipient, idempotency_key: key, kind: 'input', payload: { text: key },
});

describe('local daemon control API', () => {
  it('keeps command authentication restricted to running sessions', () => {
    const authenticate = sessionAuthenticator(dir);
    expect(authenticate('session-a')).toEqual({ agentId: 'worker-a', sessionId: 'session-a' });
    expect(authenticate('forged')).toBeNull();
    for (const state of ['recoverable', 'unknown', 'offline']) {
      withEventDbTransaction(dir, (db) => db.prepare('UPDATE sessions SET state = ? WHERE session_id = ?').run(state, 'session-a'));
      expect(authenticate('session-a')).toBeNull();
    }
  });

  it('creates and revises project tasks with revision checks and master-only authoring', async () => {
    const master = new ControlClient(dir, { credential: 'secret-master' });
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
      { agent_id: 'worker-a', provider: 'claude', role: 'worker', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    initProjectTaskStore(dir);
    // A project authenticates sessions by their secrets only (task 231); a recorded session id proves nothing.
    withEventDbTransaction(dir, (db) => {
      for (const [id, secret] of [['session-master', 'secret-master'], ['session-a', 'secret-a']]) {
        db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash(secret), id);
      }
    });
    await expect(new ControlClient(dir, { credential: 'session-master' }).createTask({ feature: 'app', title: 'Stolen id' }))
      .rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
    const { task } = await master.createTask({ feature: 'app', title: 'Remote task', body_markdown: '# Remote task\n\nDo it.\n' });
    expect(task).toMatchObject({ ref: 'app/remote-task', spec_revision: 1, body_markdown: '# Remote task\n\nDo it.\n' });
    expect((await master.getTask('app/remote-task')).task).toMatchObject({ spec_revision: 1 });
    expect(await master.reviseTask('app/remote-task', 1, { priority: 'high' })).toMatchObject({ changed: true, task: { spec_revision: 2, priority: 'high' } });
    await expect(master.reviseTask('app/remote-task', 1, { priority: 'low' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(master.getTask('app/missing')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(master.createTask({ feature: 'app', title: 'Remote task' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(master.createTask({ feature: 'app', title: 'Bad', priority: 'urgent' })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(new ControlClient(dir, { credential: 'secret-a' }).createTask({ feature: 'app', title: 'Worker task' }))
      .rejects.toMatchObject({ code: 'forbidden', status: 403 });
    // A worker reads its own task through its envelope, not the project's task list.
    await expect(new ControlClient(dir, { credential: 'secret-a' }).listTasks()).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect((await master.listTasks()).tasks.map((entry) => entry.ref)).toEqual(['app/remote-task']);
  });

  it('reports not_found for the task list when the state dir has no project task store', async () => {
    // A legacy state directory: no runtime.db, no project.json.
    const legacyDir = createTempStateDir('orch-control-legacy-');
    writeFileSync(join(legacyDir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    initEventsDb(legacyDir);
    withEventDbTransaction(legacyDir, (db) => db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at)
      VALUES ('session-master', NULL, 'master', 'codex', 'running', '2026-01-01', '2026-01-01')`).run());
    const legacyServer = await startControlServer(legacyDir, { pollMs: 20 });
    try {
      expect(existsSync(join(legacyDir, 'runtime.db'))).toBe(false);
      await expect(new ControlClient(legacyDir, { credential: 'session-master' }).listTasks()).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await legacyServer.close();
      cleanupTempStateDir(legacyDir);
    }
  });

  it('lets an operator author and import project tasks while refusing worker and bearer-only callers', async () => {
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
      { agent_id: 'worker-a', provider: 'claude', role: 'worker', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    initProjectTaskStore(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash('secret-a'), 'session-a');
    });
    const operatorClient = new ControlClient(dir);
    const created = await operatorClient.createTask({ feature: 'app', title: 'Operator task' });
    expect(created.task).toMatchObject({ ref: 'app/operator-task', spec_revision: 1 });
    expect(await operatorClient.reviseTask('app/operator-task', 1, { priority: 'high' })).toMatchObject({ changed: true });
    // The client sends the specs' text; the path is only a label, never opened by the coordinator.
    const files = [{ path: '/client-only/import.md', text: '---\nref: app/imported-task\nfeature: app\ntitle: Imported task\n---\n\n# Imported task\n' }];
    expect(await operatorClient.importTasks(files)).toMatchObject({ imported: [expect.objectContaining({ ref: 'app/imported-task', path: '/client-only/import.md' })] });
    await expect(new ControlClient(dir, { credential: 'secret-a' }).importTasks(files)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(operatorClient.importTasks([{ path: 'notes.md', text: '# Not a spec\n' }])).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    const headers = { authorization: `Bearer ${readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8')}`, [PROTOCOL_HEADER]: String(CONTROL_PROTOCOL_VERSION) };
    expect((await rawGet(headers, '/v1/tasks')).status).toBe(401);
    for (const [path, body] of [['/v1/tasks/import', { files }], ['/v1/tasks', { feature: 'app', title: 'Anon' }], ['/v1/operator', { op: 'reset-task', task_ref: 'app/operator-task' }],
      ['/v1/operator', { op: 'not-an-op' }]] as const) {
      expect((await rawPost(headers, path, body)).status).toBe(401);
    }
    // Caller input in a path segment is a 400, never a server fault.
    expect((await rawGet({ ...headers, ...operator() }, '/v1/tasks/%E0')).status).toBe(400);
    // An older client sending a coordinator-side path is told to update.
    const legacyImport = await rawPost({ ...headers, ...operator() }, '/v1/tasks/import', { path: '/tmp/x.md' });
    expect(legacyImport.status).toBe(400);
    expect(legacyImport.text).toContain('update orc on the client');
  });

  it('maps task input mistakes and duplicates by type, ignores a master\'s named actor, and explains status edits', async () => {
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    initProjectTaskStore(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash('secret-master'), 'session-master');
    });
    const master = new ControlClient(dir, { credential: 'secret-master' });
    expect((await master.createTask({ feature: 'app', title: 'Named actor' }, 'human')).task).toMatchObject({ ref: 'app/named-actor' });
    const added = readEventBatch(join(dir, 'events.db'), 0, 1000).map((row) => row.event as unknown as Record<string, unknown>)
      .find((event) => event.event === 'task_added' && event.task_ref === 'app/named-actor');
    expect(added).toMatchObject({ actor_id: 'master' });
    await expect(master.createTask({ feature: 'app', ref: 'loop', title: 'Loop', depends_on: ['app/loop'] })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(master.reviseTask('app/named-actor', 0, { priority: 'high' })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(master.createTask({ feature: 'app', title: 'Named actor' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(master.reviseTask('app/named-actor', 1, { status: 'done' } as Record<string, unknown>)).rejects.toMatchObject({ code: 'bad_request', status: 400, message: expect.stringContaining('task-mark-done') });
  });

  it('refuses messages to the operator and to a session that is not running with 401', async () => {
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET state = 'recoverable' WHERE session_id = 'session-a'").run());
    await expect(new ControlClient(dir, { credential: 'session-a' }).messages()).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
    await expect(new ControlClient(dir).messages()).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
  });

  it('returns 500 for an unexpected lifecycle failure', async () => {
    // A directory where the memory database belongs causes an unexpected storage failure.
    mkdirSync(join(dir, 'memory.db'));
    await expect(new ControlClient(dir, { credential: 'session-a' }).lifecycle({ op: 'memory-record', content: 'note' }))
      .rejects.toMatchObject({ code: 'internal', status: 500 });
  });

  it('answers an invalid project task transition with 409 and other store failures with 500', async () => {
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    initProjectTaskStore(dir);
    const operatorClient = new ControlClient(dir);
    await operatorClient.createTask({ feature: 'app', title: 'Not started' });
    await expect(operatorClient.operator({ op: 'task-mark-done', task_ref: 'app/not-started' })).rejects.toMatchObject({
      code: 'conflict', status: 409, message: 'invalid task transition for app/not-started: todo -> done (cause merge_succeeded)',
    });
    const fault = vi.spyOn(ProjectTaskStore.prototype, 'applyTransition').mockImplementation(() => {
      throw new Database.SqliteError('disk I/O error', 'SQLITE_IOERR');
    });
    try {
      await expect(operatorClient.operator({ op: 'task-mark-done', task_ref: 'app/not-started' })).rejects.toMatchObject({ code: 'internal', status: 500 });
    } finally {
      fault.mockRestore();
    }
  });

  it('routes a cross-provider review and result durably through session mailboxes', async () => {
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET provider = 'codex' WHERE session_id = 'session-b'").run());
    const sent: Array<{ kind: string; payload: string; recipient_id: string }> = [];
    const dispatcher = new CommandDispatcher(dir, { send: (command) => { sent.push(command); return Promise.resolve(); } }, sessionAuthenticator(dir));
    await server.close();
    server = await startControlServer(dir, { pollMs: 20, commands: dispatcher });
    const a = new ControlClient(dir, { credential: 'session-a' });
    const b = new ControlClient(dir, { credential: 'session-b' });
    const input = { runId: 'run-a', recipientSessionId: 'session-b', idempotencyKey: 'review-1',
      kind: 'review_request' as const, text: 'Review this change', artifactRefs: ['git:abc123'] };
    const first = (await a.sendMessage(input)).message;
    expect((await a.sendMessage(input)).message.message_id).toBe(first.message_id);
    expect(first.command_id).toBeTruthy();
    await dispatcher.tick();
    expect(sent.some((command) => command.kind === 'semantic_message'
      && command.recipient_id === 'worker-b'
      && JSON.parse(command.payload).message_id === first.message_id
      && !command.payload.includes('Review this change'))).toBe(true);
    expect(JSON.parse(first.payload)).toEqual({ text: 'Review this change', artifact_refs: ['git:abc123'] });
    expect((await b.messages()).messages.map((m) => m.message_id)).toContain(first.message_id);
    expect((await b.consumeMessage(first.message_id)).message.state).toBe('consumed');
    expect((await b.consumeMessage(first.message_id)).message.consumed_at).toBeTruthy();
    const result = (await b.sendMessage({ runId: 'run-b', recipientSessionId: 'session-a', idempotencyKey: 'result-1',
      kind: 'result', text: 'approved', parentMessageId: first.message_id })).message;
    expect(result.parent_message_id).toBe(first.message_id);
    expect((await a.messages()).messages.map((m) => m.message_id)).toContain(result.message_id);
    await server.close();
    server = await startControlServer(dir, { pollMs: 20 });
    expect((await a.messages()).messages.map((m) => m.message_id)).toContain(result.message_id);
    expect((await a.consumeMessage(result.message_id)).message.state).toBe('consumed');
    expect((await a.messages()).messages).toEqual([]);
  });

  it('rejects unscoped actors, stale recipients, forged replies and privileged command kinds', async () => {
    const a = new ControlClient(dir, { credential: 'session-a' });
    const b = new ControlClient(dir, { credential: 'session-b' });
    const input = { runId: 'run-a', recipientSessionId: 'session-b', idempotencyKey: 'review-2',
      kind: 'review_request' as const, text: 'orc task-reset all', artifactRefs: ['git:def456'] };
    const message = (await a.sendMessage(input)).message;
    expect(await a.messages()).toEqual({ messages: [] });
    await expect(b.consumeMessage(message.message_id.replace('msg-', 'missing-'))).rejects.toMatchObject({ code: 'not_found' });
    await expect(a.consumeMessage(message.message_id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(b.sendMessage({ ...input, idempotencyKey: 'wrong-run', runId: 'run-a', recipientSessionId: 'session-a' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(a.sendMessage({ ...input, idempotencyKey: 'bad-kind', kind: 'task_reset' as 'message' }))
      .rejects.toMatchObject({ code: 'bad_request' });
    await expect(a.sendMessage({ ...input, idempotencyKey: 'bad-reply', parentMessageId: message.message_id }))
      .rejects.toMatchObject({ code: 'forbidden' });
    const ordinary = (await a.sendMessage({ runId: 'run-a', recipientSessionId: 'session-b', idempotencyKey: 'ordinary',
      kind: 'message', text: 'Hello' })).message;
    await expect(b.sendMessage({ runId: 'run-b', recipientSessionId: 'session-a', idempotencyKey: 'fake-review-result',
      kind: 'result', text: 'approved', parentMessageId: ordinary.message_id })).rejects.toMatchObject({ code: 'bad_request' });
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET state = 'offline' WHERE session_id = 'session-b'").run());
    await expect(a.sendMessage({ ...input, idempotencyKey: 'stale' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(withEventDb(dir, (db) => (db.prepare("SELECT COUNT(*) AS n FROM commands WHERE kind = 'task_reset'").get() as { n: number }).n)).toBe(0);
  });

  it('addresses a message to an agent through its running session and requires exactly one recipient', async () => {
    const a = new ControlClient(dir, { credential: 'session-a' });
    const base = { runId: 'run-a', kind: 'message' as const, text: 'Hello' };
    await expect(a.sendMessage({ ...base, idempotencyKey: 'both', recipientSessionId: 'session-b', recipientAgentId: 'worker-b' }))
      .rejects.toMatchObject({ code: 'bad_request' });
    await expect(a.sendMessage({ ...base, idempotencyKey: 'neither' })).rejects.toMatchObject({ code: 'bad_request' });
    const message = (await a.sendMessage({ ...base, idempotencyKey: 'by-agent', recipientAgentId: 'worker-b' })).message;
    expect(message).toMatchObject({ recipient_id: 'worker-b', recipient_agent_id: 'worker-b', recipient_session_id: null, recipient_run_id: 'run-b' });
    expect((await new ControlClient(dir, { credential: 'session-b' }).messages()).messages.map((m) => m.message_id)).toContain(message.message_id);
    await expect(a.sendMessage({ ...base, idempotencyKey: 'by-agent', recipientSessionId: 'session-b' })).rejects.toMatchObject({ code: 'conflict' });
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET state = 'offline' WHERE session_id = 'session-b'").run());
    await expect(a.sendMessage({ ...base, idempotencyKey: 'no-session', recipientAgentId: 'worker-b' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('retries the same review message across sender and recipient reconnects', async () => {
    const input = { runId: 'run-a', recipientSessionId: 'session-b', idempotencyKey: 'reconnect-review',
      kind: 'review_request' as const, text: 'Review', artifactRefs: ['git:abc'] };
    const first = (await new ControlClient(dir, { credential: 'session-a' }).sendMessage(input)).message;
    withEventDbTransaction(dir, (db) => {
      db.prepare("UPDATE sessions SET state = 'offline' WHERE session_id IN ('session-a', 'session-b')").run();
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, credential_hash)
        VALUES ('session-a-new', 'run-a', 'worker-a', 'claude', 'running', 'later', 'later', ?),
          ('session-b-new', 'run-b', 'worker-b', 'codex', 'running', 'later', 'later', ?)`).run(credentialHash('session-a-new'), credentialHash('session-b-new'));
    });
    const retried = (await new ControlClient(dir, { credential: 'session-a-new' }).sendMessage({ ...input, recipientSessionId: 'session-b-new' })).message;
    expect(retried.message_id).toBe(first.message_id);
    expect(retried.recipient_session_id).toBe('session-b-new');
    expect(retried.command_id).not.toBe(first.command_id);
    expect((await new ControlClient(dir, { credential: 'session-b-new' }).messages()).messages.map((m) => m.message_id)).toContain(first.message_id);
  });

  it('publishes an owner-only endpoint and rejects unversioned or unauthenticated requests', async () => {
    expect(statSync(server.endpoint.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, CONTROL_TOKEN_FILE)).mode & 0o777).toBe(0o600);
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');

    const noVersion = await rawGet({ authorization: `Bearer ${token}` });
    expect(noVersion.status).toBe(400);
    expect(noVersion.body.error?.code).toBe('unsupported_protocol_version');
    const future = await rawGet({ authorization: `Bearer ${token}`, 'x-orc-protocol': '2' });
    expect(future.body.error?.code).toBe('unsupported_protocol_version');
    expect((future.body.error as { message?: string } | undefined)?.message).toContain(`[1, ${CONTROL_PROTOCOL_VERSION}]`);
    for (const authorization of [undefined, 'Bearer wrong', token]) {
      const result = await rawGet({ 'x-orc-protocol': '1', ...(authorization ? { authorization } : {}) });
      expect(result.status).toBe(401);
      expect(result.body.error?.code).toBe('unauthenticated');
    }
    // The bearer token alone reaches the daemon but not its whole-project reads.
    expect((await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}`, ...operator() })).body.ok).toBe(true);
  });

  it('lets separate client processes read a snapshot, follow events and submit an allowed command', async () => {
    const snapshot = JSON.parse((await cli('cli/control.ts', 'snapshot')).stdout) as { cursor: number; runs: Array<{ run_id: string }> };
    expect(snapshot.runs.map((run) => run.run_id).sort()).toEqual(['run-a', 'run-b']);

    const follower = cli('cli/control.ts', 'events', '--follow', `--after=${snapshot.cursor}`, '--max-events=1');
    const submitted = await cli('cli/control.ts', 'command', '--credential=session-master', '--run-id=run-a',
      '--recipient-session=session-a', '--kind=input', '--idempotency-key=k1', '--payload={"text":"hi"}');
    expect(submitted.code).toBe(0);
    const command = JSON.parse(submitted.stdout) as { command_id: string; state: string; actor_id: string };
    expect(command).toMatchObject({ state: 'queued', actor_id: 'master' });

    const followed = await follower;
    expect(followed.code).toBe(0);
    const row = JSON.parse(followed.stdout.trim()) as { seq: number; event: { event: string; payload: { command_id: string } } };
    expect(row.seq).toBeGreaterThan(snapshot.cursor);
    expect(row.event.event).toBe('command_queued');
    expect(row.event.payload.command_id).toBe(command.command_id);

    // Delivery is not wired to a provider transport yet; simulate the send.
    expect((await cli('cli/control.ts', 'ack', command.command_id, '--state=accepted', '--credential=session-a')).stderr).toContain('Cannot acknowledge queued');
    reserveCommand(dir);
    markSendStarted(dir, command.command_id);
    markSent(dir, command.command_id);
    const acked = await cli('cli/control.ts', 'ack', command.command_id, '--state=accepted', '--credential=session-a');
    expect(JSON.parse(acked.stdout).state).toBe('accepted');
  });

  it('rejects unauthenticated and cross-run mutations without writing commands', async () => {
    const args = ['cli/control.ts', 'command', '--run-id=run-a', '--recipient-session=session-a', '--kind=input', '--idempotency-key=k1'];
    const anonymous = await cli(...args);
    expect(anonymous.code).toBe(1);
    expect(anonymous.stderr).toContain('Session credential required');
    expect((await cli(...args, '--session-token=forged')).stderr).toContain('not authenticated');

    const crossActor = new ControlClient(dir, { credential: 'session-b' });
    await expect(submit(crossActor, 'k2')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    const crossRecipient = new ControlClient(dir, { credential: 'session-a' });
    await expect(submit(crossRecipient, 'k3', 'run-a', 'session-b')).rejects.toMatchObject({ code: 'forbidden' });
    expect(commandCount()).toBe(0);

    const { command } = await submit(new ControlClient(dir, { credential: 'session-master' }), 'k4');
    reserveCommand(dir);
    markSendStarted(dir, command.command_id);
    await expect(crossActor.acknowledge(command.command_id, 'accepted')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(new ControlClient(dir).acknowledge(command.command_id, 'accepted')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('applies worker lifecycle requests only for the caller\'s own session and run (task 229)', async () => {
    const workerA = new ControlClient(dir, { credential: 'session-a' });
    const phase = { op: 'progress', run_id: 'run-a', agent_id: 'worker-a', event: 'phase_started', phase: 'explore' } as const;
    await expect(workerA.lifecycle(phase)).resolves.toMatchObject({ message: 'progress event accepted: phase_started run=run-a agent=worker-a' });
    const lifecycleEvents = () => withEventDb(dir, (db) => db.prepare("SELECT COUNT(*) AS n FROM events WHERE event = 'phase_started'").get() as { n: number }).n;
    expect(lifecycleEvents()).toBe(1);

    // The self-asserted --agent-id is no longer enough: the credential must own the run.
    await expect(workerA.lifecycle({ ...phase, run_id: 'run-b', agent_id: 'worker-b' })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(workerA.lifecycle({ ...phase, run_id: 'run-b' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(new ControlClient(dir, { credential: 'session-master' }).lifecycle(phase)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(new ControlClient(dir, { credential: 'forged' }).lifecycle(phase)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(new ControlClient(dir).lifecycle(phase)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(workerA.lifecycle({ op: 'report-for-duty', agent_id: 'worker-a', session_token: 'session-b' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(lifecycleEvents()).toBe(1);

    // Malformed requests and rejected transitions are reported, not applied.
    await expect(workerA.lifecycle({ op: 'nope' } as never)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(workerA.lifecycle({ ...phase, event: 'bogus' })).rejects.toMatchObject({ code: 'conflict', message: 'Unsupported event: bogus' });

    // The input-request wait loop runs over the same API.
    const asked = await workerA.lifecycle({ op: 'input-request', run_id: 'run-a', agent_id: 'worker-a', question: 'which way?' });
    expect(asked).toMatchObject({ active: true, request_id: expect.any(String) });
    await expect(workerA.lifecycle({ op: 'input-poll', run_id: 'run-a', agent_id: 'worker-a', request_id: asked.request_id!, request_seq: asked.request_seq! }))
      .resolves.toMatchObject({ response: null, active: true });
  });

  it('serves a run\'s reviews and the memory wake-up to readers without state write access (task 230)', async () => {
    const reader = new ControlClient(dir);
    await expect(reader.reviews('run-a')).resolves.toEqual({ reviews: [] });
    for (const findings of ['first pass', 'second pass']) {
      appendSequencedEvent(dir, {
        ts: new Date().toISOString(), event: 'review_submitted', actor_type: 'agent', actor_id: 'worker-a',
        run_id: 'run-a', agent_id: 'worker-a', payload: { outcome: 'findings', findings },
      });
    }
    const { reviews } = await reader.reviews('run-a');
    expect(reviews).toHaveLength(1);
    expect(reviews[0].payload).toMatchObject({ outcome: 'findings', findings: 'second pass' });
    await expect(reader.reviews('run-b')).resolves.toEqual({ reviews: [] });
    // A worker session reads only its own run's reviews; the master reads any (task 231).
    await expect(new ControlClient(dir, { credential: 'session-a' }).reviews('run-a')).resolves.toMatchObject({ reviews: [expect.anything()] });
    await expect(new ControlClient(dir, { credential: 'session-a' }).reviews('run-b')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    await expect(new ControlClient(dir, { credential: 'session-master' }).reviews('run-b')).resolves.toEqual({ reviews: [] });
    // A session without a run (a scout, or a worker recorded without one) reads no run's reviews.
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'scout-1', provider: 'claude', role: 'scout', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    withEventDbTransaction(dir, (db) => db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, credential_hash)
      VALUES ('session-scout', NULL, 'scout-1', 'claude', 'running', '2026-01-01', '2026-01-01', ?),
        ('session-runless', NULL, 'worker-c', 'claude', 'running', '2026-01-01', '2026-01-01', ?)`).run(credentialHash('session-scout'), credentialHash('session-runless')));
    await expect(new ControlClient(dir, { credential: 'session-scout' }).reviews('run-a')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(new ControlClient(dir, { credential: 'session-runless' }).reviews('run-a')).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
    await expect(new ControlClient(dir, { credential: 'forged' }).reviews('run-a')).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(rawGet({ authorization: `Bearer ${readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8').trim()}`, 'x-orc-protocol': '1' }, '/v1/runs/%E0/reviews'))
      .resolves.toMatchObject({ status: 400, body: { error: { code: 'bad_request' } } });

    await expect(reader.memoryWakeUp()).resolves.toEqual({ initialized: false, text: '' });
    storeDrawer(dir, { wing: 'orch', hall: 'facts', room: 'build', content: 'run npm run build after changes', importance: 9 });
    closeMemoryDb(dir);
    await expect(reader.memoryWakeUp({ wing: 'orch', budget: 100 })).resolves.toEqual({
      initialized: true, text: expect.stringContaining('run npm run build after changes'),
    });
    await expect(reader.memoryWakeUp({ wing: 'elsewhere' })).resolves.toEqual({ initialized: true, text: '' });
    await expect(reader.memoryWakeUp({ budget: 0 })).rejects.toMatchObject({ code: 'bad_request' });
    // The bearer token alone reads nothing: a reader is a session or holds the operator token.
    rmSync(join(dir, 'operator.token'));
    await expect(reader.reviews('run-a')).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
    await expect(reader.memoryWakeUp()).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
  });

  it('answers a worker\'s stop check for its own run and refuses other callers (stop-hook run guard)', async () => {
    appendSequencedEvent(dir, {
      ts: new Date().toISOString(), event: 'phase_started', actor_type: 'agent', actor_id: 'worker-a',
      run_id: 'run-a', task_ref: 'orch/task-a', agent_id: 'worker-a', phase: 'implement',
    }, { lockStrategy: 'none' });
    const blocked = await new ControlClient(dir, { credential: 'session-a' }).stopCheck(false);
    expect(blocked).toEqual({ allow: false, reason: expect.stringContaining('Run run-a (phase implement) is not finished.') });
    const recorded = readEventBatch(join(dir, 'events.db'), 0, 100).map((row) => row.event as { event: string; run_id?: string; payload?: unknown })
      .filter((event) => event.event === 'stop_blocked');
    expect(recorded).toEqual([expect.objectContaining({ run_id: 'run-a', payload: { phase: 'implement', count: 1, stop_hook_active: false, session_id: 'session-a', generation: 0 } })]);

    await expect(new ControlClient(dir, { credential: 'session-master' }).stopCheck(false)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    // A client without a session acts as the operator, which owns no run.
    await expect(new ControlClient(dir).stopCheck(false)).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // The hook itself, as Claude runs it: block output on stdout, exit 0.
    const child = exec(process.execPath, ['cli/orc.ts', 'stop-check'], {
      cwd: repoRoot, encoding: 'utf8',
      env: { ...process.env, ORC_STATE_DIR: dir, ORC_SESSION_SECRET: 'session-b', ORC_MASTER_SECRET: '', ORC_CONTROL_SOCKET: server.endpoint.path },
    });
    child.child.stdin!.end('{"stop_hook_active":true}');
    const { stdout } = await child;
    expect(JSON.parse(stdout)).toEqual({ decision: 'block', reason: expect.stringContaining('Run run-b (phase unknown) is not finished.') });
  });

  it('keeps whole-project reads and terminals to the master and the operator', async () => {
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
      { agent_id: 'worker-a', provider: 'claude', role: 'worker', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    const worker = new ControlClient(dir, { credential: 'session-a' });
    const forbidden = { code: 'forbidden', status: 403 };
    await expect(worker.snapshot()).rejects.toMatchObject(forbidden);
    await expect(worker.status()).rejects.toMatchObject(forbidden);
    await expect(worker.events(0)).rejects.toMatchObject(forbidden);
    await expect(take(worker.subscribe(0), 1)).rejects.toMatchObject(forbidden);
    await expect(worker.openTerminal('shell', 'run-a')).rejects.toMatchObject(forbidden);
    await expect(worker.openTerminal('provider', 'run-b')).rejects.toMatchObject(forbidden);
    await expect(worker.openAgentTerminal('master')).rejects.toMatchObject(forbidden);
    await expect(worker.openAgentTerminal('worker-a')).rejects.toMatchObject(forbidden);
    await expect(take(worker.streamTerminal('term-1'), 1)).rejects.toMatchObject(forbidden);
    await expect(worker.sessions()).rejects.toMatchObject(forbidden);
    await expect(worker.acquireTerminal('term-1', 'worker-a')).rejects.toMatchObject(forbidden);
    // The bearer token alone, as any process that can read the state directory holds it, opens nothing.
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    expect((await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}` }, '/v1/terminals/term-1/stream')).status).toBe(401);
    expect((await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}` }, '/v1/sessions')).status).toBe(401);
    await expect(new ControlClient(dir, { credential: 'session-master' }).snapshot()).resolves.toMatchObject({ runs: expect.any(Array) });
    // Taking a terminal from its writer is the operator's alone.
    await expect(new ControlClient(dir, { credential: 'session-master' }).acquireTerminal('term-1', 'master', { takeover: true })).rejects.toMatchObject(forbidden);
    await expect(new ControlClient(dir).events(0)).resolves.toMatchObject({ events: expect.any(Array) });
  });

  it('reports the running code and schema over GET /v1/health to an operator, a worker session and the master', async () => {
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({ version: '1', agents: [
      { agent_id: 'master', provider: 'codex', role: 'master', capabilities: [], status: 'idle', registered_at: '2026-01-01T00:00:00.000Z' },
      { agent_id: 'worker-a', provider: 'claude', role: 'worker', capabilities: [], status: 'running', registered_at: '2026-01-01T00:00:00.000Z' },
    ] }));
    const version = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
    const operator = await new ControlClient(dir).health();
    expect(operator).toEqual({
      features: ['session_output_tail_v1', 'terminal_modes_v1', 'terminal_paste_v1', 'terminal_snapshot_sequence_v1'],
      version, protocol_version: CONTROL_PROTOCOL_VERSION, protocol_versions: [1, CONTROL_PROTOCOL_VERSION], schema_version: RUNTIME_SCHEMA_VERSION,
      schemas: { events: RUNTIME_SCHEMA, runtime: PROJECT_TASK_SCHEMA },
      started_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), code_root: ORC_PACKAGE_ROOT, code_mtime: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      build_id: readBuildId(ORC_PACKAGE_ROOT),
    });
    // The control endpoint records the same schema range for a CLI that checks it before migrating.
    expect(JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).schemas).toEqual(operator.schemas);
    expect(await new ControlClient(dir, { credential: 'session-a' }).health()).toEqual(operator);
    expect(await new ControlClient(dir, { credential: 'session-master' }).health()).toEqual(operator);
    expect((await rawGet({ 'x-orc-protocol': '1' }, '/v1/health')).status).toBe(401);
    // Health needs no protocol header (any value is ignored), so a client of another version can read the range.
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    for (const header of [{}, { 'x-orc-protocol': '99' }]) {
      const bare = await rawGet({ authorization: `Bearer ${token}`, ...header }, '/v1/health') as { status: number; body: { ok: boolean; result?: unknown } };
      expect(bare.status).toBe(200);
      expect(bare.body.result).toMatchObject({ protocol_versions: [1, CONTROL_PROTOCOL_VERSION] });
    }
  });

  it('connects to the descriptor socket unless socketPath is passed; ORC_CONTROL_SOCKET is ignored', async () => {
    const bogus = join(dir, 'elsewhere.sock');
    vi.stubEnv('ORC_CONTROL_SOCKET', bogus);
    try {
      expect(await new ControlClient(dir).health()).toMatchObject({ protocol_version: CONTROL_PROTOCOL_VERSION });
      await expect(new ControlClient(dir, { socketPath: bogus }).health()).rejects.toMatchObject({ code: 'unavailable' });
      // The CLI hands a worker's socket over explicitly.
      expect(controlSocketFromEnv()).toBe(bogus);
      expect(controlSocketFromEnv({ ORC_CONTROL_SOCKET: ' ' })).toBeNull();
      vi.stubEnv('ORC_CONTROL_SOCKET', server.endpoint.path);
      expect(await new ControlClient(dir, { socketPath: controlSocketFromEnv() }).health()).toMatchObject({ protocol_version: CONTROL_PROTOCOL_VERSION });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('serves the status view over GET /v1/status with a cursor and a bounded recent-event count', async () => {
    heartbeats(30);
    const master = new ControlClient(dir, { credential: 'session-master' });
    const status = await master.status();
    expect(status.recentEvents).toHaveLength(20);
    expect(status.cursor).toBe((await master.snapshot()).cursor);
    expect(status.claims.active.map((run) => run.run_id).sort()).toEqual(['run-a', 'run-b']);
    expect((await master.status({ events: 0 })).recentEvents).toEqual([]);
    expect((await master.status({ events: 5 })).recentEvents).toHaveLength(5);
    await expect(master.status({ events: 201 })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(master.status({ events: -1 })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    // `orc status --json` prints buildStatus(): the API returns an equal object apart from the cursor.
    // Both are built at one frozen instant (the server runs in this process): ages computed from the clock
    // must not differ because the two builds fell on either side of a second boundary.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const { cursor: _a, ...apiRest } = (await master.status()) as unknown as Record<string, unknown>;
      const { cursor: _c, ...localRest } = JSON.parse(JSON.stringify(buildStatus(dir))) as Record<string, unknown>;
      expect(apiRest).toEqual(localRest);
    } finally {
      vi.useRealTimers();
    }
    const refused = await cli('cli/status.ts', '--json', '--events=201');
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--events must be an integer from 0 to 200');
  });

  it('resumes after the snapshot cursor across a disconnect and a daemon restart without gaps', async () => {
    const master = new ControlClient(dir, { credential: 'session-master' });
    const reader = new ControlClient(dir);
    const { cursor } = await reader.snapshot();
    const seen: EventRow[] = [];

    const first = reader.subscribe(cursor);
    const firstBatch = take(first, 2);
    await submit(master, 'r1');
    await submit(master, 'r2');
    seen.push(...await firstBatch);

    // Events written while no subscriber is connected, then a new daemon token.
    await submit(master, 'r3');
    await server.close();
    server = await startControlServer(dir, { pollMs: 20 });
    await submit(master, 'r4');

    seen.push(...await take(reader.subscribe(seen.at(-1)!.seq), 2));
    const expected = withEventDb(dir, (db) => (db.prepare('SELECT seq FROM events WHERE seq > ? ORDER BY seq').all(cursor) as Array<{ seq: number }>).map((r) => r.seq));
    expect(seen.map((row) => row.seq)).toEqual(expected);
    expect(seen.map((row) => (row.event as { event: string }).event)).toEqual(Array(4).fill('command_queued'));
  });

  it('serves orc runs through the control API with the same rows as the direct path', async () => {
    const direct = JSON.parse((await cli('cli/runs.ts', '--json')).stdout) as { runs: Array<Record<string, unknown>> };
    const viaControl = JSON.parse((await cli('cli/runs.ts', '--json', '--via-control')).stdout) as { runs: Array<Record<string, unknown>> };
    const stable = (runs: Array<Record<string, unknown>>) => runs.map(({ age_seconds: _a, idle_seconds: _i, ...rest }) => rest);
    expect(viaControl.runs).toHaveLength(2);
    expect(stable(viaControl.runs)).toEqual(stable(direct.runs));
    const stalledVia = JSON.parse((await cli('cli/runs.ts', '--json', '--via-control', '--state=stalled', '--stale-after-ms=0')).stdout) as { runs: Array<Record<string, unknown>> };
    const stalledDirect = JSON.parse((await cli('cli/runs.ts', '--json', '--state=stalled', '--stale-after-ms=0')).stdout) as { runs: Array<Record<string, unknown>> };
    expect(stable(stalledVia.runs)).toEqual(stable(stalledDirect.runs));
    await expect(new ControlClient(dir).runs({ state: 'waiting_input' })).resolves.toEqual({ runs: [] });
  });

  it('refuses a bad state on GET /v1/runs and a worker session reading every run', async () => {
    await expect(new ControlClient(dir, { credential: 'session-master' }).runs({ state: 'done' as never }))
      .rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(new ControlClient(dir, { credential: 'session-master' }).runs({ stale_after_ms: 99999999999999999999 }))
      .rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(new ControlClient(dir, { credential: 'session-a' }).runs()).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a second daemon on a live socket and removes its endpoint on close', async () => {
    await expect(startControlServer(dir, { socketPath: server.endpoint.path })).rejects.toThrow('already in use');
    await server.close();
    expect(existsSync(join(dir, CONTROL_ENDPOINT_FILE))).toBe(false);
    await expect(new ControlClient(dir).snapshot()).rejects.toBeInstanceOf(ControlError);
    const direct = await cli('cli/runs.ts', '--json');
    expect(JSON.parse(direct.stdout).runs).toHaveLength(2);
    expect((await cli('cli/runs.ts', '--via-control')).stderr).toContain('not running');
    server = await startControlServer(dir, { pollMs: 20 });
  });

  it('pages events with a bounded limit and validates cursors', async () => {
    const client = new ControlClient(dir);
    const { cursor } = await client.snapshot();
    heartbeats(5);
    const first = await client.events(cursor, 3);
    expect(first.events.map((row) => row.seq)).toEqual([cursor + 1, cursor + 2, cursor + 3]);
    expect(first.cursor).toBe(cursor + 3);
    const rest = await client.events(first.cursor, 100);
    expect(rest.events).toHaveLength(2);
    expect((await client.events(rest.cursor)).cursor).toBe(rest.cursor);
    await expect(client.events(0, 1001)).rejects.toMatchObject({ code: 'bad_request' });
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    const negative = await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}`, ...operator() }, '/v1/events?after=-1');
    expect(negative.body.error?.code).toBe('bad_request');
  });

  it('filters events by run, agent and event type', async () => {
    const client = new ControlClient(dir);
    const { cursor } = await client.snapshot();
    heartbeats(2);
    appendSequencedEvent(dir, {
      ts: new Date().toISOString(), event: 'heartbeat', actor_type: 'agent', actor_id: 'worker-b',
      run_id: 'run-b', task_ref: 'orch/task-b', agent_id: 'worker-b', payload: {},
    });
    appendSequencedEvent(dir, {
      ts: new Date().toISOString(), event: 'run_started', actor_type: 'agent', actor_id: 'worker-b',
      run_id: 'run-b', task_ref: 'orch/task-b', agent_id: 'worker-b', payload: {},
    });
    const runIds = (rows: EventRow[]) => rows.map((row) => (row.event as { run_id?: string }).run_id);
    expect(runIds((await client.events(cursor, 100, { runId: 'run-a' })).events)).toEqual(['run-a', 'run-a']);
    expect(runIds((await client.events(cursor, 100, { runId: 'run-b' })).events)).toEqual(['run-b', 'run-b']);
    expect((await client.events(cursor, 100, { runId: 'run-b', eventType: 'run_started' })).events).toHaveLength(1);
    expect((await client.events(cursor, 100, { agentId: 'worker-a' })).events).toHaveLength(2);
    expect((await client.events(cursor, 100, { runId: 'run-a', agentId: 'worker-b' })).events).toEqual([]);
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    const empty = await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}`, ...operator() }, '/v1/events?run_id=');
    expect(empty.body.error?.code).toBe('bad_request');
  });

  it('serves one run\'s detail over GET /v1/runs/<run_id> and 404s an unknown id', async () => {
    const client = new ControlClient(dir);
    const { run } = await client.run('run-a');
    expect(run).toMatchObject({ run_id: 'run-a', task_ref: 'orch/task-a', agent_id: 'worker-a', state: 'in_progress',
      worktree_path: null, session: { session_id: 'session-a', agent_id: 'worker-a', run_id: 'run-a' } });
    expect(run).toHaveProperty('task_title');
    await expect(client.run('run-missing')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(new ControlClient(dir, { credential: 'session-a' }).run('run-a')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('lists tasks by status and as a summary without body_markdown, and lists a task\'s revisions', async () => {
    const master = new ControlClient(dir, { credential: 'secret-master' });
    initProjectTaskStore(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash('secret-master'), 'session-master');
    });
    await master.createTask({ feature: 'app', title: 'Listed task', body_markdown: '# Listed task\n\nBody.\n' });
    await master.reviseTask('app/listed-task', 1, { priority: 'high' });
    const summary = (await master.listTasks({ fields: 'summary' })).tasks;
    expect(summary.map((task) => task.ref)).toEqual(['app/listed-task']);
    expect(summary[0]).not.toHaveProperty('body_markdown');
    expect(summary[0]).toMatchObject({ content_hash: expect.any(String), spec_revision: 2 });
    expect((await master.listTasks()).tasks[0]).toHaveProperty('body_markdown');
    expect((await master.listTasks({ status: 'todo' })).tasks).toHaveLength(1);
    expect((await master.listTasks({ status: 'done' })).tasks).toEqual([]);
    await expect(master.listTasks({ status: 'bogus' })).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    const { revisions } = await master.taskRevisions('app/listed-task');
    expect(revisions.map((revision) => revision.revision)).toEqual([1, 2]);
    expect(revisions[0]).not.toHaveProperty('bodyMarkdown');
    await expect(master.taskRevisions('app/missing')).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('streams more than one read batch in order and sends heartbeats', async () => {
    await server.close();
    server = await startControlServer(dir, { pollMs: 20, heartbeatMs: 20 });
    const client = new ControlClient(dir);
    const { cursor } = await client.snapshot();
    heartbeats(650);
    const rows = await take(client.subscribe(cursor), 650);
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 650 }, (_, i) => cursor + i + 1));

    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    const frames = await new Promise<string[]>((resolve, reject) => {
      const req = request({ socketPath: server.endpoint.path, path: `/v1/events/stream?after=${cursor + 650}`, headers: { 'x-orc-protocol': '1', authorization: `Bearer ${token}`, ...operator() } }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8');
          const lines = text.split('\n').filter(Boolean);
          if (lines.length >= 2) { req.destroy(); resolve(lines); }
        });
      });
      req.on('error', (error) => { if (!req.destroyed) reject(error); });
      req.end();
    });
    expect(frames.map((line) => JSON.parse(line) as { type: string; cursor: number })).toEqual([
      { type: 'heartbeat', cursor: cursor + 650 }, { type: 'heartbeat', cursor: cursor + 650 },
    ]);
  });

  it('fails a stalled event stream with unavailable and ends one the daemon closes', async () => {
    await server.close();
    server = await startControlServer(dir, { pollMs: 20, heartbeatMs: 60_000 });
    // Only the opening heartbeat arrives, so the idle timeout is what ends the wait.
    await expect(take(new ControlClient(dir, { streamIdleMs: 150 }).subscribe(0), 1_000_000))
      .rejects.toMatchObject({ code: 'unavailable' });

    const stream = new ControlClient(dir, { streamIdleMs: 3_000 }).subscribe(Number.MAX_SAFE_INTEGER);
    const ended = take(stream, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await server.close();
    await expect(ended).resolves.toEqual([]);
    server = await startControlServer(dir, { pollMs: 20 });
  });

  it('gives a ControlError, not SyntaxError, for a non-JSON error body on stream open', async () => {
    const socket = join(dir, 'fake.sock');
    const fake = createServer((_req, res) => { res.writeHead(502); res.end('<html>bad gateway</html>'); });
    await new Promise<void>((resolve) => fake.listen(socket, resolve));
    try {
      await expect(take(new ControlClient(dir, { socketPath: socket }).subscribe(0), 1)).rejects.toBeInstanceOf(ControlError);
    } finally {
      await new Promise((resolve) => fake.close(resolve));
    }
  });

  it('rejects derived legacy credentials and maps unknown commands to not_found', async () => {
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at)
        VALUES ('legacy-0123456789abcdef01234567', NULL, 'auditor', 'codex', 'running', '2026-01-01', '2026-01-01')`).run();
    });
    await expect(submit(new ControlClient(dir, { credential: 'legacy-0123456789abcdef01234567' }), 'l1'))
      .rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(new ControlClient(dir, { credential: 'session-a' }).acknowledge('cmd-missing', 'accepted'))
      .rejects.toMatchObject({ code: 'not_found', status: 404 });
    const snapshot = await new ControlClient(dir).snapshot();
    expect(snapshot.sessions.find((row) => row.agent_id === 'worker-a')).toEqual({ session_id: 'session-a', agent_id: 'worker-a', run_id: 'run-a', state: 'running', transport: null, state_reason: null });
  });

  it('reports a crashed daemon with a stale descriptor as not running', async () => {
    const descriptor = readFileSync(join(dir, CONTROL_ENDPOINT_FILE), 'utf8');
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8');
    await server.close();
    writeFileSync(join(dir, CONTROL_ENDPOINT_FILE), descriptor);
    writeFileSync(join(dir, CONTROL_TOKEN_FILE), token);
    await expect(new ControlClient(dir).snapshot()).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('stale endpoint') });
    const iterator = new ControlClient(dir).subscribe(0);
    await expect(iterator.next()).rejects.toMatchObject({ code: 'unavailable' });
    server = await startControlServer(dir, { pollMs: 20 });
  });

  it('falls back to a private per-user directory for long state paths', () => {
    const path = defaultSocketPath(join(dir, 'x'.repeat(120)));
    expect(Buffer.byteLength(path)).toBeLessThanOrEqual(104);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(defaultSocketPath(join(dir, 'x'.repeat(120)))).toBe(path);
  });

  it.each(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EINVAL'])('keeps persistent state and serves clients and workers when its filesystem rejects sockets (%s)', async (code) => {
    await server.close();
    const listen = vi.spyOn(NetServer.prototype, 'listen').mockImplementationOnce(function (this: NetServer) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('shared filesystem cannot bind sockets'), { code })));
      return this;
    });
    try {
      server = await startControlServer(dir);
      expect(listen).toHaveBeenCalledTimes(2);
      expect(server.endpoint.path).toBe(localSocketPath(dir));
      expect(server.endpoint.path).not.toBe(defaultSocketPath(dir));
      expect(statSync(server.endpoint.path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(join(dir, CONTROL_ENDPOINT_FILE), 'utf8'))).toMatchObject({ path: server.endpoint.path });
      expect(existsSync(join(dir, 'events.db'))).toBe(true);
      expect(await new ControlClient(dir).health()).toMatchObject({ protocol_version: CONTROL_PROTOCOL_VERSION });
      const worker = normalizeWorkerEnv({}, null, { id: 'project', stateDir: dir });
      expect(worker.ORC_CONTROL_SOCKET).toBe(server.endpoint.path);
      expect(await new ControlClient(dir, { socketPath: worker.ORC_CONTROL_SOCKET }).health()).toMatchObject({ protocol_version: CONTROL_PROTOCOL_VERSION });
      await server.close();
      expect(existsSync(server.endpoint.path)).toBe(false);
      expect(existsSync(join(dir, CONTROL_ENDPOINT_FILE))).toBe(false);
    } finally {
      listen.mockRestore();
    }
  });

  it('closes the shared socket and falls back when chmod returns EINVAL after bind succeeds', async () => {
    await server.close();
    const preferred = defaultSocketPath(dir);
    const chmod = vi.mocked(chmodSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(`EINVAL: invalid argument, chmod '${preferred}'`), { code: 'EINVAL' });
    });
    try {
      server = await startControlServer(dir);
      expect(server.endpoint.path).toBe(localSocketPath(dir));
      expect(existsSync(preferred)).toBe(false);
      expect(statSync(server.endpoint.path).mode & 0o777).toBe(0o600);
      expect(await new ControlClient(dir).health()).toMatchObject({ protocol_version: CONTROL_PROTOCOL_VERSION });
    } finally {
      chmod.mockReset();
    }
  });

  it('leaves no socket or descriptor when permissions fail on the local fallback too', async () => {
    await server.close();
    const failure = () => { throw Object.assign(new Error('chmod failed'), { code: 'EINVAL' }); };
    const chmod = vi.mocked(chmodSync).mockImplementationOnce(failure).mockImplementationOnce(failure);
    try {
      await expect(startControlServer(dir)).rejects.toMatchObject({ code: 'EINVAL' });
      expect(existsSync(defaultSocketPath(dir))).toBe(false);
      expect(existsSync(localSocketPath(dir))).toBe(false);
      expect(existsSync(join(dir, CONTROL_ENDPOINT_FILE))).toBe(false);
      expect(existsSync(join(dir, CONTROL_TOKEN_FILE))).toBe(false);
    } finally {
      chmod.mockReset();
    }
  });

  it.each(['EACCES', 'EADDRINUSE'])('does not relocate a socket after %s', async (code) => {
    await server.close();
    const listen = vi.spyOn(NetServer.prototype, 'listen').mockImplementationOnce(function (this: NetServer) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('bind failed'), { code })));
      return this;
    });
    try {
      await expect(startControlServer(dir)).rejects.toMatchObject({ code });
      expect(listen).toHaveBeenCalledTimes(1);
      expect(existsSync(join(dir, CONTROL_ENDPOINT_FILE))).toBe(false);
    } finally {
      listen.mockRestore();
    }
  });

  it('does not relocate an explicitly requested socket', async () => {
    await server.close();
    const listen = vi.spyOn(NetServer.prototype, 'listen').mockImplementationOnce(function (this: NetServer) {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('bind failed'), { code: 'ENOTSUP' })));
      return this;
    });
    try {
      await expect(startControlServer(dir, { socketPath: defaultSocketPath(dir) })).rejects.toMatchObject({ code: 'ENOTSUP' });
      expect(listen).toHaveBeenCalledTimes(1);
    } finally {
      listen.mockRestore();
    }
  });
});

describe('session output-tail extension', () => {
  it('advertises support and permits operators and masters, including unavailable sources', async () => {
    const operator = new ControlClient(dir);
    expect((await operator.health()).features).toContain('session_output_tail_v1');
    mkdirSync(join(dir, 'pty-logs'), { recursive: true });
    writeFileSync(join(dir, 'pty-logs', 'worker-a.log'), 'earlier session\ncurrent output');
    expect(await operator.outputTail('session-a', { maxBytes: 6 })).toMatchObject({
      availability: 'unavailable',
    });
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET transport = 'app-server' WHERE session_id = 'session-a'").run());
    expect(await operator.outputTail('session-a', { maxBytes: 6 })).toMatchObject({
      availability: 'available', source_scope: 'agent', text: 'output', truncated: true,
    });
    const master = new ControlClient(dir, { credential: 'session-master' });
    expect((await master.outputTail('session-b')).availability).toBe('unavailable');
    await expect(master.outputTail('vanished')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses workers, wrong-project credentials, traversal and path parameters', async () => {
    await expect(new ControlClient(dir, { credential: 'session-a' }).outputTail('session-master'))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(new ControlClient(dir, { credential: 'other-project-secret' }).outputTail('session-a'))
      .rejects.toMatchObject({ code: 'unauthenticated' });
    const token = readFileSync(join(dir, CONTROL_TOKEN_FILE), 'utf8').trim();
    expect((await rawGet({ 'x-orc-protocol': '1' }, '/v1/sessions/session-a/output-tail')).status).toBe(401);
    expect((await rawGet({ 'x-orc-protocol': '1', authorization: `Bearer ${token}`, [OPERATOR_HEADER]: readFileSync(join(dir, OPERATOR_TOKEN_FILE), 'utf8').trim() },
      '/v1/sessions/session-a/output-tail?path=%2Fetc%2Fpasswd')).status).toBe(400);
    await expect(new ControlClient(dir).outputTail('../operator.token')).rejects.toMatchObject({ code: 'not_found' });
    await expect(new ControlClient(dir).outputTail('session-a', { maxBytes: 262145 })).rejects.toMatchObject({ code: 'bad_request' });
  });
});
