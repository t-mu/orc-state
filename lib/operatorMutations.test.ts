import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { cleanupTempStateDir, createTempStateDir, seedProjectTasks, seedState } from '../test-fixtures/stateHelpers.ts';
import { closeAllDatabases, initEventsDb, queryEvents, withEventDbTransaction } from './eventLog.ts';
import { setRunInputState } from './claimStateManager.ts';
import { bridgeInputRequest } from './messageBridge.ts';
import { commitClaims } from './runStore.ts';
import { ControlClient } from './controlClient.ts';
import { startControlServer, type ControlServer } from './controlServer.ts';
import { submitOperatorMutation } from './operatorDispatch.ts';
import { COORDINATOR_REQUIRED, submitProjectWrite } from './projectWriteDispatch.ts';
import { ControlError } from './controlProtocol.ts';
import { applyOperatorMutation, authorizeOperator, parseOperatorRequest } from './operatorMutations.ts';
import { readAgents, readBacklog, readClaims } from './stateReader.ts';
import { invokeTool } from '../mcp/server.ts';
import { credentialHash } from './sessionCredentials.ts';
import { PROJECT_DESCRIPTOR, ProjectRegistry } from './projectRegistry.ts';
import type { Claim } from '../types/claims.ts';
import { startFakeCoordinator } from '../test-fixtures/fakeCoordinator.ts';
import { closeMemoryDb, listDrawers } from './memoryStore.ts';

let dir: string;
/** A test state directory stands in for the registered project the CLI would refuse to run without. */
const inProject = () => {};

const task = (ref: string, status: string) => ({ ref, title: ref, status, task_type: 'implementation', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' });
const agent = (agent_id: string, role: string) => ({ agent_id, provider: 'claude', role, status: 'running', capabilities: [], registered_at: '2026-01-01T00:00:00.000Z' });

function claim(runId: string, taskRef: string): Claim {
  return {
    run_id: runId, task_ref: taskRef, agent_id: 'worker-a', state: 'in_progress',
    claimed_at: '2026-01-01T00:00:00.000Z', started_at: '2026-01-01T00:00:01.000Z', lease_expires_at: '2099-01-01T00:00:00.000Z',
  };
}

const status = (ref: string) => readBacklog(dir).features.flatMap((feature) => feature.tasks).find((entry) => entry.ref === ref)?.status;

beforeEach(() => {
  dir = createTempStateDir('orch-operator-');
  seedState(dir, {
    tasks: [task('orch/active', 'in_progress'), task('orch/blocked', 'blocked'), task('orch/todo', 'todo')],
    agents: [agent('master', 'master'), agent('worker-a', 'worker')],
    claims: [claim('run-a', 'orch/active')],
  });
  initEventsDb(dir);
  commitClaims(dir, { version: '1', claims: [claim('run-a', 'orch/active')] });
  withEventDbTransaction(dir, (db) => {
    db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, credential_hash)
      VALUES ('session-master', NULL, 'master', 'claude', 'running', '2026-01-01', '2026-01-01', ?),
        ('session-a', 'run-a', 'worker-a', 'claude', 'running', '2026-01-01', '2026-01-01', ?)`).run(credentialHash('session-master'), credentialHash('session-a'));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  closeAllDatabases();
  closeMemoryDb(dir);
  cleanupTempStateDir(dir);
});

describe('parseOperatorRequest (task 232)', () => {
  it('accepts each op with its own fields and rejects anything else', () => {
    expect(parseOperatorRequest({ op: 'reset-task', task_ref: 'orch/active' })).toMatchObject({ op: 'reset-task' });
    expect(parseOperatorRequest({ op: 'respond-input', run_id: 'r', agent_id: 'a', response: 'yes', record_memory: true })).toMatchObject({ op: 'respond-input' });
    for (const body of [
      { op: 'drop-tables', task_ref: 'x' },
      { op: 'reset-task', task_ref: 'x', status: 'done' },
      { op: 'cancel-task', task_ref: 'x', actor_id: 'Not Valid' },
    ]) {
      expect(() => parseOperatorRequest(body), JSON.stringify(body)).toThrow(expect.objectContaining({ code: 'bad_request' }));
    }
  });
});

describe('project configuration through MCP', () => {
  it('reads and writes project settings with CLI validation and master authorization', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    vi.stubEnv('ORC_DATA_HOME', join(dir, 'registry'));
    const registry = new ProjectRegistry();
    try {
      const project = registry.add(repo);
      registry.setSetting('worker_pool.max_workers', 1);
      const options = { requireProject: inProject, projectId: () => project.id, credential: 'session-master' };
      expect(invokeTool(dir, 'get_project_config', {}, options)).toMatchObject({ 'worker_pool.max_workers': 1 });
      expect(invokeTool(dir, 'set_project_config', { key: 'worker_pool.max_workers', value: 4 }, options))
        .toMatchObject({ key: 'worker_pool.max_workers', value: 4, scope: project.id });
      await invokeTool(dir, 'set_project_config', { key: 'worker_pool.provider', value: 'claude' }, options);
      expect(registry.settings(project.id)).toMatchObject({ 'worker_pool.max_workers': 4, 'worker_pool.provider': 'claude' });
      expect(registry.settings()).toEqual({ 'worker_pool.max_workers': 1 });
      expect(invokeTool(dir, 'get_project_config', { key: 'worker_pool.provider' }, options)).toEqual({ key: 'worker_pool.provider', value: 'claude' });
      expect(() => invokeTool(dir, 'set_project_config', { key: 'worker_pool.max_workers', value: -1 }, options)).toThrow('non-negative integer');
      expect(() => invokeTool(dir, 'set_project_config', { key: 'unsupported', value: 1 }, options)).toThrow();
      for (const credential of [null, 'session-a']) {
        expect(() => invokeTool(dir, 'set_project_config', { key: 'worker_pool.max_workers', value: 8 }, { ...options, credential })).toThrow();
      }
      expect(registry.settings(project.id)['worker_pool.max_workers']).toBe(4);
    } finally {
      registry.close();
      vi.unstubAllEnvs();
    }
  });
});

describe('authorizeOperator (task 232)', () => {
  const reset = { op: 'reset-task', task_ref: 'orch/active' } as const;
  const operator = { credential: null, operator: true };

  it('an operator states its intent and acts as human, or as a registered agent it names', () => {
    expect(authorizeOperator(dir, operator, reset)).toEqual({ actorId: 'human' });
    expect(authorizeOperator(dir, operator, { ...reset, actor_id: 'master' })).toEqual({ actorId: 'master' });
    expect(() => authorizeOperator(dir, operator, { ...reset, actor_id: 'ghost' })).toThrow(expect.objectContaining({ code: 'bad_request' }));
    // Without a session or operator intent nothing is applied.
    expect(() => authorizeOperator(dir, { credential: null, operator: false }, reset)).toThrow(expect.objectContaining({ code: 'unauthenticated' }));
    // The operator may answer a worker, as human; a worker session may not.
    const answer = { op: 'respond-input', run_id: 'run-a', agent_id: 'worker-a', response: 'yes' } as const;
    expect(authorizeOperator(dir, operator, answer)).toEqual({ actorId: 'human' });
    expect(() => authorizeOperator(dir, { credential: 'session-a', operator: false }, answer)).toThrow(expect.objectContaining({ code: 'forbidden' }));
  });

  it('a session must be the master\'s, and acts only as the master', () => {
    const as = (credential: string) => ({ credential, operator: false });
    expect(authorizeOperator(dir, as('session-master'), reset)).toEqual({ actorId: 'master' });
    // A named actor is ignored: the master session is always recorded as itself.
    expect(authorizeOperator(dir, as('session-master'), { ...reset, actor_id: 'worker-a' })).toEqual({ actorId: 'master' });
    // A worker session is refused even when it also claims operator intent.
    expect(() => authorizeOperator(dir, { credential: 'session-a', operator: true }, reset)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    expect(() => authorizeOperator(dir, as('forged'), reset)).toThrow(expect.objectContaining({ code: 'unauthenticated' }));
    // A master session the coordinator could not adopt after a restart still authenticates.
    withEventDbTransaction(dir, (db) => db.prepare("UPDATE sessions SET state = 'recoverable' WHERE session_id = 'session-master'").run());
    expect(authorizeOperator(dir, as('session-master'), reset)).toEqual({ actorId: 'master' });
  });
});

describe('applyOperatorMutation (task 232)', () => {
  it('reset clears a blocked_finalize run\'s finalization fields, leaving no lifecycle invariant violation', async () => {
    commitClaims(dir, { version: '1', claims: [{
      ...claim('run-a', 'orch/active'),
      finalization_state: 'blocked_finalize', finalization_retry_count: 2,
      finalization_blocked_reason: 'finalization retry timed out waiting for worker progress',
    }] });
    applyOperatorMutation(dir, { op: 'reset-task', task_ref: 'orch/active', actor_id: 'human' });
    expect(readClaims(dir).claims[0]).toMatchObject({
      state: 'failed', failure_reason: 'manual_reset',
      finalization_state: null, finalization_retry_count: 0, finalization_blocked_reason: null,
    });
    const { detectLifecycleIssues } = await import('./lifecycleDiagnostics.ts');
    expect(detectLifecycleIssues(dir).filter((issue) => issue.code === 'invalid_finalization_state')).toEqual([]);
  });

  it('resets, unblocks, delegates and cancels as the CLI and the MCP tools did', () => {
    expect(applyOperatorMutation(dir, { op: 'reset-task', task_ref: 'orch/active', actor_id: 'human' }))
      .toMatchObject({ reset: true, previous_status: 'in_progress', cancelled_claims: 1 });
    expect(readClaims(dir).claims[0]).toMatchObject({ state: 'failed', failure_reason: 'manual_reset' });
    // The reset records the cancelled run, as the CLI always did.
    expect(queryEvents(dir, { event_type: 'run_cancelled' })).toEqual([expect.objectContaining({ run_id: 'run-a', actor_id: 'human' })]);

    expect(applyOperatorMutation(dir, { op: 'unblock-task', task_ref: 'orch/blocked', reason: 'fixed' })).toEqual({ unblocked: true, task_ref: 'orch/blocked' });
    expect(status('orch/blocked')).toBe('todo');
    expect(() => applyOperatorMutation(dir, { op: 'unblock-task', task_ref: 'orch/todo' })).toThrow('task is not blocked');

    expect(applyOperatorMutation(dir, { op: 'delegate-task', task_ref: 'orch/todo', actor_id: 'master' })).toMatchObject({ task_ref: 'orch/todo' });
    expect(applyOperatorMutation(dir, { op: 'cancel-task', task_ref: 'orch/todo', reason: 'dropped', actor_id: 'master' })).toMatchObject({ cancelled: true });
  });
});

describe('run-expire', () => {
  it('emits claim_expired in the lease-expiry shape, with agent_id and the requeued task', () => {
    applyOperatorMutation(dir, { op: 'run-expire', run_id: 'run-a', actor_id: 'human' });
    expect(status('orch/active')).toBe('todo');
    const [event] = queryEvents(dir, { event_type: 'claim_expired' });
    expect(event).toMatchObject({ run_id: 'run-a', task_ref: 'orch/active', agent_id: 'worker-a', actor_id: 'human' });
    expect(event.payload).toEqual({
      policy: 'requeue', code: 'ERR_MANUAL_EXPIRE', reason: 'manual_expire',
      task_status: 'todo', attempt_count: 0, requeue_eligible_after: null, blocked_reason: null,
      session_id: 'session-a', generation: 0,
    });
  });
});

describe('cancel-task keeps its runs', () => {
  it('leaves the cancelled run as a failed row and names it in task_cancelled', () => {
    applyOperatorMutation(dir, { op: 'cancel-task', task_ref: 'orch/active', actor_id: 'human' });
    expect(readClaims(dir).claims).toEqual([expect.objectContaining({ run_id: 'run-a', state: 'failed', failure_reason: 'cancelled' })]);
    expect(queryEvents(dir, { event_type: 'task_cancelled' }).at(-1)).toMatchObject({
      run_id: 'run-a', payload: { cancelled_run_ids: ['run-a'] },
    });
  });
});

describe('master and operator mutations through the coordinator (task 232)', () => {
  let server: ControlServer;

  beforeEach(async () => { server = await startControlServer(dir, { pollMs: 20 }); });
  afterEach(async () => { await server.close(); });

  it('the coordinator applies them, authorized as master or operator', async () => {
    const operator = new ControlClient(dir);
    await expect(operator.operator({ op: 'unblock-task', task_ref: 'orch/blocked' })).resolves.toEqual({ unblocked: true, task_ref: 'orch/blocked' });
    expect(queryEvents(dir, { event_type: 'task_updated' }).at(-1)).toMatchObject({ actor_id: 'human', task_ref: 'orch/blocked' });

    const master = new ControlClient(dir, { credential: 'session-master' });
    await expect(master.operator({ op: 'reset-task', task_ref: 'orch/active' })).resolves.toMatchObject({ reset: true });
    expect(queryEvents(dir, { event_type: 'run_cancelled' })).toEqual([expect.objectContaining({ actor_id: 'master' })]);

    // A worker session is neither; failures carry the CLI's text with a status.
    await expect(new ControlClient(dir, { credential: 'session-a' }).operator({ op: 'cancel-task', task_ref: 'orch/todo' }))
      .rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(operator.operator({ op: 'reset-task', task_ref: 'orch/missing' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(operator.operator({ op: 'unblock-task', task_ref: 'orch/todo' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(status('orch/todo')).toBe('todo');

    // The operator is proven by the coordinator's operator token (task 231), not by claiming the role.
    rmSync(join(dir, 'operator.token'));
    await expect(operator.operator({ op: 'unblock-task', task_ref: 'orch/blocked' })).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
  });

  it('a shell inside a worker session presents it and is refused; the master and operator answer input', async () => {
    const workerEnv = { ORC_SESSION_SECRET: 'session-a' };
    await expect(submitOperatorMutation({ op: 'reset-task', task_ref: 'orch/todo' }, { env: workerEnv, requireProject: inProject, stateDir: dir }))
      .rejects.toMatchObject({ code: 'forbidden' });
    bridgeInputRequest(dir, 'run-a', 'worker-a', 'req-1', 'Proceed?');
    const answer = { op: 'respond-input', run_id: 'run-a', agent_id: 'worker-a', response: 'go ahead' } as const;
    await expect(submitOperatorMutation(answer, { env: workerEnv, requireProject: inProject, stateDir: dir })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(submitOperatorMutation({ ...answer, request_id: 'req-stale' }, { env: {}, requireProject: inProject, stateDir: dir })).rejects.toThrow('Input request is not pending');
    await expect(submitOperatorMutation({ ...answer, request_id: 'req-1' }, { env: {}, requireProject: inProject, stateDir: dir }))
      .resolves.toMatchObject({ ok: true });
    expect(queryEvents(dir, { event_type: 'input_response' })).toEqual([expect.objectContaining({ actor_id: 'human', payload: expect.objectContaining({ request_id: 'req-1' }) })]);
    bridgeInputRequest(dir, 'run-a', 'worker-a', 'req-2', 'Proceed again?');
    await expect(submitOperatorMutation({ ...answer, response: 'other', request_id: 'req-1' }, { env: {}, requireProject: inProject, stateDir: dir })).rejects.toMatchObject({ code: 'conflict' });
    await expect(submitOperatorMutation(answer, { env: { ORC_MASTER_SECRET: 'session-master' }, requireProject: inProject, stateDir: dir }))
      .resolves.toMatchObject({ ok: true, responded_by: 'master' });
    expect(queryEvents(dir, { event_type: 'input_response' }).map((e) => e.actor_id)).toEqual(['human', 'master']);
  });

  it('an identical answer retry leaves a newer question pending and emits no duplicate event', async () => {
    const worker = new ControlClient(dir, { credential: 'session-a' });
    const operator = new ControlClient(dir);
    const ask = (question: string) => worker.lifecycle({ op: 'input-request', run_id: 'run-a', agent_id: 'worker-a', question });
    const a = await ask('Question A?');
    const answer = { op: 'respond-input', run_id: 'run-a', agent_id: 'worker-a', response: 'Answer A', request_id: a.request_id! } as const;
    await operator.operator(answer);
    const b = await ask('Question B?');
    setRunInputState(dir, 'run-a', 'worker-a', { inputState: 'awaiting_input' });
    const before = queryEvents(dir, { event_type: 'input_response' });
    await expect(operator.operator(answer)).resolves.toMatchObject({ ok: true });
    expect(queryEvents(dir, { event_type: 'input_response' })).toEqual(before);
    expect(readClaims(dir).claims[0]?.input_state).toBe('awaiting_input');
    // Replaying A's original event cannot clear B either.
    setRunInputState(dir, 'run-a', 'worker-a', { inputState: null, responseRequestId: a.request_id! });
    expect(readClaims(dir).claims[0]?.input_state).toBe('awaiting_input');
    const pending = await worker.lifecycle({ op: 'input-poll', run_id: 'run-a', agent_id: 'worker-a',
      request_id: b.request_id!, request_seq: b.request_seq!, heartbeat: false });
    expect(pending.response).toBeNull();
    await operator.operator({ ...answer, request_id: b.request_id!, response: 'Answer B' });
    expect(readClaims(dir).claims[0]?.input_state).toBeNull();
    expect(queryEvents(dir, { event_type: 'input_response' })).toHaveLength(before.length + 1);
  });

  it('respond_input refuses a run that never asked instead of reporting a delivered answer', async () => {
    const answer = { op: 'respond-input', run_id: 'run-typo', agent_id: 'worker-a', response: 'go ahead' } as const;
    await expect(submitOperatorMutation(answer, { env: { ORC_MASTER_SECRET: 'session-master' }, requireProject: inProject, stateDir: dir }))
      .rejects.toThrow('Input request is not pending');
    await expect(submitOperatorMutation({ ...answer, run_id: 'run-a' }, { env: { ORC_MASTER_SECRET: 'session-master' }, requireProject: inProject, stateDir: dir }))
      .rejects.toThrow('Input request is not pending');
    expect(queryEvents(dir, { event_type: 'input_response' })).toEqual([]);
  });

  it('a CLI run with the master session in its environment acts as the master', async () => {
    await expect(submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { env: { ORC_MASTER_SECRET: 'session-master' }, requireProject: inProject, stateDir: dir }))
      .resolves.toMatchObject({ unblocked: true });
    expect(queryEvents(dir, { event_type: 'task_updated' }).at(-1)).toMatchObject({ actor_id: 'master' });
  });

  it('the master MCP tools act as the master, and respond_input needs its session', async () => {
    // A master tool's actor_id is ignored in a project: the master acts as itself.
    await expect(invokeTool(dir, 'reset_task', { task_ref: 'orch/todo', actor_id: 'human' }, { requireProject: inProject, credential: 'session-master' }))
      .resolves.toMatchObject({ reset: true });
    expect(queryEvents(dir, { event_type: 'task_updated' }).at(-1)).toMatchObject({ actor_id: 'master' });
    expect(() => invokeTool(dir, 'respond_input', { run_id: 'run-a', agent_id: 'worker-a', response: 'yes' }, { requireProject: inProject, credential: null }))
      .toThrow(/respond_input needs the master session.*Only the master can do this/);
  });

  it('records MCP and CLI answers in the same decision memory', async () => {
    const worker = new ControlClient(dir, { credential: 'session-a' });
    await worker.lifecycle({ op: 'input-request', run_id: 'run-a', agent_id: 'worker-a', question: 'Which test gate?' });
    await invokeTool(dir, 'respond_input', { run_id: 'run-a', agent_id: 'worker-a', response: 'Use the focused test suite.' },
      { requireProject: inProject, credential: 'session-master' });
    await worker.lifecycle({ op: 'input-request', run_id: 'run-a', agent_id: 'worker-a', question: 'Which branch?' });
    await submitOperatorMutation({ op: 'respond-input', run_id: 'run-a', agent_id: 'worker-a', response: 'Use main.', record_memory: true },
      { env: { ORC_MASTER_SECRET: 'session-master' }, requireProject: inProject, stateDir: dir });
    expect(listDrawers(dir, { hall: 'decisions', room: 'master-input' })).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'Q: Which test gate?\nA: Use the focused test suite.', importance: 7, source_ref: 'run-a' }),
      expect.objectContaining({ content: 'Q: Which branch?\nA: Use main.', importance: 7, source_ref: 'run-a' }),
    ]));
  });

  it('the MCP write tools refuse a server without the master session; the operator uses the CLI', () => {
    const before = status('orch/todo');
    for (const [tool, args] of [
      ['cancel_task', { task_ref: 'orch/todo' }], ['reset_task', { task_ref: 'orch/todo' }], ['unblock_task', { task_ref: 'orch/todo' }],
      ['delegate_task', { task_ref: 'orch/todo' }], ['memory_store', { content: 'note' }], ['close_run', { run_id: 'run-a' }],
      ['create_task', { title: 'New' }], ['update_task', { task_ref: 'orch/todo', expected_revision: 1 }],
    ] as const) {
      expect(() => invokeTool(dir, tool, args, { requireProject: inProject, credential: null }))
        .toThrow(expect.objectContaining({ name: 'ForbiddenError', message: expect.stringContaining('use the orc CLI instead: orc ') }));
    }
    // No CLI does these for the operator: only the master can.
    for (const [tool, args] of [['request_scout', { objective: 'look' }], ['remove_scout', { agent_id: 'scout-1' }]] as const) {
      expect(() => invokeTool(dir, tool, args, { requireProject: inProject, credential: null }))
        .toThrow(expect.objectContaining({ name: 'ForbiddenError', message: expect.stringContaining('Only the master can do this') }));
    }
    expect(status('orch/todo')).toBe(before);
    // Reads stay open.
    expect(() => invokeTool(dir, 'list_tasks', {}, { requireProject: inProject, credential: null })).not.toThrow();
  });

  it('an MCP server inside a worker session presents it and is refused, not promoted to the operator', async () => {
    const before = status('orch/todo');
    await expect(invokeTool(dir, 'cancel_task', { task_ref: 'orch/todo' }, { requireProject: inProject, credential: 'session-a' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(invokeTool(dir, 'reset_task', { task_ref: 'orch/todo' }, { requireProject: inProject, credential: 'session-a' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(status('orch/todo')).toBe(before);
    expect(() => invokeTool(dir, 'request_scout', { objective: 'look around' }, { requireProject: inProject, credential: 'session-a' }))
      .toThrow(expect.objectContaining({ code: 'forbidden' }));
  });

  it('close_run is the run-close op: refused for an unmerged run, and closes a done task\'s run as the master', async () => {
    // orch/active is in progress and run-a has no merged branch.
    await expect(invokeTool(dir, 'close_run', { run_id: 'run-a' }, { requireProject: inProject, credential: 'session-master' }))
      .rejects.toThrow(/not merged/);
    expect(readClaims(dir).claims.find((entry) => entry.run_id === 'run-a')?.state).toBe('in_progress');

    applyOperatorMutation(dir, { op: 'task-mark-done', task_ref: 'orch/active', actor_id: 'human' });
    await expect(invokeTool(dir, 'close_run', { run_id: 'run-a', reason: 'merged by hand' }, { requireProject: inProject, credential: 'session-master' }))
      .resolves.toMatchObject({ run_id: 'run-a', closed: true, task_status: 'done' });
    expect(readClaims(dir).claims.find((entry) => entry.run_id === 'run-a')?.state).toBe('done');
    expect(queryEvents(dir, { event_type: 'run_finished', run_id: 'run-a' }).at(-1))
      .toMatchObject({ actor_id: 'master', payload: { closed_by: 'master', reason: 'merged by hand', manual: true } });
  });

  it('the master MCP tools are routed to the coordinator in a project', async () => {
    const result = await invokeTool(dir, 'cancel_task', { task_ref: 'orch/todo', reason: 'dropped' }, { requireProject: inProject, credential: 'session-master' });
    expect(result).toMatchObject({ cancelled: true, status: 'cancelled' });
    expect(queryEvents(dir, { event_type: 'task_cancelled' }).at(-1)).toMatchObject({ actor_id: 'master' });
  });
});

describe('operator mutations in a project state directory (task 231)', () => {
  beforeEach(() => {
    // A project descriptor marks the state directory as a project's: secrets only.
    writeFileSync(join(dir, PROJECT_DESCRIPTOR), JSON.stringify({ id: 'p1', name: 'demo', target_repo_root: dir }));
    withEventDbTransaction(dir, (db) => {
      db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash('secret-master'), 'session-master');
      db.prepare('UPDATE sessions SET credential_hash = ? WHERE session_id = ?').run(credentialHash('secret-a'), 'session-a');
    });
  });

  it('authenticates the master by its secret, never by its recorded session id', async () => {
    const reset = { op: 'reset-task', task_ref: 'orch/active' } as const;
    expect(authorizeOperator(dir, { credential: 'secret-master', operator: false }, reset)).toEqual({ actorId: 'master' });
    expect(() => authorizeOperator(dir, { credential: 'session-master', operator: false }, reset)).toThrow(expect.objectContaining({ code: 'unauthenticated' }));
    expect(() => authorizeOperator(dir, { credential: 'secret-a', operator: false }, reset)).toThrow(expect.objectContaining({ code: 'forbidden' }));
    // The direct path applies the same rule with the coordinator down.
    const offline = { requireProject: inProject, stateDir: dir, warn: vi.fn() };
    await expect(submitOperatorMutation(reset, { ...offline, env: { ORC_MASTER_SECRET: 'session-master' } })).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(submitOperatorMutation(reset, { ...offline, env: { ORC_MASTER_SECRET: 'secret-master' } })).resolves.toMatchObject({ reset: true });
  });
});

describe('submitOperatorMutation without a coordinator (task 232)', () => {
  it('applies the coordinator\'s rule on the direct path too', async () => {
    const offline = { requireProject: inProject, stateDir: dir, warn: vi.fn() };
    // A shell inside a worker session cannot use the direct path to act as the operator.
    await expect(submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { ...offline, env: { ORC_SESSION_SECRET: 'session-a' } }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(status('orch/blocked')).toBe('blocked');
    // The master's session is recorded as the master.
    await submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { ...offline, env: { ORC_MASTER_SECRET: 'session-master' } });
    expect(queryEvents(dir, { event_type: 'task_updated' }).at(-1)).toMatchObject({ actor_id: 'master' });
  });


  it('applies the mutation directly and says so', async () => {
    const warn = vi.fn();
    await expect(submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { env: {}, requireProject: inProject, stateDir: dir, warn }))
      .resolves.toEqual({ unblocked: true, task_ref: 'orch/blocked' });
    expect(warn).toHaveBeenCalledWith('coordinator is not running; applying unblock-task directly');
    expect(status('orch/blocked')).toBe('todo');
  });

  it('refuses a scout request: only the coordinator launches and supervises a scout session', async () => {
    const warn = vi.fn();
    await expect(submitOperatorMutation({ op: 'request-scout', objective: 'look' }, { env: {}, requireProject: inProject, stateDir: dir, warn }))
      .rejects.toMatchObject({ code: 'unavailable', message: COORDINATOR_REQUIRED });
    expect(warn).not.toHaveBeenCalled();
    expect(readAgents(dir).agents.some((agent) => agent.role === 'scout')).toBe(false);
  });

  it('leaves the write to a live coordinator whose control API is not answering', async () => {
    const coordinator = await startFakeCoordinator();
    const warn = vi.fn();
    try {
      writeFileSync(join(dir, 'coordinator.pid'), JSON.stringify({ pid: coordinator.pid, started_at: new Date().toISOString() }));
      await expect(submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { env: {}, requireProject: inProject, stateDir: dir, warn }))
        .rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining(`coordinator (pid ${coordinator.pid}) is running`) });
    } finally {
      await coordinator.stop();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(status('orch/blocked')).toBe('blocked');
    // A lock whose PID now belongs to another process (a reused PID) holds nothing.
    writeFileSync(join(dir, 'coordinator.pid'), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), process_start: 'proc:0' }));
    await submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { env: {}, requireProject: inProject, stateDir: dir, warn });
    expect(warn).toHaveBeenCalledWith('coordinator is not running; applying unblock-task directly');
    expect(status('orch/blocked')).toBe('todo');
  });

  it('refuses a state directory outside a registered project', async () => {
    const warn = vi.fn();
    await expect(submitOperatorMutation({ op: 'unblock-task', task_ref: 'orch/blocked' }, { stateDir: dir, warn }))
      .rejects.toThrow('No registered project here');
    expect(warn).not.toHaveBeenCalled();
    expect(status('orch/blocked')).toBe('blocked');
  });
});

describe('project authoring dispatch (task 234)', () => {
  it('uses the coordinator when it answers and refuses a direct write while its pid lock is live', async () => {
    const direct = vi.fn(() => ({ source: 'direct' }));
    const warn = vi.fn();
    await expect(submitProjectWrite(dir, 'task create', undefined, () => Promise.resolve({ source: 'daemon' }), direct, { credential: null, warn }))
      .resolves.toEqual({ source: 'daemon' });
    expect(direct).not.toHaveBeenCalled();
    const coordinator = await startFakeCoordinator();
    try {
      writeFileSync(join(dir, 'coordinator.pid'), JSON.stringify({ pid: coordinator.pid, started_at: new Date().toISOString() }));
      await expect(submitProjectWrite(dir, 'task create', undefined,
        () => Promise.reject(new ControlError('unavailable', 'offline', 503)), direct, { credential: null, warn }))
        .rejects.toMatchObject({ code: 'unavailable', status: 503 });
    } finally {
      await coordinator.stop();
    }
    expect(direct).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('applies directly with an explicit warning only when no coordinator owns the project', async () => {
    const direct = vi.fn((actor: string) => ({ actor }));
    const warn = vi.fn();
    await expect(submitProjectWrite(dir, 'task edit', undefined,
      () => Promise.reject(new ControlError('unavailable', 'offline', 503)), direct, { credential: null, warn }))
      .resolves.toEqual({ actor: 'human' });
    expect(warn).toHaveBeenCalledWith('coordinator is not running; applying task edit directly');
  });
});

describe('remaining recovery writes through the coordinator (task 234)', () => {
  it('applies run-expire and task-mark-done through the live control API', async () => {
    const control = await startControlServer(dir);
    try {
      writeFileSync(join(dir, 'coordinator.pid'), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
      const options = { requireProject: inProject, stateDir: dir, env: {}, warn: vi.fn() };
      await expect(submitOperatorMutation({ op: 'run-expire', run_id: 'run-a' }, options))
        .resolves.toMatchObject({ expired: true, task_ref: 'orch/active' });
      expect(status('orch/active')).toBe('todo');
      // A project records done only from in_progress, as the merge confirmation would.
      seedProjectTasks(dir, [task('orch/running', 'in_progress')]);
      await expect(submitOperatorMutation({ op: 'task-mark-done', task_ref: 'orch/running' }, options))
        .resolves.toMatchObject({ done: true, previous_status: 'in_progress' });
      expect(status('orch/running')).toBe('done');
      await expect(submitOperatorMutation({ op: 'run-expire', run_id: 'missing' }, options))
        .rejects.toMatchObject({ code: 'not_found', status: 404 });
      await expect(submitOperatorMutation({ op: 'task-mark-done', task_ref: 'orch/blocked' }, options))
        .rejects.toMatchObject({ code: 'conflict', status: 409 });
      expect(options.warn).not.toHaveBeenCalled();
    } finally {
      await control.close();
    }
  });
});
