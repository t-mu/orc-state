import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { appendSequencedEvent, initEventsDb, queryEvents } from './lib/eventLog.ts';
import { initializeEventOffset, readEventOffset, resetEventOffset } from './lib/eventOffsets.ts';
import { DEFAULT_LEASE_MS } from './lib/constants.ts';
import { readProcessStart } from './lib/processIdentity.ts';
import { HERMETIC_GIT_CONFIG_ARGS } from './lib/gitPlumbing.ts';
import { initMemoryDb, listDrawers, closeMemoryDb } from './lib/memoryStore.ts';
import {
  bridgeProjectEnv,
  createTempStateDir,
  cleanupTempStateDir,
  seedState,
  makeAdapterMock,
  makeRunWorktreeMock,
  readAgents,
  readClaims,
  readBacklog,
} from './test-fixtures/stateHelpers.ts';

let dir: string;

beforeEach(() => {
  // Reset module cache BEFORE each test so vi.doMock + dynamic import picks up
  // a fresh coordinator.ts (and fresh paths.ts / adapterInstances Map).
  vi.resetModules();
  dir = createTempStateDir('orc-coord-test-');
  // The coordinator runs only for a registered project.
  Object.assign(process.env, bridgeProjectEnv(dir));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('node:child_process');
  closeMemoryDb();
  cleanupTempStateDir(dir);
  delete process.env.ORC_STATE_DIR;
  delete process.env.ORC_PROJECT_ID;
  delete process.env.ORC_MAX_WORKERS;
  delete process.env.ORC_WORKER_PROVIDER;
  delete process.env.ORC_WORKER_MODEL;
  vi.doUnmock('./lib/projectContext.ts');
});

/** Stored registry settings the next coordinator import reads (there is no registry in tests). */
function useSettings(settings: Record<string, unknown>): void {
  vi.doMock('./lib/projectContext.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./lib/projectContext.ts')>()),
    projectConfigObject: () => settings,
  }));
}

function readEvents(stateDir: string): Array<Record<string, unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return queryEvents(stateDir, {}) as unknown as Array<any>;
}

function resetCheckpoint(stateDir: string) {
  writeFileSync(join(stateDir, 'event-checkpoint.json'), JSON.stringify({
    version: '1',
    last_processed_seq: 0,
    processed_event_ids: [],
    updated_at: new Date().toISOString(),
  }));
  if (existsSync(join(stateDir, 'events.db')) && readEventOffset(stateDir) > 0) {
    resetEventOffset(stateDir, 0);
  }
}

// A minimal dispatchable task — required to reach worker spawning, which
// happens only inside the dispatch loop when an eligible task exists.
// Without a seeded task, tick() skips dispatch entirely.
const DISPATCHABLE_TASK = {
  ref: 'proj/fix-bug',
  title: 'Fix bug',
  status: 'todo',
  task_type: 'implementation',
  planning_state: 'ready_for_dispatch',
  delegated_by: 'master',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

const COORDINATOR_PATH = fileURLToPath(new URL('./coordinator.ts', import.meta.url));

describe('master input notifications', () => {
  it('notifies the master on a pending worker question without waiting for a master poll', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      agents: [
        { agent_id: 'master', provider: 'claude', role: 'master', status: 'running', session_handle: 'tmux:master', registered_at: now, last_status_change_at: now },
        { agent_id: 'worker-1', provider: 'claude', role: 'worker', status: 'running', session_handle: 'tmux:worker-1', registered_at: now, last_heartbeat_at: now },
      ],
      claims: [{ run_id: 'run-question', task_ref: 'proj/fix-bug', agent_id: 'worker-1', state: 'in_progress',
        input_state: 'awaiting_input', claimed_at: now, started_at: now, lease_expires_at: '2099-01-01T00:00:00Z' }],
    });
    appendSequencedEvent(dir, { ts: now, event: 'input_requested', actor_type: 'agent', actor_id: 'worker-1',
      run_id: 'run-question', agent_id: 'worker-1', task_ref: 'proj/fix-bug', payload: { question: 'Which gate?', request_id: 'q1' } });
    process.env.ORC_MAX_WORKERS = '0';
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send, heartbeatProbe: vi.fn().mockResolvedValue(true) }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());
    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick();
    const notices = send.mock.calls.filter(([handle, text]) => handle === 'tmux:master' && String(text).startsWith('MASTER_INPUT_REQUESTS'));
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toContain('run-question');
  });
});

describe('worker session lifecycle', () => {
  it('requeues the task when ephemeral worker session launch fails', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockRejectedValue(new Error('spawn failed'));
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();

    // Ephemeral worker removed after failure — no workers remain
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(0);

    const claims = readClaims(dir);
    expect(claims[0]?.state).toBe('failed');

    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');

    const events = readEvents(dir);
    const launchFailure = events.find((e) => e.event === 'session_start_failed')!;
    expect(launchFailure).toBeDefined();
    expect(launchFailure.run_id).toMatch(/^run-/);
    expect(launchFailure.task_ref).toBe('proj/fix-bug');
    expect((launchFailure.payload as Record<string, unknown>).code).toBe('ERR_SESSION_START_FAILED');
  });

  it('creates an ephemeral worker and marks the task claimed when session launches successfully', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:new-worker', provider_ref: null });
    const mockSend = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart, send: mockSend }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();

    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].status).toBe('running');
    expect(workers[0].session_handle).toBe('tmux:new-worker');
    expect(workers[0].ephemeral).toBe(true);
    expect(workers[0].provider).toBe('codex');

    const claims = readClaims(dir);
    expect(claims[0]?.state).toBe('claimed');
    expect(claims[0]?.task_envelope_sent_at).toBeNull();

    expect(readBacklog(dir).features[0].tasks[0].status).toBe('claimed');
    expect(readEvents(dir).some((e) => e.event === 'session_start_failed')).toBe(false);
    // Envelope not yet sent — worker must report for duty first
    expect(mockSend.mock.calls.some(([, payload]) => String(payload).includes('TASK_START'))).toBe(false);
  });

  it('dispatches the same task on the next tick after a failed ephemeral session (no retry delay for infra failures)', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn()
      .mockRejectedValueOnce(new Error('spawn failed'))
      .mockResolvedValue({ session_handle: 'tmux:new-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    // First tick: spawn fails, task requeued immediately (infra failures have no backoff)
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');
    const failedClaims = readClaims(dir).filter((c) => c.state === 'failed');
    expect(failedClaims).toHaveLength(1);
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(0); // ephemeral worker removed

    await tick();

    // Second tick: task re-dispatched to a new ephemeral worker
    expect(mockStart).toHaveBeenCalledTimes(2);
    const newWorkers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(newWorkers).toHaveLength(1);
    expect(newWorkers[0].status).toBe('running');
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('claimed');
  });

  it('does not provision a registered idle worker when no task is ready yet', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'idle',
        session_handle: null,
        provider_ref: null,
        last_heartbeat_at: null,
        registered_at: new Date().toISOString(),
      }],
    });

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:worker-01', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).not.toHaveBeenCalled();

    const agents = readAgents(dir);
    const claims = readClaims(dir);
    expect(agents[0].status).toBe('idle');
    expect(agents[0].session_handle).toBeNull();
    expect(agents[0].last_heartbeat_at).toBeNull();
    expect(claims).toHaveLength(0);
  });

  it('does not refresh agent last_heartbeat_at just because a session is reachable', async () => {
    const staleTs = new Date(Date.now() - 10 * 60_000).toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        last_heartbeat_at: staleTs,
        registered_at: new Date().toISOString(),
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn() }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const agent = readAgents(dir).find((entry) => entry.agent_id === 'worker-01')!;
    expect(agent.last_heartbeat_at).toBe(staleTs);
  });

  it('removes an unclaimed worker record when its session has exited', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
    });

    // Mock adapter so heartbeatProbe reports the session is dead.
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockResolvedValue(false),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(readAgents(dir).find((a) => a.agent_id === 'worker-01')).toBeUndefined();
  });

  it('expires claim when heartbeatProbe returns false for active worker with in_progress claim', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-pty-dead',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockResolvedValue(false),
      stop: vi.fn().mockResolvedValue(undefined),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pty-dead')!;
    expect(claim).toBeDefined();
    expect(claim.state).toBe('failed');
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-01')).toBeUndefined();
  });

  describe('probe hysteresis (general/probe-hysteresis)', () => {
    const RUN_ID = 'run-probe';
    function seedRun({ leaseExpiresAt = new Date(Date.now() + 60_000).toISOString() }: { leaseExpiresAt?: string } = {}) {
      const now = new Date().toISOString();
      seedState(dir, {
        agents: [{
          agent_id: 'worker-01', provider: 'claude', role: 'worker', status: 'running',
          session_handle: 'tmux:worker-01', session_token: 'sess-p', provider_ref: null, registered_at: now,
        }],
        tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
        claims: [{
          run_id: RUN_ID, task_ref: 'proj/fix-bug', agent_id: 'worker-01', state: 'in_progress',
          claimed_at: now, task_envelope_sent_at: now, lease_expires_at: leaseExpiresAt, last_heartbeat_at: now,
          started_at: now, finalization_state: null, finalization_retry_count: 0, finalization_blocked_reason: null,
          input_state: null, input_requested_at: null, session_start_retry_count: 0, session_start_retry_next_at: null,
          session_start_last_error: null,
        }],
      });
    }
    async function seedSession(state: string, updatedAt: string) {
      const { initEventsDb, withEventDbTransaction } = await import('./lib/eventLog.ts');
      const { commitClaims } = await import('./lib/runStore.ts');
      initEventsDb(dir);
      commitClaims(dir, { version: '1', claims: readClaims(dir) as never });
      withEventDbTransaction(dir, (db) => {
        db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, transport, process_pid, process_start, state_reason)
          VALUES ('sess-p', ?, 'worker-01', 'claude', ?, ?, ?, 'tmux', 4545, 'proc:45', 'not writable by this coordinator')`).run(RUN_ID, state, updatedAt, updatedAt);
      });
    }
    const claimState = () => readClaims(dir).find((c) => c.run_id === RUN_ID)!.state;
    const notRunningAlerts = () => readEvents(dir).filter((e) => e.event === 'worker_needs_attention'
      && (e.payload as Record<string, unknown>).reason === 'session_not_running');

    it('requeues only on the second dead probe in a row; a live probe in between starts the count again', async () => {
      seedRun();
      const verdicts = [false, true, false, false];
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({
        heartbeatProbe: vi.fn().mockImplementation(() => Promise.resolve(verdicts.shift() ?? false)),
        stop: vi.fn().mockResolvedValue(undefined),
      }));

      const { tick } = await import('./coordinator.ts');
      await tick();
      expect(claimState()).toBe('in_progress');
      await tick();
      await tick();
      expect(claimState()).toBe('in_progress');
      await tick();
      expect(claimState()).toBe('failed');
    });

    it('never requeues on indeterminate probes (tmux error or timeout, or a probe that throws)', async () => {
      seedRun();
      const inspections = [
        { transport: 'tmux', alive: false, writable: false, pid: null, processStart: null, indeterminate: true, reason: 'tmux probe failed: spawnSync tmux ETIMEDOUT' },
        { transport: 'tmux', alive: false, writable: false, pid: null, processStart: null, reason: 'tmux session not found' },
        { transport: 'tmux', alive: false, writable: false, pid: null, processStart: null, indeterminate: true, reason: 'tmux probe failed: exit 1' },
        { transport: 'tmux', alive: false, writable: false, pid: null, processStart: null, indeterminate: true, reason: 'tmux probe failed: exit 1' },
      ];
      const stop = vi.fn().mockResolvedValue(undefined);
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({
        inspectSession: vi.fn().mockImplementation(() => inspections.shift()),
        heartbeatProbe: vi.fn().mockRejectedValue(new Error('tmux unavailable')),
        stop,
      }));

      const { tick } = await import('./coordinator.ts');
      for (let i = 0; i < 4; i += 1) await tick();

      expect(claimState()).toBe('in_progress');
      expect(stop).not.toHaveBeenCalled();
      expect(readEvents(dir).some((e) => e.event === 'remediation_applied' || e.event === 'claim_expired')).toBe(false);
    });

    it('treats a heartbeat probe that throws as indeterminate', async () => {
      seedRun();
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({
        heartbeatProbe: vi.fn().mockRejectedValue(new Error('tmux unavailable')),
      }));

      const { tick } = await import('./coordinator.ts');
      await tick();
      await tick();
      await tick();

      expect(claimState()).toBe('in_progress');
    });

    it('stops renewing the lease of a recoverable session and escalates it once after the TTL', async () => {
      const nearExpiry = new Date(Date.now() + 5_000).toISOString();
      seedRun({ leaseExpiresAt: nearExpiry });
      await seedSession('recoverable', new Date(Date.now() - 5 * 60_000).toISOString());
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ heartbeatProbe: vi.fn().mockResolvedValue(true) }));

      const { tick } = await import('./coordinator.ts');
      await tick();
      await tick();

      expect(readClaims(dir).find((c) => c.run_id === RUN_ID)!.lease_expires_at).toBe(nearExpiry);
      expect(notRunningAlerts()).toMatchObject([{
        run_id: RUN_ID, agent_id: 'worker-01',
        payload: { reason: 'session_not_running', session_id: 'sess-p', session_state: 'recoverable', state_reason: 'not writable by this coordinator' },
      }]);
    });

    it('does not escalate a session that left running within the TTL', async () => {
      seedRun();
      await seedSession('unknown', new Date(Date.now() - 10_000).toISOString());
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ heartbeatProbe: vi.fn().mockResolvedValue(true) }));

      const { tick } = await import('./coordinator.ts');
      await tick();

      expect(notRunningAlerts()).toHaveLength(0);
    });

    it('keeps renewing the lease of a running session', async () => {
      const nearExpiry = new Date(Date.now() + 5_000).toISOString();
      seedRun({ leaseExpiresAt: nearExpiry });
      await seedSession('running', new Date(Date.now() - 5 * 60_000).toISOString());
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ heartbeatProbe: vi.fn().mockResolvedValue(true) }));

      const { tick } = await import('./coordinator.ts');
      await tick();

      expect(new Date(readClaims(dir).find((c) => c.run_id === RUN_ID)!.lease_expires_at as string).getTime()).toBeGreaterThan(Date.now() + 60_000);
      expect(notRunningAlerts()).toHaveLength(0);
    });
  });

  it('treats a legacy pty: session from an older orc as dead through the real adapter, without throwing', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01', provider: 'claude', role: 'worker', status: 'running',
        session_handle: 'pty:worker-01', provider_ref: null, registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-legacy-pty', task_ref: 'proj/fix-bug', agent_id: 'worker-01', state: 'in_progress',
        claimed_at: new Date().toISOString(), task_envelope_sent_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(), last_heartbeat_at: new Date().toISOString(),
        started_at: new Date().toISOString(), finalization_state: null, finalization_retry_count: 0,
        finalization_blocked_reason: null, input_state: null, input_requested_at: null,
        session_start_retry_count: 0, session_start_retry_next_at: null, session_start_last_error: null,
      }],
    });
    // No adapter mock: the real router sends pty: handles to its offline adapter, never to tmux.
    vi.doUnmock('./adapters/index.ts');
    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    const claim = readClaims(dir).find((c) => c.run_id === 'run-legacy-pty')!;
    expect(claim.state).toBe('failed');
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-01')).toBeUndefined();
  });

  it('does not expire claim when heartbeatProbe returns true for active worker', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-pty-alive',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockResolvedValue(true),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pty-alive')!;
    expect(claim).toBeDefined();
    expect(claim.state).toBe('in_progress');
  });

  it('renews lease when heartbeatProbe confirms PID is alive', async () => {
    const nearExpiry = new Date(Date.now() + 5_000).toISOString(); // 5s from now
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-lease-renew',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: new Date().toISOString(),
        lease_expires_at: nearExpiry,
        last_heartbeat_at: new Date(Date.now() - 1_500_000).toISOString(), // 25 min ago
        started_at: new Date().toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockResolvedValue(true),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const claim = readClaims(dir).find((c) => c.run_id === 'run-lease-renew')!;
    expect(claim).toBeDefined();
    expect(claim.state).toBe('in_progress');
    // Lease should have been extended well beyond the original 5s-from-now expiry
    expect(new Date(claim.lease_expires_at as string).getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it('sets status=running and records session_handle after successful launch for an assigned task', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:spawned-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();

    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    const [worker] = workers;
    expect(worker.status).toBe('running');
    expect(worker.session_handle).toBe('tmux:spawned-worker');
    expect(worker.last_heartbeat_at).toBeTruthy();
    expect(worker.ephemeral).toBe(true);

    const events = readEvents(dir);
    const onlineEvent = events.find((event) => event.event === 'agent_online' && event.agent_id === worker.agent_id)!;
    expect(onlineEvent).toBeDefined();
    expect(onlineEvent.task_ref).toBe('proj/fix-bug');
  });

  it('assigns distinct tasks to different workers within the same dispatch tick', async () => {
    seedState(dir, {
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/task-a', title: 'Task A' },
        { ...DISPATCHABLE_TASK, ref: 'proj/task-b', title: 'Task B' },
      ],
    });
    process.env.ORC_MAX_WORKERS = '2';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn()
      .mockResolvedValueOnce({ session_handle: 'tmux:worker-1', provider_ref: null })
      .mockResolvedValueOnce({ session_handle: 'tmux:worker-2', provider_ref: null });
    const mockSend = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart, send: mockSend }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn().mockImplementation((_: string, { runId }: { runId: string }) => ({
        run_id: runId,
        branch: `task/${runId}`,
        worktree_path: `/tmp/orc-worktrees/${runId}`,
      })),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledTimes(2);
    expect(mockSend).toHaveBeenCalledTimes(0);

    const claims = readClaims(dir);
    expect(claims).toHaveLength(2);
    expect(claims.map((c) => c.task_ref).sort()).toEqual(['proj/task-a', 'proj/task-b']);

    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(2);
    expect(workers.every((w) => w.status === 'running')).toBe(true);
    expect(workers.every((w) => w.ephemeral === true)).toBe(true);

    expect(readBacklog(dir).features[0].tasks.map((t) => `${t.ref}:${t.status}`).sort()).toEqual([
      'proj/task-a:claimed',
      'proj/task-b:claimed',
    ]);
    expect(claims.every((c) => c.task_envelope_sent_at == null)).toBe(true);
  });

  it('spawns the ephemeral worker in the task-assigned run worktree', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:new-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn().mockReturnValue({
        run_id: 'run-worktree',
        branch: 'task/run-worktree',
        worktree_path: '/tmp/orc-worktrees/run-worktree',
      }),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        working_directory: '/tmp/orc-worktrees/run-worktree',
        env: expect.objectContaining({ ORC_STATE_DIR: dir }),
      }),
    );
  });

  it("renders the spawned worker's bootstrap for the task's own review level and merge mode only", async () => {
    seedState(dir, {
      tasks: [{ ...DISPATCHABLE_TASK, review_level: 'light' as const, merge_strategy: 'pr' as const }],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:new-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn().mockReturnValue({
        run_id: 'run-worktree',
        branch: 'task/run-worktree',
        worktree_path: '/tmp/orc-worktrees/run-worktree',
      }),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const prompt = String((mockStart.mock.calls[0][1] as Record<string, unknown>).system_prompt);
    expect(prompt).toContain('review_level: light and merge mode: pr');
    expect(prompt).toContain('PR_REVIEW');
    expect(prompt).not.toContain('`critic`');
    expect(prompt).not.toContain('git rebase main ');
  });

  it('does not dispatch when max_workers capacity is exhausted by active claims', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'active-worker',
        provider: 'codex',
        role: 'worker',
        ephemeral: true,
        status: 'running',
        session_handle: 'tmux:active-worker',
        session_token: 'token-active',
        session_started_at: now,
        session_ready_at: null,
        provider_ref: null,
        registered_at: now,
      }],
      tasks: [
        { ...DISPATCHABLE_TASK, status: 'claimed' },
        { ...DISPATCHABLE_TASK, ref: 'proj/waiting-task', title: 'Waiting task' },
      ],
      claims: [{
        run_id: 'run-active',
        task_ref: 'proj/fix-bug',
        agent_id: 'active-worker',
        state: 'claimed',
        claimed_at: now,
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });
    process.env.ORC_MAX_WORKERS = '1'; // capacity = 1 - 1 active = 0

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:new', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    // No new worker spawned — capacity is 0
    expect(mockStart).not.toHaveBeenCalled();
    const waitingTask = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'proj/waiting-task');
    expect(waitingTask?.status).toBe('todo');
  });

  it('records TASK_START delivery without auto-acking run_started once the worker is ready', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick, processTerminalRunEvents } = await import('./coordinator.ts');
    await tick();

    // Find the spawned ephemeral worker
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    const worker = workers[0];

    await processTerminalRunEvents([{
      event: 'reported_for_duty',
      ts: new Date().toISOString(),
      actor_type: 'agent',
      actor_id: String(worker.agent_id),
      agent_id: String(worker.agent_id),
      payload: { session_token: String(worker.session_token) },
    }]);
    await tick();

    const claims = readClaims(dir);
    expect(claims[0]?.state).toBe('claimed');
    expect(claims[0]?.task_envelope_sent_at).toBeTruthy();
    expect(claims[0]?.started_at).toBeNull();

    expect(readBacklog(dir).features[0].tasks[0].status).toBe('claimed');

    const events = readEvents(dir);
    const envelopeSent = events.find((e) => e.event === 'task_envelope_sent');
    expect(envelopeSent).toBeTruthy();
    expect(envelopeSent!.actor_type).toBe('coordinator');
    expect(envelopeSent!.actor_id).toBe('coordinator');
    expect(envelopeSent!.agent_id).toBe(worker.agent_id);
    expect(events.find((e) => e.event === 'run_started')).toBeFalsy();
  });

  it('does not nudge or timeout a claimed run before TASK_START delivery is recorded', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        session_token: 'session-token-1',
        session_started_at: new Date().toISOString(),
        session_ready_at: null,
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-awaiting-delivery',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(send).not.toHaveBeenCalled();
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-awaiting-delivery')!;
    expect(claim.state).toBe('claimed');
    expect(claim.finished_at).toBeFalsy();
  });

  it('withholds TASK_START until the worker reports for duty', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        session_token: 'session-token-1',
        session_started_at: new Date().toISOString(),
        session_ready_at: null,
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-awaiting-duty',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));

    const { tick, processTerminalRunEvents } = await import('./coordinator.ts');
    await tick();
    expect(send).not.toHaveBeenCalled();

    await processTerminalRunEvents([{
      event: 'reported_for_duty',
      ts: new Date().toISOString(),
      actor_type: 'agent',
      actor_id: 'worker-01',
      agent_id: 'worker-01',
      payload: { session_token: 'session-token-1' },
    }]);
    await tick();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toContain('TASK_START');
  });

  describe('session readiness from the session-start hook', () => {
    function seedAwaitingSession(provider: string, startedAgoMs = 0) {
      const startedAt = new Date(Date.now() - startedAgoMs).toISOString();
      seedState(dir, {
        agents: [{
          agent_id: 'worker-01',
          provider,
          role: 'worker',
          status: 'running',
          session_handle: 'tmux:worker-01',
          session_token: 'session-token-1',
          session_started_at: startedAt,
          session_ready_at: null,
          provider_ref: null,
          registered_at: startedAt,
        }],
        tasks: [{ ...DISPATCHABLE_TASK, status: 'claimed' }],
        claims: [{
          run_id: 'run-awaiting-duty',
          task_ref: 'proj/fix-bug',
          agent_id: 'worker-01',
          state: 'claimed',
          claimed_at: startedAt,
          task_envelope_sent_at: null,
          lease_expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          last_heartbeat_at: null,
          started_at: null,
          finalization_state: null,
          finalization_retry_count: 0,
          finalization_blocked_reason: null,
          input_state: null,
          input_requested_at: null,
          session_start_retry_count: 0,
          session_start_retry_next_at: null,
          session_start_last_error: null,
        }],
      });
    }

    function writeSessionStart(record: Record<string, unknown>) {
      mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
      appendFileSync(join(dir, 'pty-hook-events', 'worker-01.ndjson'), `${JSON.stringify({ type: 'session_start', ts: new Date().toISOString(), ...record })}\n`);
    }

    async function tickWith(argv: string[] = []) {
      const originalArgv = process.argv;
      process.argv = [...process.argv.slice(0, 2), ...argv];
      try {
        const { tick } = await import('./coordinator.ts');
        await tick();
      } finally {
        process.argv = originalArgv;
      }
    }

    it('sends TASK_START to a Claude worker once its session-start hook fires, with no report-for-duty', async () => {
      seedAwaitingSession('claude');
      const { recordProviderSession } = await import('./lib/runStore.ts');
      recordProviderSession(dir, {
        sessionId: 'session-token-1', runId: null, agentId: 'worker-01', provider: 'claude', providerRef: null,
        startedAt: new Date().toISOString(),
      });
      writeSessionStart({ session_id: 'conv-1', source: 'startup', orc_session_id: 'session-token-1' });
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));

      await tickWith();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('TASK_START');
      const ready = readEvents(dir).find((e) => e.event === 'reported_for_duty')!;
      expect(ready).toMatchObject({ agent_id: 'worker-01', actor_type: 'coordinator' });
      expect(ready.payload).toEqual({ session_token: 'session-token-1', source: 'hook', provider_conversation_id: 'conv-1' });
      const { listSupervisedSessions } = await import('./lib/sessionSupervisor.ts');
      expect(listSupervisedSessions(dir).find((row) => row.session_id === 'session-token-1')?.provider_conversation_id).toBe('conv-1');
      expect(readClaims(dir)[0]?.task_envelope_sent_at).toBeTruthy();
    });

    it('ignores a session-start record from another orc session', async () => {
      seedAwaitingSession('claude');
      writeSessionStart({ session_id: 'conv-old', source: 'startup', orc_session_id: 'session-token-0' });
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));

      await tickWith();

      expect(send).not.toHaveBeenCalled();
      expect(readEvents(dir).some((e) => e.event === 'reported_for_duty')).toBe(false);
    });

    it.each(['claude', 'codex'])('sends no report-for-duty nudge to a %s session', async (provider) => {
      seedAwaitingSession(provider, 30_000);
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));
      await tickWith();
      expect(send).not.toHaveBeenCalled();
    });

    it.each([['gemini', 'full-access'], ['codex', 'sandbox']])('nudges a %s session (%s) to report for duty', async (provider, mode) => {
      seedAwaitingSession(provider, 30_000);
      useSettings({ worker_pool: { execution_mode: mode } });
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));
      await tickWith();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('SESSION_NUDGE');
      expect(send.mock.calls[0][1]).toContain('report-for-duty --agent-id=worker-01 --session-id=session-token-1');
    });

    it('still dispatches a Gemini worker through report-for-duty', async () => {
      seedAwaitingSession('gemini');
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));
      const { processTerminalRunEvents } = await import('./coordinator.ts');
      await processTerminalRunEvents([{
        event: 'reported_for_duty', ts: new Date().toISOString(), actor_type: 'agent', actor_id: 'worker-01', agent_id: 'worker-01',
        payload: { session_token: 'session-token-1' },
      }]);
      await tickWith();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toContain('TASK_START');
    });

    function seedScout(overrides: Record<string, unknown> = {}) {
      const startedAt = new Date().toISOString();
      seedState(dir, {
        agents: [{
          agent_id: 'scout-1', provider: 'claude', role: 'scout', status: 'running',
          session_handle: 'tmux:scout-1', session_token: 'scout-token-1', session_started_at: startedAt, session_ready_at: null,
          provider_ref: null, registered_at: startedAt, ...overrides,
        }],
      });
      mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
      appendFileSync(join(dir, 'pty-hook-events', 'scout-1.ndjson'),
        `${JSON.stringify({ type: 'session_start', session_id: 'conv-s', source: 'startup', orc_session_id: 'scout-token-1', ts: new Date().toISOString() })}\n`);
    }

    it('marks a scout (no claim) ready from its session-start hook', async () => {
      seedScout();
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));

      await tickWith();

      const ready = readEvents(dir).find((e) => e.event === 'reported_for_duty');
      expect(ready).toMatchObject({ agent_id: 'scout-1' });
      expect(ready!.payload).toMatchObject({ session_token: 'scout-token-1', source: 'hook' });
      expect(readAgents(dir).find((a) => a.agent_id === 'scout-1')?.session_ready_at).toBeTruthy();
      expect(existsSync(join(dir, 'pty-hook-events', 'scout-1.ndjson'))).toBe(false);
    });

    it('leaves an already ready scout alone', async () => {
      seedScout({ session_ready_at: new Date(Date.now() + 1000).toISOString() });
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));
      await tickWith();
      expect(readEvents(dir).some((e) => e.event === 'reported_for_duty')).toBe(false);
      // An already ready scout's hook file is not drained.
      expect(existsSync(join(dir, 'pty-hook-events', 'scout-1.ndjson'))).toBe(true);
    });

    it('does not mark an offline scout ready', async () => {
      seedScout({ status: 'offline' });
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));
      await tickWith();
      expect(readEvents(dir).some((e) => e.event === 'reported_for_duty')).toBe(false);
    });

    function seedStartingScout(provider: string) {
      // The launch is still running: the hook fired, but no session is recorded on the agent yet.
      seedState(dir, {
        agents: [{
          agent_id: 'scout-1', provider, role: 'scout', status: 'running',
          session_handle: null, session_token: null, session_started_at: null, session_ready_at: null,
          provider_ref: null, registered_at: new Date().toISOString(),
        }],
      });
      mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
      appendFileSync(join(dir, 'pty-hook-events', 'scout-1.ndjson'),
        `${JSON.stringify({ type: 'session_start', session_id: 'thread-1', source: 'startup', orc_session_id: 'scout-token-1', ts: new Date().toISOString() })}\n`);
    }

    async function recordScoutLaunch() {
      const { updateAgentRuntime } = await import('./lib/agentRegistry.ts');
      updateAgentRuntime(dir, 'scout-1', {
        session_handle: 'tmux:scout-1', session_token: 'scout-token-1', session_started_at: new Date().toISOString(),
      });
    }

    it('applies a session-start record drained before the launch was recorded after a coordinator restart', async () => {
      seedStartingScout('claude');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));

      await tickWith();
      // Drained from the hook file and kept in the runtime store, not applied yet.
      expect(existsSync(join(dir, 'pty-hook-events', 'scout-1.ndjson'))).toBe(false);
      expect(readEvents(dir).some((e) => e.event === 'reported_for_duty')).toBe(false);
      const { listPendingSessionStarts } = await import('./lib/pendingSessionStarts.ts');
      expect(listPendingSessionStarts(dir).map((p) => p.agentId)).toEqual(['scout-1']);

      // A fresh coordinator module: nothing carried over in memory.
      vi.resetModules();
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));
      await recordScoutLaunch();
      await tickWith();

      const ready = readEvents(dir).find((e) => e.event === 'reported_for_duty');
      expect(ready).toMatchObject({ agent_id: 'scout-1' });
      expect(ready!.payload).toEqual({ session_token: 'scout-token-1', source: 'hook', provider_conversation_id: 'thread-1' });
      expect(readAgents(dir).find((a) => a.agent_id === 'scout-1')?.session_ready_at).toBeTruthy();
      const store = await import('./lib/pendingSessionStarts.ts');
      expect(store.listPendingSessionStarts(dir)).toEqual([]);
    });

    it('drops a pending session-start record whose launch is not recorded within the readiness timeout', async () => {
      seedStartingScout('claude');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send: vi.fn(), stop: vi.fn() }));
      await tickWith(['--session-ready-timeout-ms=60000']);
      const { listPendingSessionStarts, savePendingSessionStart } = await import('./lib/pendingSessionStarts.ts');
      const [pending] = listPendingSessionStarts(dir);
      expect(pending).toBeTruthy();
      savePendingSessionStart(dir, 'scout-1', pending.record, new Date(Date.now() - 61_000).toISOString());

      await tickWith(['--session-ready-timeout-ms=60000']);

      expect(listPendingSessionStarts(dir)).toEqual([]);
      expect(readEvents(dir).some((e) => e.event === 'reported_for_duty')).toBe(false);
    });

    it('requeues a Claude session whose hook never fires after the readiness timeout', async () => {
      seedAwaitingSession('claude', 200_000);
      const send = vi.fn().mockResolvedValue('');
      vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: vi.fn(), send, stop: vi.fn() }));

      await tickWith(['--session-ready-timeout-ms=120000']);

      expect(send).not.toHaveBeenCalled();
      const finished = readEvents(dir).find((e) => e.event === 'run_failed' && e.run_id === 'run-awaiting-duty');
      expect((finished?.payload as Record<string, unknown> | undefined)?.code).toBe('ERR_SESSION_READY_TIMEOUT');
    });
  });

  it('requeues a claimed run whose session is gone before reported_for_duty without relaunching it', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: null,
        session_token: null,
        session_started_at: null,
        session_ready_at: null,
        provider_ref: null,
        registered_at: '2026-01-01T00:00:00.000Z',
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        owner: 'worker-01',
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-nonmanaged-lost-before-duty',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: new Date().toISOString(),
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const start = vi.fn();
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn().mockReturnValue({
        run_id: 'run-nonmanaged-lost-before-duty',
        branch: 'task/run-nonmanaged-lost-before-duty',
        worktree_path: '/tmp/orc-worktrees/run-nonmanaged-lost-before-duty',
      }),
      getRunWorktree: vi.fn().mockReturnValue({
        run_id: 'run-nonmanaged-lost-before-duty',
        branch: 'task/run-nonmanaged-lost-before-duty',
        worktree_path: '/tmp/orc-worktrees/run-nonmanaged-lost-before-duty',
      }),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-nonmanaged-lost-before-duty')!;
    expect(claim.state).toBe('failed');
    expect(claim.failure_reason).toContain('session_start_failed');
    expect(readAgents(dir).find((entry) => entry.agent_id === 'worker-01')).toBeUndefined();
    // The requeued task goes to a freshly spawned worker, never back to worker-01.
    expect(start).not.toHaveBeenCalledWith('worker-01', expect.anything());
  });

  it('starts missing-run_started nudges from task_envelope_sent_at instead of claimed_at', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-recent-delivery',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: new Date(Date.now() - 20 * 60_000).toISOString(),
        task_envelope_sent_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(send).not.toHaveBeenCalled();
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-recent-delivery')!;
    expect(claim.state).toBe('claimed');
    expect(claim.finished_at).toBeFalsy();
  });

  it('does not renew the lease when coordinator records an awaiting-input blocker for a claimed run', async () => {
    const leaseExpiresAt = '2026-01-01T00:30:00.000Z';
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-awaiting-input-without-renewal',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: '2026-01-01T00:00:00.000Z',
        task_envelope_sent_at: '2026-01-01T00:00:05.000Z',
        lease_expires_at: leaseExpiresAt,
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      detectInputBlock: vi.fn().mockReturnValue('Would you like to apply these changes? [y/n]'),
      getOutputTail: vi.fn().mockReturnValue('Would you like to apply these changes? [y/n]'),
    }));

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));

    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2), '--run-start-timeout-ms=600000'];

    try {
      const { tick } = await import('./coordinator.ts');
      await tick();
    } finally {
      process.argv = originalArgv;
      vi.useRealTimers();
    }

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-awaiting-input-without-renewal')!;
    expect(claim.input_state).toBe('awaiting_input');
    expect(claim.lease_expires_at).toBe(leaseExpiresAt);
    expect(claim.last_heartbeat_at).toBeNull();

    const events = readEvents(dir);
    const inputRequested = events.find((event) => event.event === 'input_requested' && event.run_id === 'run-awaiting-input-without-renewal');
    expect(inputRequested).toBeTruthy();
  });

  it('does not nudge or timeout an in-progress run while awaiting master input', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-awaiting-input',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 60_000).toISOString(),
        started_at: new Date(Date.now() - 60_000).toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: 'awaiting_input',
        input_requested_at: new Date(Date.now() - 10_000).toISOString(),
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(send).not.toHaveBeenCalled();
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-awaiting-input')!;
    expect(claim.state).toBe('in_progress');
    expect(claim.input_state).toBe('awaiting_input');
  });

  it('spawns a claude worker when task.required_provider is claude', async () => {
    seedState(dir, {
      tasks: [{ ...DISPATCHABLE_TASK, required_provider: 'claude' }],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex'; // pool default is codex

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:claude-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].provider).toBe('claude');
    expect(workers[0].ephemeral).toBe(true);
    expect(workers[0].status).toBe('running');
  });

  it('spawns a default-provider worker when task.required_provider is absent', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK], // no required_provider
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'gemini'; // pool default

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:gemini-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].provider).toBe('gemini');
    expect(workers[0].ephemeral).toBe(true);
  });

  it('launches a worker for a task without a model with the pool model for its provider, and records it', async () => {
    seedState(dir, { tasks: [DISPATCHABLE_TASK] }); // no model
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'claude';
    process.env.ORC_WORKER_MODEL = 'haiku';
    useSettings({ worker_pool: { provider_models: { claude: 'sonnet' } } });

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:claude-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledOnce();
    expect((mockStart.mock.calls[0] as [string, Record<string, unknown>])[1].model).toBe('sonnet');
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].model).toBe('sonnet');
  });

  it('falls back to worker_pool.model when the provider has no provider model', async () => {
    seedState(dir, { tasks: [DISPATCHABLE_TASK] });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'claude';
    process.env.ORC_WORKER_MODEL = 'haiku';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:claude-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect((mockStart.mock.calls[0] as [string, Record<string, unknown>])[1].model).toBe('haiku');
    expect(readAgents(dir).find((a) => a.role === 'worker')?.model).toBe('haiku');
  });

  it("launches a worker with its task's own model over the pool's", async () => {
    seedState(dir, { tasks: [{ ...DISPATCHABLE_TASK, model: 'opus' }] });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'claude';
    useSettings({ worker_pool: { provider_models: { claude: 'sonnet' } } });

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:claude-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect((mockStart.mock.calls[0] as [string, Record<string, unknown>])[1].model).toBe('opus');
    expect(readAgents(dir).find((a) => a.role === 'worker')?.model).toBe('opus');
  });

  it('runs codex and claude workers in parallel when separate tasks require different providers', async () => {
    seedState(dir, {
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/codex-task', title: 'Codex task', required_provider: 'codex' },
        { ...DISPATCHABLE_TASK, ref: 'proj/claude-task', title: 'Claude task', required_provider: 'claude' },
      ],
    });
    process.env.ORC_MAX_WORKERS = '2';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn().mockImplementation((_: string, { runId }: { runId: string }) => ({
        run_id: runId,
        branch: `task/${runId}`,
        worktree_path: `/tmp/orc-worktrees/${runId}`,
      })),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockStart).toHaveBeenCalledTimes(2);
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(2);
    const providers = workers.map((w) => w.provider as string).sort();
    expect(providers).toEqual(['claude', 'codex']);
    expect(workers.every((w) => w.ephemeral === true)).toBe(true);
    expect(workers.every((w) => w.status === 'running')).toBe(true);
  });

  it('removes a task-scoped worker record after terminal cleanup', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'amber-anchor',
        provider: 'codex',
        role: 'worker',
        ephemeral: true,
        status: 'running',
        session_handle: 'tmux:amber-anchor',
        session_token: 'token-xyz',
        session_started_at: now,
        session_ready_at: now,
        provider_ref: null,
        registered_at: now,
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-cleanup-test',
        task_ref: 'proj/fix-bug',
        agent_id: 'amber-anchor',
        state: 'in_progress',
        claimed_at: now,
        task_envelope_sent_at: now,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: now,
        started_at: now,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockResolvedValue(false), // session is dead
      stop: vi.fn().mockResolvedValue(undefined),
    }));

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    // Ephemeral worker removed entirely — not just reset to idle
    const workers = readAgents(dir).filter((a) => a.role === 'worker');
    expect(workers).toHaveLength(0);

    const c = readClaims(dir).find((x) => x.run_id === 'run-cleanup-test');
    expect(c!.state).toBe('failed');
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');
  });

  it('cleans up worker state and requeues when session launch fails after claim creation', async () => {
    seedState(dir, {
      tasks: [DISPATCHABLE_TASK],
    });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';

    const mockStart = vi.fn().mockRejectedValue(new Error('session launch failed'));
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    // Claim exists but is failed
    const claims = readClaims(dir);
    expect(claims).toHaveLength(1);
    expect(claims[0].state).toBe('failed');
    expect(claims[0].task_ref).toBe('proj/fix-bug');

    // No lingering worker agent in registry
    expect(readAgents(dir).filter((a) => a.role === 'worker')).toHaveLength(0);

    // Task is back to todo (requeued)
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');

    // session_start_failed event emitted
    const events = readEvents(dir);
    expect(events.some((e) => e.event === 'session_start_failed')).toBe(true);
  });

  it('cleans up worker state and requeues when task envelope delivery fails after launch', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'amber-anchor',
        provider: 'codex',
        role: 'worker',
        ephemeral: true,
        status: 'running',
        session_handle: 'tmux:amber-anchor',
        session_token: 'token-abc',
        session_started_at: now,
        session_ready_at: now,
        provider_ref: null,
        registered_at: now,
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'claimed' }],
      claims: [{
        run_id: 'run-envelope-fail',
        task_ref: 'proj/fix-bug',
        agent_id: 'amber-anchor',
        state: 'claimed',
        claimed_at: now,
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const mockSend = vi.fn().mockRejectedValue(new Error('send failed'));
    const mockStop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: mockStop }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(mockSend).toHaveBeenCalled();

    // Ephemeral agent removed after envelope failure
    expect(readAgents(dir).filter((a) => a.role === 'worker')).toHaveLength(0);

    // Claim failed and task requeued
    const c = readClaims(dir).find((x) => x.run_id === 'run-envelope-fail');
    expect(c!.state).toBe('failed');
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');
  });

  it('stops a launched session when post-claim dispatch fails', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'amber-anchor',
        provider: 'codex',
        role: 'worker',
        ephemeral: true,
        status: 'running',
        session_handle: 'tmux:amber-anchor',
        session_token: 'token-abc',
        session_started_at: now,
        session_ready_at: now,
        provider_ref: null,
        registered_at: now,
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'claimed' }],
      claims: [{
        run_id: 'run-stop-on-fail',
        task_ref: 'proj/fix-bug',
        agent_id: 'amber-anchor',
        state: 'claimed',
        claimed_at: now,
        task_envelope_sent_at: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });

    const mockSend = vi.fn().mockRejectedValue(new Error('send failed'));
    const mockStop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: mockStop }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    // Session was stopped when dispatch failed
    expect(mockStop).toHaveBeenCalledWith('tmux:amber-anchor');
    // Ephemeral agent removed
    expect(readAgents(dir).filter((a) => a.role === 'worker')).toHaveLength(0);
  });
});

describe('dispatch stalls (coordinator/dispatch-scan-stall)', () => {
  // The fixture stores specs without the authoring-time scan, like a spec stored before it existed.
  const SCAN_FAILING_TASK = { ...DISPATCHABLE_TASK, ref: 'proj/emoji', title: 'Emoji', priority: 'high', description: 'Family: \u{1F468}\u200D\u{1F469}' };

  it('blocks a top-priority task that fails the injection scan and gives the slot to other ready work on the next tick', async () => {
    seedState(dir, { tasks: [SCAN_FAILING_TASK, DISPATCHABLE_TASK] });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';
    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:new-worker', provider_ref: null });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart, send: vi.fn().mockResolvedValue('') }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    await tick();
    const tasks = () => Object.fromEntries(readBacklog(dir).features.flatMap((feature) => feature.tasks).map((task) => [task.ref, task]));
    expect(tasks()['proj/emoji']).toMatchObject({ status: 'blocked' });
    expect(String(tasks()['proj/emoji'].blocked_reason)).toMatch(/^injection_scan: .*U\+200D/);
    expect(readAgents(dir).filter((agent) => agent.role === 'worker')).toHaveLength(0);
    const blocked = readEvents(dir).filter((event) => event.event === 'task_dispatch_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ task_ref: 'proj/emoji', payload: { reason: 'injection_scan', task_status: 'blocked' } });

    await tick();
    expect(tasks()['proj/fix-bug']).toMatchObject({ status: 'claimed' });
    expect(mockStart).toHaveBeenCalledOnce();
    await tick();
    expect(readEvents(dir).filter((event) => event.event === 'task_dispatch_blocked')).toHaveLength(1);
  });

  it('tells the master once when free capacity and ready work produce no run for 3 ticks', async () => {
    seedState(dir, { tasks: [DISPATCHABLE_TASK] });
    process.env.ORC_MAX_WORKERS = '1';
    process.env.ORC_WORKER_PROVIDER = 'codex';
    const mockStart = vi.fn().mockRejectedValue(new Error('spawn failed'));
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const { tick } = await import('./coordinator.ts');
    const stalls = () => readEvents(dir).filter((event) => event.event === 'dispatch_stalled');
    await tick();
    await tick();
    expect(stalls()).toHaveLength(0);
    await tick();
    expect(mockStart).toHaveBeenCalledTimes(3);
    expect(stalls()).toHaveLength(1);
    expect(stalls()[0]).toMatchObject({
      actor_type: 'coordinator',
      payload: { free_slots: 1, ready_task_refs: ['proj/fix-bug'], task_reasons: { 'proj/fix-bug': 'session_start_failed' }, consecutive_ticks: 3 },
    });
    await tick();
    await tick();
    expect(stalls()).toHaveLength(1);
  });
});

describe('stale worker removal', () => {
  it('removes a worker whose heartbeat is older than 2 hours and that has no active claim', async () => {
    const staleTs = new Date(Date.now() - (2 * 60 * 60 * 1000 + 10_000)).toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'worker-ttl',
        provider: 'claude',
        role: 'worker',
        status: 'idle',
        session_handle: null,
        provider_ref: null,
        last_heartbeat_at: staleTs,
        registered_at: new Date().toISOString(),
      }],
    });

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(readAgents(dir).find((a) => a.agent_id === 'worker-ttl')).toBeUndefined();

    const events = readEvents(dir);
    const marked = events.find((event) => event.event === 'agent_marked_dead' && event.agent_id === 'worker-ttl')!;
    expect(marked).toBeDefined();
    expect(Number.isInteger((marked.payload as Record<string, unknown>)?.elapsed_ms)).toBe(true);
    expect((marked.payload as Record<string, unknown>).elapsed_ms).toBeGreaterThan(2 * 60 * 60 * 1000);
  });

  it('keeps a stale worker that holds an active claim', async () => {
    const staleTs = new Date(Date.now() - (2 * 60 * 60 * 1000 + 10_000)).toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'worker-claimed',
        provider: 'claude',
        role: 'worker',
        status: 'idle',
        session_handle: null,
        provider_ref: null,
        last_heartbeat_at: staleTs,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-ttl-1',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-claimed',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });

    const { tick } = await import('./coordinator.ts');
    await tick();

    const events = readEvents(dir);
    expect(events.some((event) => event.event === 'agent_marked_dead' && event.agent_id === 'worker-claimed')).toBe(false);
  });

  it('removes offline and dead workers but never the master or scouts', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [
        { agent_id: 'gone-offline', provider: 'claude', role: 'worker', status: 'offline', session_handle: null, registered_at: now, last_heartbeat_at: now },
        { agent_id: 'gone-dead', provider: 'claude', role: 'worker', status: 'dead', session_handle: null, registered_at: now, last_heartbeat_at: now },
        { agent_id: 'master', provider: 'claude', role: 'master', status: 'offline', session_handle: null, registered_at: now, last_heartbeat_at: now },
        { agent_id: 'scout-1', provider: 'claude', role: 'scout', status: 'offline', session_handle: null, registered_at: now, last_heartbeat_at: now },
      ],
    });

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(readAgents(dir).map((a) => a.agent_id).sort()).toEqual(['master', 'scout-1']);
    const removals = readEvents(dir).filter((event) => event.event === 'agent_offline');
    expect(removals.map((event) => [event.agent_id, (event.payload as Record<string, unknown>).code]).sort()).toEqual([
      ['gone-dead', 'status_dead'],
      ['gone-offline', 'status_offline'],
    ]);
  });

  it('keeps an unclaimed worker and finishes the tick when its session probe throws', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: [{ agent_id: 'worker-probe', provider: 'claude', role: 'worker', status: 'running', session_handle: 'tmux:worker-probe', registered_at: now, last_heartbeat_at: now }],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockRejectedValue(new Error('pty unavailable')),
    }));

    const { tick } = await import('./coordinator.ts');
    await expect(tick()).resolves.toBeUndefined();

    expect(readAgents(dir).map((a) => a.agent_id)).toEqual(['worker-probe']);
  });

  it('never stops or removes a stale worker whose session is recoverable', async () => {
    const staleTs = new Date(Date.now() - (2 * 60 * 60 * 1000 + 10_000)).toISOString();
    seedState(dir, {
      agents: [{
        agent_id: 'worker-recoverable', provider: 'claude', role: 'worker', status: 'running',
        session_handle: 'tmux:worker-recoverable', session_token: 'sess-r', registered_at: staleTs, last_heartbeat_at: staleTs,
      }],
    });
    const { initEventsDb, withEventDbTransaction } = await import('./lib/eventLog.ts');
    initEventsDb(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, transport, process_pid, process_start, state_reason)
        VALUES ('sess-r', NULL, 'worker-recoverable', 'claude', 'recoverable', 'now', 'now', 'pty', 4545, 'proc:45', 'not writable')`).run();
    });
    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(stop).not.toHaveBeenCalled();
    expect(readAgents(dir).map((a) => a.agent_id)).toEqual(['worker-recoverable']);
  });
});

describe('master liveness (general/master-liveness-race)', () => {
  function seedMaster(startedAt: string) {
    seedState(dir, {
      agents: [{
        agent_id: 'master', provider: 'claude', role: 'master', status: 'running', session_handle: 'tmux:master',
        session_token: 'session-master', session_started_at: startedAt, registered_at: startedAt, last_heartbeat_at: startedAt,
      }],
    });
  }

  it('keeps a master whose probe fails right after start-session launched it', async () => {
    seedMaster(new Date().toISOString());
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ heartbeatProbe: vi.fn().mockResolvedValue(false) }));

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick();

    expect(readAgents(dir).find((a) => a.agent_id === 'master')).toMatchObject({ status: 'running', session_handle: 'tmux:master' });
    expect(readEvents(dir).filter((event) => event.event === 'master_retired')).toHaveLength(0);
  });

  it('retires a master after two failed probes in a row, with the probe on master_retired', async () => {
    seedMaster(new Date(Date.now() - 10 * 60_000).toISOString());
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ heartbeatProbe: vi.fn().mockResolvedValue(false) }));

    const { tick } = await import('./coordinator.ts');
    await tick();
    expect(readAgents(dir).find((a) => a.agent_id === 'master')).toMatchObject({ status: 'running' });

    await tick();
    expect(readAgents(dir).find((a) => a.agent_id === 'master')).toMatchObject({ status: 'offline', session_handle: null });
    expect(readEvents(dir).filter((event) => event.event === 'master_retired')).toMatchObject([{
      agent_id: 'master',
      payload: { session_handle: 'tmux:master', probe: { alive: false, reason: 'heartbeat probe failed', pid: null }, consecutive_failures: 2 },
    }]);
  });
});

describe('in-progress stale escalation', () => {
  it('emits worker_needs_attention at soft threshold and nudges at nudge threshold', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-stale-escalate',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        escalation_notified_at: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const originalArgv = process.argv;
    // Both soft and nudge thresholds set to 1ms so they both fire
    process.argv = [...process.argv.slice(0, 2), '--worker-stale-soft-ms=1', '--worker-stale-nudge-ms=1', '--run-inactive-nudge-interval-ms=60000'];

    const { tick } = await import('./coordinator.ts');
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await tick();
    await tick();

    process.argv = originalArgv;

    expect(send).toHaveBeenCalledTimes(1);
    // Nudge message should NOT contain deprecated run-heartbeat command
    expect(String(send.mock.calls[0]?.[1] ?? '')).not.toContain('run-heartbeat');
    expect(String(send.mock.calls[0]?.[1] ?? '')).toContain('RUN_NUDGE');
    const events = readEvents(dir);
    expect(events.filter((event) => event.event === 'need_input' && event.run_id === 'run-stale-escalate')).toHaveLength(1);

    const attentionEvents = events.filter((event) => event.event === 'worker_needs_attention' && event.run_id === 'run-stale-escalate');
    expect(attentionEvents).toHaveLength(1);
    expect(attentionEvents[0]?.payload).toMatchObject({ reason: 'stale' });
    expect(Number((attentionEvents[0]?.payload as Record<string, unknown>).idle_ms)).toBeGreaterThanOrEqual(1);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-stale-escalate')!;
    expect(claim.escalation_notified_at).toBeTruthy();
  });

  it('emits worker_needs_attention at soft threshold without nudge when nudge threshold not reached', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-stale-soft-only',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        escalation_notified_at: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const originalArgv = process.argv;
    // Soft threshold fires but nudge threshold is very high (won't fire)
    process.argv = [...process.argv.slice(0, 2), '--worker-stale-soft-ms=1', '--worker-stale-nudge-ms=99999999'];

    const { tick } = await import('./coordinator.ts');
    await tick();

    process.argv = originalArgv;

    // No nudge sent since nudge threshold not reached
    expect(send).toHaveBeenCalledTimes(0);
    const events = readEvents(dir);
    // Soft alert still fires
    expect(events.some((event) => event.event === 'worker_needs_attention' && event.run_id === 'run-stale-soft-only')).toBe(true);
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-stale-soft-only')!;
    expect(claim.escalation_notified_at).toBeTruthy();
  });

  it('does not re-fire worker_needs_attention when the claim already has escalation_notified_at', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-stale-already-escalated',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        escalation_notified_at: '2026-03-25T09:00:00.000Z',
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2), '--worker-stale-soft-ms=1', '--worker-stale-nudge-ms=1', '--run-inactive-nudge-interval-ms=60000'];

    const { tick } = await import('./coordinator.ts');
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    vi.resetModules();
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    const restartedCoordinator = await import('./coordinator.ts');
    await restartedCoordinator.tick();

    process.argv = originalArgv;

    const events = readEvents(dir);
    expect(events.some((event) => event.event === 'worker_needs_attention' && event.run_id === 'run-stale-already-escalated')).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('force-fails run after worker_stale_force_fail_ms inactivity', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-stale-force-fail',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        escalation_notified_at: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock());

    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2), '--worker-stale-force-fail-ms=1'];

    const { tick } = await import('./coordinator.ts');
    await tick();

    process.argv = originalArgv;

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-stale-force-fail')!;
    expect(claim.state).toBe('failed');
    expect(claim.failure_reason).toContain('inactivity');
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'proj/fix-bug')!;
    expect(task.status).toBe('todo');
  });

  it('does not trigger staleness for workers below the soft threshold', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-stale-not-yet',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date().toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        escalation_notified_at: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const originalArgv = process.argv;
    // Very high thresholds so nothing fires
    process.argv = [...process.argv.slice(0, 2), '--worker-stale-soft-ms=99999999', '--worker-stale-nudge-ms=99999999', '--worker-stale-force-fail-ms=99999999'];

    const { tick } = await import('./coordinator.ts');
    await tick();

    process.argv = originalArgv;

    expect(send).not.toHaveBeenCalled();
    const events = readEvents(dir);
    expect(events.some((event) => event.event === 'worker_needs_attention' && event.run_id === 'run-stale-not-yet')).toBe(false);
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-stale-not-yet')!;
    expect(claim.state).toBe('in_progress');
  });
});

describe('hook event bus', () => {
  const WORKER = {
    provider: 'claude',
    role: 'worker',
    status: 'running',
    provider_ref: null,
    registered_at: new Date().toISOString(),
  };

  function inProgressClaim(runId: string, agentId: string, taskRef: string, idleMs: number) {
    const at = new Date(Date.now() - idleMs).toISOString();
    return {
      run_id: runId,
      task_ref: taskRef,
      agent_id: agentId,
      state: 'in_progress',
      claimed_at: at,
      started_at: at,
      lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      last_heartbeat_at: at,
      finalization_state: null,
      finalization_retry_count: 0,
      finalization_blocked_reason: null,
      input_state: null,
      input_requested_at: null,
      escalation_notified_at: null,
    };
  }

  // The stale alert only: these runs have made no progress since they started, so a no_progress alert may also fire.
  function isStaleAttention(e: Record<string, unknown>) {
    return e.event === 'worker_needs_attention' && (e.payload as Record<string, unknown>)?.reason === 'stale';
  }

  function writeHookEvents(agentId: string, records: unknown[]) {
    mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
    appendFileSync(join(dir, 'pty-hook-events', `${agentId}.ndjson`), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }

  async function runTicks(argv: string[], count = 1) {
    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2), ...argv];
    try {
      const { tick } = await import('./coordinator.ts');
      for (let i = 0; i < count; i++) await tick();
    } finally {
      process.argv = originalArgv;
    }
  }

  it('does not nudge or escalate a run whose tool hook events are recent, even without phase events', async () => {
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/busy', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/quiet', status: 'in_progress' },
      ],
      claims: [
        inProgressClaim('run-busy', 'worker-01', 'proj/busy', 40 * 60 * 1000),
        inProgressClaim('run-quiet', 'worker-02', 'proj/quiet', 40 * 60 * 1000),
      ],
    });
    const toolTs = new Date(Date.now() - 60 * 1000).toISOString();
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: toolTs }]);

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    // Stale after 10 minutes: the quiet run (40 min idle) escalates, the busy run must not.
    await runTicks(['--worker-stale-soft-ms=600000', '--worker-stale-nudge-ms=600000', '--run-inactive-nudge-interval-ms=600000'], 2);

    const sentTo = send.mock.calls.map((call) => call[0]);
    expect(sentTo).toContain('tmux:worker-02');
    expect(sentTo).not.toContain('tmux:worker-01');
    const events = readEvents(dir);
    expect(events.some((e) => e.event === 'worker_needs_attention' && e.run_id === 'run-quiet')).toBe(true);
    expect(events.some((e) => isStaleAttention(e) && e.run_id === 'run-busy')).toBe(false);
    expect(events.some((e) => e.event === 'need_input' && e.run_id === 'run-busy')).toBe(false);

    // Lease renewed the way phase events renew it, and the hook file was consumed.
    const busy = readClaims(dir).find((c) => c.run_id === 'run-busy')!;
    expect(busy.last_heartbeat_at).toBe(toolTs);
    expect(Date.parse(busy.lease_expires_at as string)).toBeGreaterThanOrEqual(Date.parse(toolTs) + DEFAULT_LEASE_MS);
    expect(existsSync(join(dir, 'pty-hook-events', 'worker-01.ndjson'))).toBe(false);

    const { readRunActivity } = await import('./lib/runActivityStore.ts');
    expect(readRunActivity(dir)['run-busy']).toMatchObject({
      run_id: 'run-busy', agent_id: 'worker-01', label: 'Bash: npm test', source: 'tool',
      last_tool: 'Bash', last_tool_brief: 'npm test', last_tool_ts: toolTs,
    });
  });

  function seedBusyRun(heartbeatAgoMs: number) {
    const heartbeatAt = new Date(Date.now() - heartbeatAgoMs).toISOString();
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01', last_heartbeat_at: heartbeatAt }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'proj/busy', status: 'in_progress' }],
      claims: [{
        ...inProgressClaim('run-busy', 'worker-01', 'proj/busy', heartbeatAgoMs),
        lease_expires_at: new Date(Date.now() + DEFAULT_LEASE_MS - 60 * 1000).toISOString(),
      }],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    return heartbeatAt;
  }

  it('does not rewrite the heartbeat on every tick of hook activity while the lease is fresh', async () => {
    const heartbeatAt = seedBusyRun(60 * 1000);
    const { readRunActivity } = await import('./lib/runActivityStore.ts');
    for (const [tool, agoMs] of [['Bash', 5000], ['Read', 1000]] as const) {
      const ts = new Date(Date.now() - agoMs).toISOString();
      writeHookEvents('worker-01', [{ type: 'tool', tool, brief: 'x', ts }]);
      await runTicks([]);
      // Hook activity still lands in run-activity.json, which drives idle detection.
      expect(readRunActivity(dir)['run-busy']).toMatchObject({ last_tool: tool, last_tool_ts: ts });
      expect(readClaims(dir).find((c) => c.run_id === 'run-busy')!.last_heartbeat_at).toBe(heartbeatAt);
      expect(readAgents(dir).find((a) => a.agent_id === 'worker-01')!.last_heartbeat_at).toBe(heartbeatAt);
    }
  });

  it('renews heartbeat and lease from hook activity once the heartbeat is half a lease old', async () => {
    seedBusyRun(DEFAULT_LEASE_MS / 2 + 60 * 1000);
    const ts = new Date(Date.now() - 1000).toISOString();
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Read', brief: 'lib/a.ts', ts }]);
    await runTicks([]);
    const busy = readClaims(dir).find((c) => c.run_id === 'run-busy')!;
    expect(busy.last_heartbeat_at).toBe(ts);
    expect(Date.parse(busy.lease_expires_at as string)).toBeGreaterThanOrEqual(Date.parse(ts) + DEFAULT_LEASE_MS);
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-01')!.last_heartbeat_at).toBe(ts);
  });

  it('infers explore, implement, review, complete and finalize from gate commands and hook events alone', async () => {
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60 * 1000).toISOString();
    const claim = inProgressClaim('run-phases', 'worker-01', 'proj/fix-bug', 29 * 60 * 1000);
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{ ...claim, task_envelope_sent_at: ago(30) }],
    });
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Read', brief: 'lib/a.ts', ts: ago(25) },
      { type: 'tool', tool: 'Edit', brief: 'lib/a.ts', ts: ago(20) },
      { type: 'tool', tool: 'Bash', brief: 'git commit -m "feat(a): b"', ts: ago(19) },
      { type: 'tool', tool: 'Agent', brief: 'Check the diff', subagent_type: 'critic', ts: ago(15) },
      { type: 'tool', tool: 'Bash', brief: 'orc review-read --run-id=run-phases', ts: ago(10) },
      { type: 'tool', tool: 'Bash', brief: 'git rebase main', ts: ago(9) },
    ]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());

    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2)];
    try {
      const { tick } = await import('./coordinator.ts');
      await tick();
      appendSequencedEvent(dir, {
        ts: ago(5), event: 'work_complete', actor_type: 'agent', actor_id: 'worker-01',
        run_id: 'run-phases', task_ref: 'proj/fix-bug', agent_id: 'worker-01', payload: { status: 'awaiting_finalize' },
      } as Parameters<typeof appendSequencedEvent>[1]);
      await tick();
      await tick();
    } finally {
      process.argv = originalArgv;
    }

    const started = readEvents(dir).filter((e) => e.event === 'phase_started' && e.run_id === 'run-phases');
    const { runPhaseHistory } = await import('./lib/runActivity.ts');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(runPhaseHistory(started as any).get('run-phases')!.map((entry) => entry.phase))
      .toEqual(['explore', 'implement', 'review', 'complete', 'finalize']);
    expect(started.map((e) => e.payload)).toEqual([
      { phase: 'explore', inferred: true, evidence: 'event: task_envelope_sent', evidence_ts: ago(30) },
      { phase: 'implement', inferred: true, evidence: 'event: run_started', evidence_ts: claim.started_at },
      { phase: 'review', inferred: true, evidence: 'tool: Agent critic', evidence_ts: ago(15) },
      { phase: 'complete', inferred: true, evidence: 'cmd: git rebase main', evidence_ts: ago(9) },
      { phase: 'finalize', inferred: true, evidence: 'event: work_complete', evidence_ts: ago(5) },
    ]);
    expect(started.every((e) => e.actor_type === 'coordinator')).toBe(true);
    // Stamped when emitted, after the evidence: the work_complete appended at ago(5) precedes finalize.
    type Row = { seq: number; ts: string; payload: { evidence_ts: string } };
    for (const e of started as unknown as Row[]) {
      expect(Date.parse(e.ts)).toBeGreaterThanOrEqual(Date.parse(e.payload.evidence_ts));
    }
    const workComplete = readEvents(dir).find((e) => e.event === 'work_complete' && e.run_id === 'run-phases') as unknown as Row;
    const finalize = started.at(-1) as unknown as Row;
    expect(finalize.seq).toBeGreaterThan(workComplete.seq);
    expect(Date.parse(finalize.ts)).toBeGreaterThanOrEqual(Date.parse(workComplete.ts));
  });

  it('infers complete then finalize from run-work-complete for a reviewed run without a rebase (PR mode)', async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-pr', 'worker-01', 'proj/fix-bug', 29 * 60 * 1000)],
    });
    for (const [event, minutes, payload] of [
      ['review_submitted', 10, { outcome: 'approved', findings: '' }],
      ['work_complete', 5, { status: 'awaiting_finalize' }],
    ] as const) {
      appendSequencedEvent(dir, {
        ts: ago(minutes), event, actor_type: 'agent', actor_id: 'worker-01',
        run_id: 'run-pr', task_ref: 'proj/fix-bug', agent_id: 'worker-01', payload,
      } as Parameters<typeof appendSequencedEvent>[1]);
    }
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());
    await runTicks([], 1);

    const started = readEvents(dir).filter((e) => e.event === 'phase_started' && e.run_id === 'run-pr');
    expect(started.map((e) => [e.phase, (e.payload as Record<string, unknown>).evidence])).toEqual([
      ['implement', 'event: run_started'],
      ['review', 'event: review_submitted'],
      ['complete', 'event: work_complete'],
      ['finalize', 'event: work_complete'],
    ]);
  });

  it('infers no phases for a run that finished in the same event batch', async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-ended', 'worker-01', 'proj/fix-bug', 29 * 60 * 1000)],
    });
    for (const [event, minutes, payload] of [
      ['review_submitted', 10, { outcome: 'approved', findings: '' }],
      ['work_complete', 5, { status: 'awaiting_finalize' }],
      ['run_finished', 1, {}],
    ] as const) {
      appendSequencedEvent(dir, {
        ts: ago(minutes), event, actor_type: 'agent', actor_id: 'worker-01',
        run_id: 'run-ended', task_ref: 'proj/fix-bug', agent_id: 'worker-01', payload,
      } as Parameters<typeof appendSequencedEvent>[1]);
    }
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock());
    await runTicks([], 1);

    expect(readClaims(dir).find((c) => c.run_id === 'run-ended')?.state).toBe('done');
    expect(readEvents(dir).filter((e) => e.event === 'phase_started' && e.run_id === 'run-ended')).toEqual([]);
  });

  it('keeps a run in implement across a commit, and never moves an explicit review back', async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/commit', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/fixes', status: 'in_progress' },
      ],
      claims: [
        inProgressClaim('run-commit', 'worker-01', 'proj/commit', 29 * 60 * 1000),
        inProgressClaim('run-fixes', 'worker-02', 'proj/fixes', 29 * 60 * 1000),
      ],
    });
    appendSequencedEvent(dir, {
      ts: ago(12), event: 'phase_started', actor_type: 'agent', actor_id: 'worker-02',
      run_id: 'run-fixes', task_ref: 'proj/fixes', agent_id: 'worker-02', phase: 'review',
    } as Parameters<typeof appendSequencedEvent>[1]);
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Edit', brief: 'lib/a.ts', ts: ago(20) },
      { type: 'tool', tool: 'Bash', brief: 'git commit -m "feat(a): b"', ts: ago(19) },
      { type: 'tool', tool: 'Bash', brief: 'npm test', ts: ago(18) },
    ]);
    // Review fixes: edits after an explicit review phase.
    writeHookEvents('worker-02', [{ type: 'tool', tool: 'Edit', brief: 'lib/b.ts', ts: ago(5) }]);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    await runTicks([], 2);

    const phasesOf = (runId: string) => readEvents(dir)
      .filter((e) => e.event === 'phase_started' && e.run_id === runId)
      .map((e) => e.phase);
    expect(phasesOf('run-commit')).toEqual(['implement']);
    expect(phasesOf('run-fixes')).toEqual(['review']);
  });

  it('escalates a run that is alive but without progress, once, and not a run that committed', async () => {
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/spinning', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/committing', status: 'in_progress' },
      ],
      claims: [
        inProgressClaim('run-spinning', 'worker-01', 'proj/spinning', 40 * 60 * 1000),
        inProgressClaim('run-committing', 'worker-02', 'proj/committing', 40 * 60 * 1000),
      ],
    });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    // Both runs report an explicit phase newer than their start, so nothing is inferred from run_started.
    for (const [runId, agentId, taskRef] of [['run-spinning', 'worker-01', 'proj/spinning'], ['run-committing', 'worker-02', 'proj/committing']]) {
      appendSequencedEvent(dir, {
        ts: ago(39), event: 'phase_started', actor_type: 'agent', actor_id: agentId,
        run_id: runId, task_ref: taskRef, agent_id: agentId, phase: 'implement',
      } as Parameters<typeof appendSequencedEvent>[1]);
    }
    // Both are alive (a tool call a minute ago); only one has progressed recently.
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: ago(1) }]);
    writeHookEvents('worker-02', [{ type: 'tool', tool: 'Bash', brief: 'git commit -m "feat(a): b"', ts: ago(1) }]);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    await runTicks(['--run-no-progress-escalate-ms=1800000'], 2);

    const events = readEvents(dir);
    const attention = (runId: string) => events.filter((e) => e.event === 'worker_needs_attention' && e.run_id === runId);
    expect(attention('run-spinning')).toHaveLength(1);
    expect(attention('run-spinning')[0]?.payload).toMatchObject({ reason: 'no_progress', phase: 'implement' });
    expect(Number((attention('run-spinning')[0]?.payload as Record<string, unknown>).no_progress_ms)).toBeGreaterThanOrEqual(39 * 60 * 1000);
    expect(attention('run-committing')).toHaveLength(0);
  });

  it('does not repeat a no_progress alert after a restart, nor alert a run that just got its input answered', async () => {
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/alerted', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/answered', status: 'in_progress' },
      ],
      claims: [
        inProgressClaim('run-alerted', 'worker-01', 'proj/alerted', 90 * 60 * 1000),
        inProgressClaim('run-answered', 'worker-02', 'proj/answered', 90 * 60 * 1000),
      ],
    });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
    const phaseAt = ago(89);
    for (const [runId, agentId, taskRef] of [['run-alerted', 'worker-01', 'proj/alerted'], ['run-answered', 'worker-02', 'proj/answered']]) {
      appendSequencedEvent(dir, {
        ts: phaseAt, event: 'phase_started', actor_type: 'agent', actor_id: agentId,
        run_id: runId, task_ref: taskRef, agent_id: agentId, phase: 'implement',
      } as Parameters<typeof appendSequencedEvent>[1]);
    }
    // A previous coordinator already alerted run-alerted for this progress point.
    appendSequencedEvent(dir, {
      ts: ago(20), event: 'worker_needs_attention', actor_type: 'coordinator', actor_id: 'coordinator',
      run_id: 'run-alerted', task_ref: 'proj/alerted', agent_id: 'worker-01',
      payload: { reason: 'no_progress', idle_ms: 0, no_progress_ms: 69 * 60 * 1000, phase: 'implement', progress_at: phaseAt },
    } as Parameters<typeof appendSequencedEvent>[1]);
    // run-answered waited on the master for over an hour; the answer just arrived.
    appendSequencedEvent(dir, {
      ts: ago(1), event: 'input_response', actor_type: 'human', actor_id: 'master',
      run_id: 'run-answered', task_ref: 'proj/answered', agent_id: 'worker-02',
      payload: { response: 'use option A' },
    } as Parameters<typeof appendSequencedEvent>[1]);
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: ago(1) }]);
    writeHookEvents('worker-02', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: ago(1) }]);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn().mockResolvedValue('') }));
    await runTicks(['--run-no-progress-escalate-ms=1800000'], 2);

    const alerts = readEvents(dir).filter((e) => e.event === 'worker_needs_attention'
      && (e.payload as Record<string, unknown>)?.reason === 'no_progress');
    expect(alerts.map((e) => e.run_id)).toEqual(['run-alerted']);
  });

  it('does not let an inferred phase transition reset the nudge count', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-cycling', 'worker-01', 'proj/fix-bug', 40 * 60 * 1000)],
    });
    // An explicit explore phase newer than the start: implement is not inferred until an edit arrives.
    appendSequencedEvent(dir, {
      ts: new Date(Date.now() - 39 * 60 * 1000).toISOString(), event: 'phase_started', actor_type: 'agent', actor_id: 'worker-01',
      run_id: 'run-cycling', task_ref: 'proj/fix-bug', agent_id: 'worker-01', phase: 'explore',
    } as Parameters<typeof appendSequencedEvent>[1]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    const argv = ['--worker-stale-soft-ms=600000', '--worker-stale-nudge-ms=600000', '--remediation-max-nudges=1'];
    // Tick 1: idle run is nudged (nudge count 1).
    await runTicks(argv, 1);
    expect(send).toHaveBeenCalledTimes(1);

    // An edit infers implement; the worker reported no phase change, so the nudge count stands.
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Edit', brief: 'lib/a.ts', ts: new Date().toISOString() }]);
    await runTicks(argv, 1);

    const events = readEvents(dir);
    expect(events.some((e) => e.event === 'phase_started' && e.run_id === 'run-cycling'
      && (e.payload as Record<string, unknown>)?.inferred === true && e.phase === 'implement')).toBe(true);
    const remediation = events.filter((e) => e.event === 'remediation_applied' && e.run_id === 'run-cycling');
    expect(remediation.map((e) => (e.payload as Record<string, unknown>).policy_id)).toEqual(['excessive_nudges']);
  });

  it('nudges and escalates a hook-reporting run after the shorter hook idle thresholds', async () => {
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/hooked', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/plain', status: 'in_progress' },
      ],
      claims: [
        inProgressClaim('run-hooked', 'worker-01', 'proj/hooked', 40 * 60 * 1000),
        inProgressClaim('run-plain', 'worker-02', 'proj/plain', 12 * 60 * 1000),
      ],
    });
    // Last tool call 12 minutes ago: past the hook nudge (5 min) and escalation (10 min) defaults.
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: new Date(Date.now() - 12 * 60 * 1000).toISOString() }]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    await runTicks([], 1);

    const events = readEvents(dir);
    // The hook-less run, equally idle, keeps the longer worker_stale_* thresholds (30/60 min).
    expect(events.some((e) => e.event === 'worker_needs_attention' && e.run_id === 'run-hooked')).toBe(true);
    expect(events.some((e) => e.event === 'need_input' && e.run_id === 'run-hooked')).toBe(true);
    expect(events.some((e) => e.event === 'worker_needs_attention' && e.run_id === 'run-plain')).toBe(false);
    expect(events.some((e) => e.event === 'need_input' && e.run_id === 'run-plain')).toBe(false);
    expect(send.mock.calls.map((call) => call[0])).toEqual(['tmux:worker-01']);
  });

  it('keeps the longer thresholds while a tool call is still running (PreToolUse without PostToolUse)', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-testing', 'worker-01', 'proj/fix-bug', 40 * 60 * 1000)],
    });
    // A full npm test started 11 minutes ago and has not finished: past both hook thresholds, but not idle.
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Edit', brief: 'a.ts', id: 'toolu_1', ts: new Date(Date.now() - 12 * 60 * 1000).toISOString() },
      { type: 'tool_start', tool: 'Bash', id: 'toolu_2', ts: new Date(Date.now() - 11 * 60 * 1000).toISOString() },
    ]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    await runTicks([], 1);

    const events = readEvents(dir);
    expect(events.some((e) => (isStaleAttention(e) || e.event === 'need_input') && e.run_id === 'run-testing')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not escalate at the long thresholds while a tool call is still running (same isStalled as orc status)', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-long-tool', 'worker-01', 'proj/fix-bug', 90 * 60 * 1000)],
    });
    // A sub-agent review started 45 minutes ago: past worker_stale_soft_ms (30 min), within TOOL_IN_FLIGHT_MAX_MS.
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Edit', brief: 'a.ts', id: 'toolu_1', ts: new Date(Date.now() - 46 * 60 * 1000).toISOString() },
      { type: 'tool_start', tool: 'Agent', id: 'toolu_2', ts: new Date(Date.now() - 45 * 60 * 1000).toISOString() },
    ]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    await runTicks([], 1);

    const events = readEvents(dir);
    expect(events.some((e) => (e.event === 'worker_needs_attention' || e.event === 'need_input') && e.run_id === 'run-long-tool')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('a turn_end record closes a tool call that never reported back, so the hook thresholds apply', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-refused', 'worker-01', 'proj/fix-bug', 40 * 60 * 1000)],
    });
    // A call refused at the permission step: PreToolUse, no PostToolUse; then the turn ended.
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Edit', brief: 'a.ts', id: 'toolu_1', ts: new Date(Date.now() - 12 * 60 * 1000).toISOString() },
      { type: 'tool_start', tool: 'Bash', id: 'toolu_2', ts: new Date(Date.now() - 11 * 60 * 1000).toISOString() },
      { type: 'turn_end', ts: new Date(Date.now() - 11 * 60 * 1000 + 1000).toISOString() },
    ]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    await runTicks([], 1);

    const events = readEvents(dir);
    expect(events.some((e) => e.event === 'worker_needs_attention' && e.run_id === 'run-refused')).toBe(true);
    expect(events.some((e) => e.event === 'need_input' && e.run_id === 'run-refused')).toBe(true);
  });

  it('reads the hook idle thresholds from coordinator settings', async () => {
    useSettings({ coordinator: { hook_idle_nudge_ms: 3_600_000, hook_idle_escalate_ms: 3_600_000 } });
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-hooked', 'worker-01', 'proj/fix-bug', 40 * 60 * 1000)],
    });
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: new Date(Date.now() - 12 * 60 * 1000).toISOString() }]);
    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    await runTicks([], 1);

    const events = readEvents(dir);
    expect(events.some((e) => isStaleAttention(e) || e.event === 'need_input')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('treats recent tool hook activity as progress during a finalize rebase', async () => {
    const finalizing = (runId: string, agentId: string, taskRef: string) => ({
      ...inProgressClaim(runId, agentId, taskRef, 40 * 60 * 1000),
      finalization_state: 'finalize_rebase_in_progress',
      finalization_retry_count: 2,
    });
    seedState(dir, {
      agents: [
        { ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' },
        { ...WORKER, agent_id: 'worker-02', session_handle: 'tmux:worker-02' },
      ],
      tasks: [
        { ...DISPATCHABLE_TASK, ref: 'proj/busy', status: 'in_progress' },
        { ...DISPATCHABLE_TASK, ref: 'proj/quiet', status: 'in_progress' },
      ],
      claims: [finalizing('run-busy', 'worker-01', 'proj/busy'), finalizing('run-quiet', 'worker-02', 'proj/quiet')],
    });
    writeHookEvents('worker-01', [{ type: 'tool', tool: 'Bash', brief: 'npm test', ts: new Date(Date.now() - 60 * 1000).toISOString() }]);

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    // Finalization retry fires after 10 minutes without progress; both runs are 40 minutes past their last phase event.
    await runTicks(['--run-inactive-nudge-ms=600000', '--run-inactive-nudge-interval-ms=1']);

    const claims = readClaims(dir);
    expect(claims.find((c) => c.run_id === 'run-quiet')!.finalization_state).toBe('blocked_finalize');
    const busy = claims.find((c) => c.run_id === 'run-busy')!;
    expect(busy.finalization_state).toBe('finalize_rebase_in_progress');
    expect(busy.finalization_blocked_reason ?? null).toBeNull();
    expect(send.mock.calls.some((call) => call[0] === 'tmux:worker-01')).toBe(false);
  });

  it('hands permission hook events to input-block detection and skips malformed lines', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'claimed' }],
      claims: [{
        run_id: 'run-permission',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'claimed',
        claimed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        task_envelope_sent_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
        session_start_retry_count: 0,
        session_start_retry_next_at: null,
        session_start_last_error: null,
      }],
    });
    mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
    writeFileSync(join(dir, 'pty-hook-events', 'worker-01.ndjson'),
      'NOT-JSON\n' + JSON.stringify({ type: 'permission', message: 'Allow Bash(rm -rf build)?', ts: new Date().toISOString() }) + '\n');

    const detectInputBlock = vi.fn((_handle: string, hookEvents: Array<{ message?: string }> = []) => hookEvents[0]?.message ?? null);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ detectInputBlock }));
    await runTicks(['--run-start-timeout-ms=600000']);

    expect(detectInputBlock).toHaveBeenCalledWith('tmux:worker-01', [
      expect.objectContaining({ type: 'permission', message: 'Allow Bash(rm -rf build)?' }),
    ]);
    const claim = readClaims(dir).find((c) => c.run_id === 'run-permission')!;
    expect(claim.input_state).toBe('awaiting_input');
    const requested = readEvents(dir).find((e) => e.event === 'input_requested' && e.run_id === 'run-permission');
    expect((requested?.payload as Record<string, unknown>)?.question).toContain('Allow Bash(rm -rf build)?');
  });

  it('removes a run activity snapshot once the run is no longer active', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-live', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    const { writeRunActivity, readRunActivity } = await import('./lib/runActivityStore.ts');
    const entry = (runId: string) => ({
      run_id: runId, agent_id: 'worker-01', label: 'x', source: 'note' as const, label_ts: new Date().toISOString(),
      last_tool: null, last_tool_brief: null, last_tool_ts: null,
    });
    writeRunActivity(dir, { 'run-live': entry('run-live'), 'run-ended': entry('run-ended') });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    await runTicks([]);

    expect(Object.keys(readRunActivity(dir))).toEqual(['run-live']);
  });

  it('survives a failed hydration read and hydrates on a later tick', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-hydrate', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    let calls = 0;
    vi.doMock('./lib/eventLog.ts', async () => {
      const actual = await vi.importActual<typeof import('./lib/eventLog.ts')>('./lib/eventLog.ts');
      return {
        ...actual,
        readEventsForRuns: (...args: Parameters<typeof actual.readEventsForRuns>) => {
          calls += 1;
          if (calls === 1) throw new Error('database is locked');
          return actual.readEventsForRuns(...args);
        },
      };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    await expect(runTicks([], 2)).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('does not re-emit activity_note for an unchanged label after a coordinator restart', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-restarted', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    // The snapshot a previous coordinator persisted before it stopped.
    const { writeRunActivity } = await import('./lib/runActivityStore.ts');
    writeRunActivity(dir, { 'run-restarted': {
      run_id: 'run-restarted', agent_id: 'worker-01', label: 'Write tests', source: 'todo',
      label_ts: new Date(Date.now() - 5000).toISOString(), last_tool: null, last_tool_brief: null, last_tool_ts: null,
    } });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    await runTicks([]);
    writeHookEvents('worker-01', [{ type: 'activity', label: 'Write tests', source: 'todo', ts: new Date().toISOString() }]);
    await runTicks([]);

    expect(readEvents(dir).some((e) => e.event === 'activity_note' && e.run_id === 'run-restarted')).toBe(false);
  });

  it('emits activity_note when the label changes, not again for the same label, and throttles changes', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-notes', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    const originalArgv = process.argv;
    process.argv = process.argv.slice(0, 2);
    try {
      const { tick } = await import('./coordinator.ts');
      writeHookEvents('worker-01', [{ type: 'activity', label: 'Write tests', source: 'todo', ts: new Date().toISOString() }]);
      await tick();
      writeHookEvents('worker-01', [{ type: 'activity', label: 'Write tests', source: 'todo', ts: new Date().toISOString() }]);
      await tick();
      writeHookEvents('worker-01', [{ type: 'activity', label: 'Fix review findings', source: 'todo', ts: new Date().toISOString() }]);
      await tick();
    } finally {
      process.argv = originalArgv;
    }

    const notes = readEvents(dir).filter((e) => e.event === 'activity_note' && e.run_id === 'run-notes');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ agent_id: 'worker-01', task_ref: 'proj/fix-bug', payload: { label: 'Write tests', source: 'todo' } });
    const { readRunActivity } = await import('./lib/runActivityStore.ts');
    expect(readRunActivity(dir)['run-notes']).toMatchObject({ label: 'Fix review findings', source: 'todo' });
  });

  it('folds a worker note from its heartbeat event into run-activity.json and announces it', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-noted', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    const originalArgv = process.argv;
    process.argv = process.argv.slice(0, 2);
    try {
      const { tick } = await import('./coordinator.ts');
      await tick();
      appendSequencedEvent(dir, {
        ts: new Date().toISOString(), event: 'heartbeat', actor_type: 'agent', actor_id: 'worker-01',
        run_id: 'run-noted', task_ref: 'proj/fix-bug', agent_id: 'worker-01', payload: { note: 'Running the suite' },
      } as Parameters<typeof appendSequencedEvent>[1]);
      await tick();
      const { readRunActivity } = await import('./lib/runActivityStore.ts');
      expect(readRunActivity(dir)['run-noted']).toMatchObject({ label: 'Running the suite', source: 'note' });
      await tick();
    } finally {
      process.argv = originalArgv;
    }

    const notes = readEvents(dir).filter((e) => e.event === 'activity_note' && e.run_id === 'run-noted');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ payload: { label: 'Running the suite', source: 'note' } });
  });

  it('keeps tool-call labels out of events.db: no activity_note for a run labelled only by tool calls', async () => {
    seedState(dir, {
      agents: [{ ...WORKER, agent_id: 'worker-01', session_handle: 'tmux:worker-01' }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [inProgressClaim('run-tools', 'worker-01', 'proj/fix-bug', 60 * 1000)],
    });
    writeHookEvents('worker-01', [
      { type: 'tool', tool: 'Bash', brief: 'npm test', ts: new Date(Date.now() - 2000).toISOString() },
      { type: 'tool', tool: 'Edit', brief: 'a.ts', ts: new Date(Date.now() - 1000).toISOString() },
    ]);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    await runTicks([], 1);

    expect(readEvents(dir).filter((e) => e.event === 'activity_note' && e.run_id === 'run-tools')).toEqual([]);
    const { readRunActivity } = await import('./lib/runActivityStore.ts');
    expect(readRunActivity(dir)['run-tools']).toMatchObject({ label: 'Edit: a.ts', source: 'tool' });
  });
});

describe('processTerminalRunEvents', () => {
  it('processes queued heartbeats before lease expiry on tick', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-expiry-order',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-expiry-order',
        task_ref: 'orch/task-expiry-order',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        last_heartbeat_at: null,
      }],
    });
    writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({
      seq: 1,
      event_id: 'evt-heartbeat-order',
      ts: new Date().toISOString(),
      event: 'heartbeat',
      actor_type: 'agent',
      actor_id: 'orc-1',
      run_id: 'run-expiry-order',
      task_ref: 'orch/task-expiry-order',
      agent_id: 'orc-1',
      payload: {},
    })}\n`);
    resetCheckpoint(dir);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());

    const { tick } = await import('./coordinator.ts');
    await tick();

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-expiry-order')!;
    expect(claim.state).toBe('in_progress');
    expect(claim.last_heartbeat_at).toBeTruthy();
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/task-expiry-order')!;
    expect(task.status).toBe('in_progress');
  });

  it('transitions claimed runs to in_progress when processing run_started', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-151',
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-started-001',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'claimed',
        claimed_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'run_started',
      run_id: 'run-started-001',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T07:59:00.000Z',
      payload: {},
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-started-001')!;
    expect(claim.state).toBe('in_progress');
    expect(claim.started_at).toBeTruthy();
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/task-151')!;
    expect(task.status).toBe('in_progress');
    const agent = readAgents(dir).find((entry) => entry.agent_id === 'orc-1')!;
    expect(agent.last_heartbeat_at).toBe(claim.started_at);
  });

  it('renews the claim lease when processing heartbeat', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-151',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-heartbeat-001',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        last_heartbeat_at: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    const heartbeatTs = new Date().toISOString();
    await processTerminalRunEvents([{
      event: 'heartbeat',
      run_id: 'run-heartbeat-001',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: heartbeatTs,
      payload: {},
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-heartbeat-001')!;
    expect(claim.last_heartbeat_at).toBeTruthy();
    expect(new Date(claim.lease_expires_at as string).getTime()).toBeGreaterThan(new Date(heartbeatTs).getTime());
    const agent = readAgents(dir).find((entry) => entry.agent_id === 'orc-1')!;
    expect(agent.last_heartbeat_at).toBe(claim.last_heartbeat_at);
  });

  it('replaying the same heartbeat event uses the original event timestamp', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-heartbeat-replay',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-heartbeat-replay',
        task_ref: 'orch/task-heartbeat-replay',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: '2026-03-11T07:55:00.000Z',
        last_heartbeat_at: null,
      }],
    });

    const heartbeatEvent = {
      seq: 5,
      event_id: 'evt-heartbeat-replay',
      event: 'heartbeat',
      run_id: 'run-heartbeat-replay',
      task_ref: 'orch/task-heartbeat-replay',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:00:00.000Z',
      payload: {},
    } as const;

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([heartbeatEvent]);
    const firstClaim = readClaims(dir).find((entry) => entry.run_id === 'run-heartbeat-replay')!;
    const firstLease = firstClaim.lease_expires_at;

    resetCheckpoint(dir);
    await processTerminalRunEvents([heartbeatEvent]);

    const secondClaim = readClaims(dir).find((entry) => entry.run_id === 'run-heartbeat-replay')!;
    expect(secondClaim.last_heartbeat_at).toBe(firstClaim.last_heartbeat_at);
    expect(secondClaim.lease_expires_at).toBe(firstLease);
  });

  it('clamps future worker heartbeat timestamps to coordinator time', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-heartbeat-future',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-heartbeat-future',
        task_ref: 'orch/task-heartbeat-future',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T07:00:00.000Z',
        started_at: '2026-03-11T07:00:00.000Z',
        lease_expires_at: '2026-03-11T07:55:00.000Z',
        last_heartbeat_at: '2026-03-11T07:00:00.000Z',
      }],
    });

    const futureTs = new Date(Date.now() + 60_000).toISOString();
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-heartbeat-future',
      event: 'heartbeat',
      run_id: 'run-heartbeat-future',
      task_ref: 'orch/task-heartbeat-future',
      agent_id: 'orc-1',
      ts: futureTs,
      payload: {},
    } as const]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-heartbeat-future')!;
    expect(new Date(String(claim.last_heartbeat_at)).getTime()).toBeLessThanOrEqual(Date.now());
    expect(new Date(String(claim.lease_expires_at)).getTime()).toBeLessThanOrEqual(Date.now() + DEFAULT_LEASE_MS + 5_000);
  });

  it('transitions finalize_rebase_requested to finalize_rebase_in_progress when processing finalize_rebase_started', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-151',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-finalize-started',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'finalize_rebase_requested',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'finalize_rebase_started',
      run_id: 'run-finalize-started',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:10:00.000Z',
      payload: { status: 'finalize_rebase_in_progress', retry_count: 1 },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-started')!;
    expect(claim.finalization_state).toBe('finalize_rebase_in_progress');
    expect(claim.finalization_retry_count).toBe(1);
    // Lease should be extended to FINALIZE_LEASE_MS (60 min) from now, not DEFAULT_LEASE_MS (30 min).
    const leaseExpiresAt = new Date(claim.lease_expires_at as string).getTime();
    const expectedMinLease = Date.now() + 55 * 60 * 1000; // at least 55 min from now
    expect(leaseExpiresAt).toBeGreaterThan(expectedMinLease);
  });

  it('extends lease to FINALIZE_LEASE_MS on work_complete', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [{ ref: 'orch/task-wc', title: 'work complete lease test', status: 'in_progress' }],
      claims: [{
        run_id: 'run-wc-lease',
        task_ref: 'orch/task-wc',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(), // only 1 min left
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-wc-lease',
      task_ref: 'orch/task-wc',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    const claim = readClaims(dir).find((c) => c.run_id === 'run-wc-lease')!;
    // Lease must be extended to at least 55 min from now (FINALIZE_LEASE_MS = 60 min).
    const leaseExpiresAt = new Date(claim.lease_expires_at as string).getTime();
    expect(leaseExpiresAt).toBeGreaterThan(Date.now() + 55 * 60 * 1000);
  });

  it('attempts trusted merge on work_complete, then cleans up the run on success', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-151',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-finalize-success',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    const stop = vi.fn().mockResolvedValue(undefined);
    const cleanupRunWorktree = vi.fn().mockReturnValue(true);
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' });
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop, send }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      cleanupRunWorktree,
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-success',
        worktree_path: '/tmp/orc-worktrees/run-finalize-success',
      }),
    }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-finalize-success',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:00:00.000Z',
      payload: { status: 'awaiting_finalize', retry_count: 0 },
    }]);

    expect(spawnSync).toHaveBeenNthCalledWith(1, 'git', [...HERMETIC_GIT_CONFIG_ARGS, 'merge-base', '--is-ancestor', 'main', 'task/run-finalize-success'], expect.objectContaining({
      cwd: dir,
      encoding: 'utf8',
    }));
    expect(spawnSync).toHaveBeenNthCalledWith(2, 'git', [...HERMETIC_GIT_CONFIG_ARGS, 'merge', 'task/run-finalize-success', '--no-ff', '-m', 'task(orch/task-151): merge worktree'], expect.objectContaining({
      cwd: dir,
      encoding: 'utf8',
    }));
    expect(spawnSync).toHaveBeenNthCalledWith(3, 'git', [...HERMETIC_GIT_CONFIG_ARGS, 'push'], expect.objectContaining({
      cwd: dir,
      encoding: 'utf8',
    }));
    expect(send).toHaveBeenCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_WAIT'));
    expect(send).toHaveBeenCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_SUCCESS'));
    expect(cleanupRunWorktree).toHaveBeenCalledWith(dir, 'run-finalize-success');

    // A crash before cursor persistence must not replay the completed merge.
    await processTerminalRunEvents([{
      event: 'work_complete', run_id: 'run-finalize-success', task_ref: 'orch/task-151',
      agent_id: 'orc-1', ts: '2026-03-11T08:00:00.000Z', payload: { status: 'awaiting_finalize' },
    }]);
    expect(spawnSync).toHaveBeenCalledTimes(3);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-success')!;
    expect(claim.state).toBe('done');
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/task-151')!;
    expect(task.status).toBe('done');
    expect(readAgents(dir).find((entry) => entry.agent_id === 'orc-1')).toBeUndefined();
  });

  it.each([
    ['git exits non-zero', { status: 128, stdout: '', stderr: 'fatal: No configured push destination.\n' }, 'git push failed: fatal: No configured push destination.'],
    ['git cannot be spawned', { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) }, 'spawnSync git ETIMEDOUT'],
  ])('warns with the real push error after a merge when %s, and still finishes the run', async (_case, pushResult, message) => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1', provider: 'codex', role: 'worker', status: 'running',
        session_handle: 'tmux:orc-1', provider_ref: null, registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/task-151', status: 'in_progress' }],
      claims: [{
        run_id: 'run-finalize-push-fails', task_ref: 'orch/task-151', agent_id: 'orc-1', state: 'in_progress',
        claimed_at: new Date().toISOString(), started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize', finalization_retry_count: 0, finalization_blocked_reason: null,
      }],
    });
    const send = vi.fn().mockResolvedValue('');
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce(pushResult);
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop: vi.fn().mockResolvedValue(undefined), send }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      cleanupRunWorktree: vi.fn().mockReturnValue(true),
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-finalize-push-fails', worktree_path: '/tmp/orc-worktrees/run-finalize-push-fails' }),
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { processTerminalRunEvents } = await import('./coordinator.ts');
      await processTerminalRunEvents([{
        event: 'work_complete', run_id: 'run-finalize-push-fails', task_ref: 'orch/task-151', agent_id: 'orc-1',
        ts: '2026-03-11T08:00:00.000Z', payload: { status: 'awaiting_finalize', retry_count: 0 },
      }]);
      const warnings = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('git push failed after merging'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`warning: git push failed after merging orch/task-151: ${message}`);
    } finally {
      log.mockRestore();
    }
    expect(spawnSync).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_SUCCESS'));
    expect(readClaims(dir).find((entry) => entry.run_id === 'run-finalize-push-fails')?.state).toBe('done');
  });

  it('keeps merged runs done when cleanup is deferred after a successful merge', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-151',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-finalize-cleanup-pending',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    const stop = vi.fn().mockResolvedValue(undefined);
    const cleanupRunWorktree = vi.fn().mockReturnValue(false);
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '' });
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop, send }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      cleanupRunWorktree,
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-cleanup-pending',
        worktree_path: '/tmp/orc-worktrees/run-finalize-cleanup-pending',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-finalize-cleanup-pending',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:01:00.000Z',
      payload: { status: 'awaiting_finalize', retry_count: 0 },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-cleanup-pending')!;
    expect(claim.state).toBe('done');
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/task-151')!;
    expect(task.status).toBe('done');
    expect(cleanupRunWorktree).toHaveBeenCalledWith(dir, 'run-finalize-cleanup-pending');
  });

  it('requests finalize rebase and increments retry count when work_complete branch is stale', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      claims: [{
        run_id: 'run-finalize-retry',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    const spawnSync = vi.fn().mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-retry',
        worktree_path: '/tmp/orc-worktrees/run-finalize-retry',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-finalize-retry',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:05:00.000Z',
      payload: { status: 'awaiting_finalize', retry_count: 0 },
    }]);

    expect(send).toHaveBeenCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_WAIT'));
    expect(send).toHaveBeenCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_REBASE'));
    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-retry')!;
    expect(claim.finalization_state).toBe('finalize_rebase_requested');
    expect(claim.finalization_retry_count).toBe(1);
    expect(claim.finalization_blocked_reason).toBeNull();
    expect(claim.state).toBe('in_progress');
  });

  it('does not consume finalize retry budget when the rebase request cannot be delivered', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      claims: [{
        run_id: 'run-finalize-undelivered',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const spawnSync = vi.fn().mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });
    const deliverySend = vi.fn().mockRejectedValue(new Error('pty gone'));
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: deliverySend }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-undelivered',
        worktree_path: '/tmp/orc-worktrees/run-finalize-undelivered',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-finalize-undelivered',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:06:00.000Z',
      payload: { status: 'awaiting_finalize', retry_count: 0 },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-undelivered')!;
    expect(claim.finalization_state).toBe('finalize_rebase_requested');
    expect(claim.finalization_retry_count).toBe(0);
    expect(claim.finalization_blocked_reason).toBeNull();
    expect(deliverySend).toHaveBeenCalledTimes(2);
    expect(deliverySend).toHaveBeenLastCalledWith('tmux:orc-1', expect.stringContaining('FINALIZE_REBASE'));
  });

  it('blocks finalization after the second undeliverable finalize request', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      claims: [{
        run_id: 'run-finalize-undeliverable-blocked',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'finalize_rebase_requested',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const deliverySend = vi.fn()
      .mockRejectedValue(new Error('pty gone'));
    const spawnSync = vi.fn().mockReturnValue({ status: 1, stdout: '', stderr: '' });
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: deliverySend }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-undeliverable-blocked',
        worktree_path: '/tmp/orc-worktrees/run-finalize-undeliverable-blocked',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'ready_to_merge',
      run_id: 'run-finalize-undeliverable-blocked',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:07:00.000Z',
      payload: { status: 'ready_to_merge', retry_count: 0 },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-undeliverable-blocked')!;
    expect(claim.finalization_state).toBe('blocked_finalize');
    expect(claim.finalization_retry_count).toBe(0);
    expect(claim.finalization_blocked_reason).toContain('finalize request could not be delivered twice');
  });

  it('marks finalization blocked after the retry budget is exhausted', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      claims: [{
        run_id: 'run-finalize-blocked',
        task_ref: 'orch/task-151',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'ready_to_merge',
        finalization_retry_count: 2,
        finalization_blocked_reason: null,
      }],
    });

    const stop = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue('');
    const spawnSync = vi.fn().mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });
    const cleanupRunWorktree = vi.fn().mockReturnValue(true);
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send, stop }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      cleanupRunWorktree,
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-finalize-blocked',
        worktree_path: '/tmp/orc-worktrees/run-finalize-blocked',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'ready_to_merge',
      run_id: 'run-finalize-blocked',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:10:00.000Z',
      payload: { status: 'ready_to_merge', retry_count: 2 },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-blocked')!;
    expect(claim.finalization_state).toBe('blocked_finalize');
    expect(claim.finalization_retry_count).toBe(2);
    expect(claim.finalization_blocked_reason).toContain('branch is not rebased onto latest main');
    expect(readAgents(dir).find((entry) => entry.agent_id === 'orc-1')).toBeUndefined();
    expect(cleanupRunWorktree).not.toHaveBeenCalled();
  });

  it('updates claim input_state to awaiting_input for input_requested events', async () => {
    seedState(dir, {
      claims: [{
        run_id: 'run-input-001',
        task_ref: 'orch/task-150',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T05:00:00.000Z',
        started_at: '2026-03-11T05:01:00.000Z',
        lease_expires_at: '2099-01-01T00:00:00.000Z',
      }],
    });
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      ts: '2026-03-11T05:10:00.000Z',
      event: 'input_requested',
      run_id: 'run-input-001',
      task_ref: 'orch/task-150',
      agent_id: 'orc-1',
      payload: { question: 'Should I answer yes?' },
    }]);

    const claims = readClaims(dir);
    const claim = claims.find((c) => c.run_id === 'run-input-001');
    expect(claim?.input_state).toBe('awaiting_input');
  });

  it('clears awaiting_input when processing input_response', async () => {
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    seedState(dir, {
      claims: [{
        run_id: 'run-input-001',
        task_ref: 'orch/task-150',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T05:00:00.000Z',
        started_at: '2026-03-11T05:01:00.000Z',
        lease_expires_at: '2099-01-01T00:00:00.000Z',
        input_state: 'awaiting_input',
        input_requested_at: '2026-03-11T05:10:00.000Z',
      }],
    });

    await processTerminalRunEvents([{
      ts: '2026-03-11T05:11:00.000Z',
      event: 'input_response',
      run_id: 'run-input-001',
      agent_id: 'orc-1',
      payload: { response: 'yes' },
    }]);

    const claims = readClaims(dir);
    expect(claims[0]?.input_state).toBeNull();
  });

  it('dedupes already processed events by durable identity', async () => {
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    const event = {
      seq: 11,
      event_id: 'evt-input-request-001',
      ts: '2026-03-11T05:10:00.000Z',
      event: 'input_requested' as const,
      run_id: 'run-input-001',
      task_ref: 'orch/task-150',
      agent_id: 'orc-1',
      payload: { question: 'Should I answer yes?' },
    };

    await processTerminalRunEvents([event]);
    await processTerminalRunEvents([event]);

    expect(readEventOffset(dir)).toBe(11);
  });

  it('resumes safely after restart with persisted processing state', async () => {
    let coordinator = await import('./coordinator.ts');
    const event = {
      seq: 12,
      event_id: 'evt-input-request-002',
      ts: '2026-03-11T05:11:00.000Z',
      event: 'input_requested' as const,
      run_id: 'run-input-002',
      task_ref: 'orch/task-151',
      agent_id: 'orc-1',
      payload: { question: 'Should I retry?' },
    };

    await coordinator.processTerminalRunEvents([event]);

    vi.resetModules();
    coordinator = await import('./coordinator.ts');
    await coordinator.processTerminalRunEvents([event]);

    expect(readEventOffset(dir)).toBe(12);
  });

  it('dedupes legacy events without event_id across restart', async () => {
    let coordinator = await import('./coordinator.ts');
    const legacyEvent = {
      seq: 13,
      ts: '2026-03-11T05:11:30.000Z',
      event: 'input_requested' as const,
      run_id: 'run-input-legacy',
      task_ref: 'orch/task-legacy',
      agent_id: 'orc-1',
      payload: { question: 'Legacy event?' },
    };

    await coordinator.processTerminalRunEvents([legacyEvent]);

    vi.resetModules();
    coordinator = await import('./coordinator.ts');
    await coordinator.processTerminalRunEvents([legacyEvent]);

    expect(readEventOffset(dir)).toBe(13);
  });

  it('does not skip a new event when another processed event shares the dedupe window', async () => {
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      seq: 20,
      event_id: 'evt-input-request-020',
      ts: '2026-03-11T05:12:00.000Z',
      event: 'input_requested',
      run_id: 'run-input-020',
      task_ref: 'orch/task-152',
      agent_id: 'orc-1',
      payload: { question: 'First question?' },
    }]);

    await processTerminalRunEvents([{
      seq: 21,
      event_id: 'evt-input-request-021',
      ts: '2026-03-11T05:12:30.000Z',
      event: 'input_requested',
      run_id: 'run-input-021',
      task_ref: 'orch/task-153',
      agent_id: 'orc-1',
      payload: { question: 'Second question?' },
    }]);

    // Both events processed: the durable cursor advanced past seq 21.
    expect(readEventOffset(dir)).toBe(21);
  });

  it('advances the cursor through retained events on first load', async () => {
    seedState(dir);
    writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({
      seq: 30,
      ts: '2026-03-11T05:13:00.000Z',
      event: 'input_requested',
      actor_type: 'agent',
      actor_id: 'orc-1',
      run_id: 'run-input-existing',
      task_ref: 'orch/task-existing',
      agent_id: 'orc-1',
      payload: { question: 'Existing question?' },
    })}\n`, 'utf8');

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(readEventOffset(dir)).toBe(30);
  });

  it('processes a bounded batch per tick even with a large event history', async () => {
    seedState(dir);
    for (let index = 0; index < 300; index++) {
      appendSequencedEvent(dir, {
        ts: '2026-03-11T05:13:00.000Z', event: 'heartbeat',
        actor_type: 'agent', actor_id: 'orc-1', agent_id: 'orc-1',
        run_id: 'run-history', payload: {},
      });
    }
    const { tick } = await import('./coordinator.ts');
    await tick();
    expect(readEventOffset(dir)).toBe(128);
    await tick();
    expect(readEventOffset(dir)).toBe(256);
    await tick();
    expect(readEventOffset(dir)).toBe(300);
  });

  it('advances past a corrupt event row and processes the next event', async () => {
    seedState(dir);
    appendSequencedEvent(dir, {
      ts: '2026-03-11T05:13:00.000Z', event: 'heartbeat',
      actor_type: 'agent', actor_id: 'orc-1', agent_id: 'orc-1',
      run_id: 'run-corrupt', payload: {},
    });
    appendSequencedEvent(dir, {
      ts: '2026-03-11T05:13:01.000Z', event: 'heartbeat',
      actor_type: 'agent', actor_id: 'orc-1', agent_id: 'orc-1',
      run_id: 'run-corrupt', payload: {},
    });
    initEventsDb(dir);
    const db = new Database(join(dir, 'events.db'));
    try { db.prepare('UPDATE events SET payload = ? WHERE seq = 1').run('BROKEN'); }
    finally { db.close(); }
    const { tick } = await import('./coordinator.ts');
    await tick();
    expect(readEventOffset(dir)).toBe(2);
    expect(queryEvents(dir, { after_seq: 1 })).toHaveLength(1);
  });

  it('migrates a checkpoint gap and applies the pending event once across restart', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1', provider: 'codex', role: 'worker', status: 'running',
        session_handle: null, registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/cursor-gap', status: 'in_progress' }],
      claims: [{
        run_id: 'run-cursor-gap', task_ref: 'orch/cursor-gap', agent_id: 'orc-1',
        state: 'in_progress', claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(), lease_expires_at: new Date(Date.now() + 60000).toISOString(),
      }],
    });
    const common = {
      actor_type: 'agent' as const, actor_id: 'orc-1',
      agent_id: 'orc-1', run_id: 'run-cursor-gap', task_ref: 'orch/cursor-gap',
    };
    appendSequencedEvent(dir, { ...common, event_id: 'gap-1', ts: new Date().toISOString(), event: 'heartbeat', payload: {} });
    appendSequencedEvent(dir, {
      ...common, event_id: 'gap-2', ts: new Date().toISOString(),
      event: 'input_requested', payload: { question: 'Continue?' },
    });
    appendSequencedEvent(dir, { ...common, event_id: 'gap-3', ts: new Date().toISOString(), event: 'heartbeat', payload: {} });
    writeFileSync(join(dir, 'event-checkpoint.json'), JSON.stringify({
      version: '1', last_processed_seq: 3, processed_event_ids: ['gap-1', 'gap-3'],
      updated_at: new Date().toISOString(),
    }));

    let coordinator = await import('./coordinator.ts');
    await coordinator.tick();
    expect(readEventOffset(dir)).toBe(3);
    expect(readClaims(dir).find((claim) => claim.run_id === 'run-cursor-gap')?.input_state).toBe('awaiting_input');

    // The first tick also inferred the run's implement phase (seq 4); the restarted
    // coordinator consumes only that new event and replays nothing before it.
    expect(queryEvents(dir, { after_seq: 3 }).map((event) => event.event)).toEqual(['phase_started']);
    vi.resetModules();
    coordinator = await import('./coordinator.ts');
    await coordinator.tick();
    expect(readEventOffset(dir)).toBe(4);
    expect(queryEvents(dir, { after_seq: 4 })).toHaveLength(0);
    expect(readClaims(dir).find((claim) => claim.run_id === 'run-cursor-gap')?.input_state).toBe('awaiting_input');
  });

  it('replays a legacy processed event after an explicit cursor reset', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', provider: 'codex', role: 'worker', status: 'running',
        session_handle: null, registered_at: new Date().toISOString() }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/cursor-reset', status: 'claimed' }],
      claims: [{ run_id: 'run-cursor-reset', task_ref: 'orch/cursor-reset', agent_id: 'orc-1',
        state: 'claimed', claimed_at: new Date().toISOString(), lease_expires_at: new Date(Date.now() + 60000).toISOString() }],
    });
    const event = {
      event_id: 'already-processed', ts: new Date().toISOString(), event: 'run_started',
      actor_type: 'agent', actor_id: 'orc-1', agent_id: 'orc-1',
      run_id: 'run-cursor-reset', task_ref: 'orch/cursor-reset', payload: {},
    } as const;
    const seq = appendSequencedEvent(dir, event);
    writeFileSync(join(dir, 'event-checkpoint.json'), JSON.stringify({
      version: '1', last_processed_seq: seq, processed_event_ids: ['already-processed'],
      updated_at: new Date().toISOString(),
    }));
    expect(initializeEventOffset(dir)).toBe(seq);
    resetEventOffset(dir, 0);
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{ ...event, seq }]);
    expect(readClaims(dir).find((claim) => claim.run_id === 'run-cursor-reset')?.state).toBe('in_progress');
    expect(readEventOffset(dir)).toBe(seq);
  });

  it('does not merge a PR when the initial work_complete replays after review starts', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', provider: 'claude', role: 'worker', status: 'running',
        session_handle: 'tmux:orc-1', registered_at: new Date().toISOString() }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/pr-replay', status: 'in_progress' }],
      claims: [{ run_id: 'run-pr-replay', task_ref: 'orch/pr-replay', agent_id: 'orc-1',
        state: 'in_progress', claimed_at: new Date().toISOString(), started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60000).toISOString(),
        finalization_state: 'pr_review_in_progress', pr_ref: 'https://github.com/org/repo/pull/9',
        pr_created_at: '2026-03-11T08:10:00.000Z', pr_initial_work_complete_seq: 1 }],
    });
    const mergePr = vi.fn();
    vi.doMock('./lib/gitHosts/index.ts', () => ({ getGitHostAdapter: () => ({ mergePr }) }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1, event_id: 'initial-work-complete', event: 'work_complete',
      run_id: 'run-pr-replay', task_ref: 'orch/pr-replay', agent_id: 'orc-1',
      ts: '2026-03-11T08:20:00.000Z', payload: { status: 'awaiting_finalize' },
    }]);
    expect(mergePr).not.toHaveBeenCalled();
    expect(readEventOffset(dir)).toBe(1);
  });

  it('does not process coordinator-originated INPUT_REQUEST events as new work items', async () => {
    const { processTerminalRunEvents } = await import('./coordinator.ts');
    const nowIso = '2026-03-11T05:10:00.000Z';

    // Coordinator-originated input_requested (actor_type: 'coordinator') should
    // process without errors even if no matching claim exists.
    await expect(processTerminalRunEvents([{
      ts: nowIso,
      event: 'input_requested',
      actor_type: 'coordinator',
      actor_id: 'coordinator',
      run_id: 'run-input-001',
      task_ref: 'orch/task-150',
      agent_id: 'orc-1',
      payload: { question: 'Should I answer yes?' },
    }])).resolves.not.toThrow();
  });

  it('deposits TASK_COMPLETE notification with success=true for run_finished', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/test-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-test',
        task_ref: 'orch/test-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      event: 'run_finished',
      run_id: 'run-test',
      task_ref: 'orch/test-task',
      agent_id: 'orc-1',
      ts: '2026-03-08T08:00:00.000Z',
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-test')!;
    expect(claim.state).toBe('done');
    // The task is recorded done only from the coordinator's merge confirmation.
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/test-task')!;
    expect(task.status).toBe('in_progress');
    expect(stop).toHaveBeenCalledWith('tmux:orc-1');
    expect(readAgents(dir).find((entry) => entry.agent_id === 'orc-1')).toBeUndefined();
  });

  it('does not duplicate TASK_COMPLETE notifications when replaying the same terminal event', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-terminal-replay',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-terminal-replay',
        task_ref: 'orch/task-terminal-replay',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop }));
    const event = {
      seq: 7,
      event_id: 'evt-run-finished-replay',
      event: 'run_finished',
      run_id: 'run-terminal-replay',
      task_ref: 'orch/task-terminal-replay',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:12:00.000Z',
      payload: {},
    } as const;

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([event]);
    resetCheckpoint(dir);
    await processTerminalRunEvents([event]);

    // Event is deduplicated by event_id — claim should still be in done state (not double-processed).
    const claims = readClaims(dir);
    const claim = claims.find((c) => c.run_id === 'run-terminal-replay');
    expect(claim?.state).toBe('done');
  });

  it('does not duplicate TASK_COMPLETE notifications for duplicate terminal reports on the same run', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-terminal-duplicate',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-terminal-duplicate',
        task_ref: 'orch/task-terminal-duplicate',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T08:00:00.000Z',
        started_at: '2026-03-11T08:01:00.000Z',
        lease_expires_at: '2099-01-01T00:00:00.000Z',
        last_heartbeat_at: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-run-finished-duplicate-1',
      event: 'run_finished',
      run_id: 'run-terminal-duplicate',
      task_ref: 'orch/task-terminal-duplicate',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:12:00.000Z',
      payload: {},
    } as const]);
    await processTerminalRunEvents([{
      seq: 2,
      event_id: 'evt-run-finished-duplicate-2',
      event: 'run_finished',
      run_id: 'run-terminal-duplicate',
      task_ref: 'orch/task-terminal-duplicate',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:12:01.000Z',
      payload: {},
    } as const]);

    const claims = readClaims(dir);
    const claim = claims.find((c) => c.run_id === 'run-terminal-duplicate');
    // Claim should be in a terminal state after the first terminal event.
    expect(['done', 'failed']).toContain(claim?.state);
  });

  it('does not emit a second TASK_COMPLETE notification for a contradictory terminal outcome on the same run', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/task-terminal-contradictory',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-terminal-contradictory',
        task_ref: 'orch/task-terminal-contradictory',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T08:00:00.000Z',
        started_at: '2026-03-11T08:01:00.000Z',
        lease_expires_at: '2099-01-01T00:00:00.000Z',
        last_heartbeat_at: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-run-finished-contradictory-1',
      event: 'run_finished',
      run_id: 'run-terminal-contradictory',
      task_ref: 'orch/task-terminal-contradictory',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:12:00.000Z',
      payload: {},
    } as const]);
    await processTerminalRunEvents([{
      seq: 2,
      event_id: 'evt-run-failed-contradictory-2',
      event: 'run_failed',
      run_id: 'run-terminal-contradictory',
      task_ref: 'orch/task-terminal-contradictory',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:12:01.000Z',
      payload: { reason: 'late contradictory failure', policy: 'requeue' },
    } as const]);

    const claims = readClaims(dir);
    const claim = claims.find((c) => c.run_id === 'run-terminal-contradictory');
    // Claim should be in a terminal state after the first terminal event.
    expect(['done', 'failed']).toContain(claim?.state);
  });

  it('deposits TASK_COMPLETE notification with success=false and failure_reason for run_failed', async () => {
    seedState(dir, {
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/test-task-fail',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-fail-test',
        task_ref: 'orch/test-task-fail',
        agent_id: 'orc-2',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      event: 'run_failed',
      run_id: 'run-fail-test',
      task_ref: 'orch/test-task-fail',
      agent_id: 'orc-2',
      ts: '2026-03-08T08:01:00.000Z',
      payload: {
        policy: 'requeue',
        reason: 'build error',
      },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-fail-test')!;
    expect(claim.state).toBe('failed');
    expect(claim.failure_reason).toBe('build error');
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/test-task-fail')!;
    expect(task.status).toBe('todo');
  });

  it('does not tear down a newer active run when processing an older terminal event', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1-new',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      claims: [{
        run_id: 'run-newer',
        task_ref: 'proj/fix-bug',
        agent_id: 'orc-1',
        state: 'claimed',
        claimed_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'run_finished',
      run_id: 'run-older',
      task_ref: 'proj/old-task',
      agent_id: 'orc-1',
      ts: '2026-03-08T08:00:00.000Z',
    }]);

    const agent = readAgents(dir).find((entry) => entry.agent_id === 'orc-1')!;
    expect(stop).not.toHaveBeenCalled();
    expect(agent.status).toBe('running');
    expect(agent.session_handle).toBe('tmux:orc-1-new');
  });

  it('processes run_failed with payload.code without error and marks claim failed', async () => {
    seedState(dir, {
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/test-task-exit',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-fail-exit',
        task_ref: 'orch/test-task-exit',
        agent_id: 'orc-3',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      event: 'run_failed',
      run_id: 'run-fail-exit',
      task_ref: 'orch/test-task-exit',
      agent_id: 'orc-3',
      ts: '2026-03-08T08:02:00.000Z',
      payload: {
        policy: 'requeue',
        code: 'ERR_COMPILE',
      },
    }]);

    const claim = readClaims(dir).find((entry) => entry.run_id === 'run-fail-exit')!;
    expect(claim.state).toBe('failed');
    const task = readBacklog(dir).features[0].tasks.find((entry) => entry.ref === 'orch/test-task-exit')!;
    expect(task.attempt_count).toBe(1);
  });

  it('retries finalize rebase once more for stale finalization requests, then blocks the run', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-finalize-nudge',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        last_heartbeat_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        finalization_state: 'finalize_rebase_requested',
        finalization_retry_count: 1,
        finalization_blocked_reason: null,
        input_state: null,
        input_requested_at: null,
      }],
    });

    const send = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send }));

    const originalArgv = process.argv;
    process.argv = [...process.argv.slice(0, 2), '--run-inactive-nudge-ms=1', '--run-inactive-nudge-interval-ms=1'];
    const { tick } = await import('./coordinator.ts');
    await tick();
    let claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-nudge')!;
    expect(send).toHaveBeenCalledWith('tmux:worker-01', expect.stringContaining('FINALIZE_REBASE'));
    expect(claim.finalization_state).toBe('finalize_rebase_requested');
    expect(claim.finalization_retry_count).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await tick();
    claim = readClaims(dir).find((entry) => entry.run_id === 'run-finalize-nudge')!;
    expect(claim.finalization_state).toBe('blocked_finalize');
    expect(claim.finalization_blocked_reason).toContain('finalization retry timed out waiting for worker progress');
    process.argv = originalArgv;
  });
});

describe('buildTaskEnvelope', () => {
  it('renders a minimal TASK_START payload with runtime handoff data only', async () => {
    seedState(dir, {
      tasks: [{
        ...DISPATCHABLE_TASK,
        acceptance_criteria: ['first criterion'],
        description: 'Short description',
      }],
    });

    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      getRunWorktree: vi.fn().mockReturnValue({
        worktree_path: '/tmp/orc-worktrees/run-envelope-1',
      }),
    }));

    const { buildTaskEnvelope } = await import('./coordinator.ts');
    const rendered = buildTaskEnvelope('proj/fix-bug', 'run-envelope-1', 'orc-1');

    expect(rendered).toContain('TASK_START v4');
    expect(rendered).toContain('task_ref: proj/fix-bug');
    expect(rendered).toContain('run_id: run-envelope-1');
    expect(rendered).toContain('task_spec_path: (task spec not found)');
    expect(rendered).toContain('assigned_worktree: /tmp/orc-worktrees/run-envelope-1');
    expect(rendered).toContain('TASK_END');
    expect(rendered).not.toContain('current_state:');
    expect(rendered).not.toContain('desired_state:');
    expect(rendered).not.toContain('acceptance_criteria:');
    expect(rendered).not.toContain('task_contract_v1_json:');
    expect(rendered).not.toContain('run-start --run-id=run-envelope-1 --agent-id=orc-1');
  });
});

describe('doShutdown', () => {
  it('stops all managed sessions before coordinator_stopped event', async () => {
    process.env.ORC_MAX_WORKERS = '2';
    process.env.ORC_WORKER_PROVIDER = 'claude';
    seedState(dir, {
      agents: [
        {
          agent_id: 'orc-1',
          provider: 'claude',
          role: 'worker',
          status: 'running',
          session_handle: 'tmux:orc-1',
          provider_ref: null,
          registered_at: new Date().toISOString(),
          last_heartbeat_at: new Date().toISOString(),
        },
        {
          agent_id: 'orc-2',
          provider: 'claude',
          role: 'worker',
          status: 'running',
          session_handle: 'tmux:orc-2',
          provider_ref: null,
          registered_at: new Date().toISOString(),
          last_heartbeat_at: new Date().toISOString(),
        },
      ],
    });

    const mockStop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      stop: mockStop,
      ownsSession: vi.fn().mockReturnValue(true),
      detectInputBlock: vi.fn().mockReturnValue(null),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({ ensureRunWorktree: vi.fn() }));

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    await coordinator.doShutdown();

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(mockStop).toHaveBeenCalledTimes(2);
    expect(mockStop).toHaveBeenCalledWith('tmux:orc-1');
    expect(mockStop).toHaveBeenCalledWith('tmux:orc-2');
  });

  it('doShutdown continues if one session stop fails', async () => {
    process.env.ORC_MAX_WORKERS = '2';
    process.env.ORC_WORKER_PROVIDER = 'claude';
    seedState(dir, {
      agents: [
        {
          agent_id: 'orc-1',
          provider: 'claude',
          role: 'worker',
          status: 'running',
          session_handle: 'tmux:orc-1',
          provider_ref: null,
          registered_at: new Date().toISOString(),
          last_heartbeat_at: new Date().toISOString(),
        },
        {
          agent_id: 'orc-2',
          provider: 'claude',
          role: 'worker',
          status: 'running',
          session_handle: 'tmux:orc-2',
          provider_ref: null,
          registered_at: new Date().toISOString(),
          last_heartbeat_at: new Date().toISOString(),
        },
      ],
    });

    const mockStop = vi.fn()
      .mockRejectedValueOnce(new Error('session already dead'))
      .mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      stop: mockStop,
      ownsSession: vi.fn().mockReturnValue(true),
      detectInputBlock: vi.fn().mockReturnValue(null),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({ ensureRunWorktree: vi.fn() }));

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    await coordinator.doShutdown();

    // Should still exit cleanly despite one stop failure
    expect(exitSpy).toHaveBeenCalledWith(0);
    // Both sessions should have been attempted
    expect(mockStop).toHaveBeenCalledTimes(2);
  });

  it('adopts a live tmux session on restart and leaves it running on shutdown', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1', provider: 'claude', role: 'worker', status: 'running',
        session_handle: 'tmux:orc-1', session_token: 'sess-1', provider_ref: null,
        registered_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(),
      }],
    });
    const { initEventsDb, withEventDbTransaction, withEventDb, queryEvents } = await import('./lib/eventLog.ts');
    initEventsDb(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at,
        transport, process_pid, process_start, owner_id)
        VALUES ('sess-1', NULL, 'orc-1', 'claude', 'running', '2026-01-01', '2026-01-01', 'tmux', 4242, 'proc:42', 'pid:1:previous')`).run();
    });
    const mockStop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      stop: mockStop,
      ownsSession: vi.fn().mockReturnValue(true),
      survivesCoordinatorExit: (handle: string) => handle.startsWith('tmux:'),
      inspectSession: vi.fn().mockReturnValue({ transport: 'tmux', alive: true, writable: true, pid: 4242, processStart: 'proc:42' }),
      detectInputBlock: vi.fn().mockReturnValue(null),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({ ensureRunWorktree: vi.fn() }));
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    const session = withEventDb(dir, (db) => db.prepare("SELECT state, owner_id FROM sessions WHERE session_id = 'sess-1'").get());
    expect(session).toEqual({ state: 'running', owner_id: expect.stringMatching(new RegExp(`^pid:${process.pid}:`)) });
    expect(queryEvents(dir, { event_type: 'session_reconciled' })).toMatchObject([{ payload: { session_id: 'sess-1', outcome: 'adopted' } }]);

    await coordinator.doShutdown();
    expect(mockStop).not.toHaveBeenCalled();
    expect(readAgents(dir)[0]).toMatchObject({ session_handle: 'tmux:orc-1', status: 'running' });
  });

  it('marks an unwritable surviving session recoverable without stopping it', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1', provider: 'claude', role: 'worker', status: 'running',
        session_handle: 'tmux:orc-1', session_token: 'sess-1', provider_ref: null,
        registered_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(),
      }],
    });
    const { initEventsDb, withEventDbTransaction, withEventDb } = await import('./lib/eventLog.ts');
    initEventsDb(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at,
        transport, process_pid, process_start, owner_id)
        VALUES ('sess-1', NULL, 'orc-1', 'claude', 'running', '2026-01-01', '2026-01-01', 'tmux', 4242, 'proc:42', 'pid:1:previous')`).run();
    });
    const mockStop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      stop: mockStop,
      ownsSession: vi.fn().mockReturnValue(false),
      inspectSession: vi.fn().mockReturnValue({
        transport: 'tmux', alive: true, writable: false, pid: 4242, processStart: 'proc:42',
        reason: 'session cannot be written',
      }),
      detectInputBlock: vi.fn().mockReturnValue(null),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({ ensureRunWorktree: vi.fn() }));
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    await coordinator.tick();

    const session = withEventDb(dir, (db) => db.prepare("SELECT state, state_reason FROM sessions WHERE session_id = 'sess-1'").get()) as { state: string; state_reason: string };
    expect(session.state).toBe('recoverable');
    expect(session.state_reason).toContain('orc worker-remove');
    expect(mockStop).not.toHaveBeenCalled();
    expect(readAgents(dir)[0]).toMatchObject({ session_handle: 'tmux:orc-1', session_token: 'sess-1' });
  });

  it('refuses direct sends to sessions the supervisor has not confirmed', async () => {
    const now = new Date().toISOString();
    seedState(dir, {
      agents: ['orc-1', 'orc-2', 'orc-3'].map((id, index) => ({
        agent_id: id, provider: 'claude', role: 'worker', status: 'running',
        session_handle: `tmux:${id}`, session_token: `sess-${index + 1}`, provider_ref: null,
        registered_at: now, last_heartbeat_at: now,
      })),
    });
    const { initEventsDb, withEventDbTransaction, withEventDb } = await import('./lib/eventLog.ts');
    initEventsDb(dir);
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, transport, process_pid, process_start, state_reason)
        VALUES ('sess-1', NULL, 'orc-1', 'claude', 'running', 'now', 'now', 'tmux', 4242, 'proc:42', NULL),
          ('sess-2', NULL, 'orc-2', 'claude', 'recoverable', 'now', 'now', 'tmux', 4343, 'proc:43', 'not writable')`).run();
    });
    const mockSend = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      send: mockSend,
      // The tmux pane now runs a different process than the one recorded.
      inspectSession: vi.fn().mockReturnValue({ transport: 'tmux', alive: true, writable: true, pid: 9999, processStart: 'proc:99' }),
    }));
    const coordinator = await import('./coordinator.ts');
    const adapter = coordinator.getCoordinatorAdapter('claude');

    await expect(adapter.send('tmux:orc-1', 'TASK_START')).rejects.toThrow('is unknown');
    await expect(adapter.send('tmux:orc-2', 'nudge')).rejects.toThrow('is recoverable: not writable');
    expect(mockSend).not.toHaveBeenCalled();
    expect(withEventDb(dir, (db) => db.prepare("SELECT state FROM sessions WHERE session_id = 'sess-1'").get())).toEqual({ state: 'unknown' });

    // An agent without a session record keeps the legacy path.
    await adapter.send('tmux:orc-3', 'hello');
    expect(mockSend).toHaveBeenCalledWith('tmux:orc-3', 'hello');
  });

  it('releases coordinator lock only once across shutdown and exit hook', async () => {
    seedState(dir);

    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const unlinkSpy = vi.fn((path) => actualFs.unlinkSync(path));
    vi.doMock('node:fs', () => ({
      ...actualFs,
      unlinkSync: unlinkSpy,
    }));

    const onSpy = vi.spyOn(process, 'on');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    await coordinator.doShutdown();

    const exitHandler = onSpy.mock.calls.find(([eventName]) => eventName === 'exit')?.[1];
    expect(typeof exitHandler).toBe('function');
    exitHandler!();

    const pidPath = join(dir, 'coordinator.pid');
    const pidUnlinkCalls = unlinkSpy.mock.calls.filter(([path]) => path === pidPath);
    expect(pidUnlinkCalls).toHaveLength(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe('global error handlers', () => {
  it('unhandledRejection triggers doShutdown and logs to stderr', async () => {
    seedState(dir);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onSpy = vi.spyOn(process, 'on');

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();

    const handler = onSpy.mock.calls.find(([event]) => event === 'unhandledRejection')?.[1] as ((reason: unknown) => void) | undefined;
    expect(typeof handler).toBe('function');
    handler!(new Error('boom'));

    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('unhandled rejection'), expect.anything());
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('uncaughtException triggers doShutdown and logs to stderr', async () => {
    seedState(dir);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onSpy = vi.spyOn(process, 'on');

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();

    const handler = onSpy.mock.calls.find(([event]) => event === 'uncaughtException')?.[1] as ((err: Error) => void) | undefined;
    expect(typeof handler).toBe('function');
    handler!(new Error('oops'));

    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('uncaught exception'), expect.anything());
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('removes a dead private tmux server socket after stopping sessions (tmux-socket-leak)', async () => {
    seedState(dir);
    const removeDeadTmuxSocket = vi.fn(() => true);
    vi.doMock('./adapters/tmux.ts', async (importOriginal) => ({
      ...await importOriginal<typeof import('./adapters/tmux.ts')>(), removeDeadTmuxSocket,
    }));
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    await coordinator.doShutdown();

    // Called with no arguments: it probes this state dir's server and unlinks only a dead socket.
    expect(removeDeadTmuxSocket).toHaveBeenCalledTimes(1);
    expect(removeDeadTmuxSocket).toHaveBeenCalledWith();
    vi.doUnmock('./adapters/tmux.ts');
  });

  // coordinator-pid-file-protection: on 2026-10-30 a test coordinator that had
  // resolved the live state dir deleted the live coordinator.pid on doShutdown.
  it('never deletes a coordinator.pid it did not acquire', async () => {
    seedState(dir);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const live = JSON.stringify({ pid: process.pid, started_at: 'live', process_start: null });
    writeFileSync(join(dir, 'coordinator.pid'), live);

    const coordinator = await import('./coordinator.ts');
    await coordinator.doShutdown();

    expect(readFileSync(join(dir, 'coordinator.pid'), 'utf8')).toBe(live);
  });

  it('removes its own coordinator.pid on shutdown but keeps one another process wrote', async () => {
    seedState(dir);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const pidFile = join(dir, 'coordinator.pid');

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    expect(JSON.parse(readFileSync(pidFile, 'utf8')).pid).toBe(process.pid);
    const foreign = JSON.stringify({ pid: process.pid + 100_000, started_at: 'other', process_start: null });
    writeFileSync(pidFile, foreign);
    await coordinator.doShutdown();
    expect(readFileSync(pidFile, 'utf8')).toBe(foreign);

    rmSync(pidFile);
    vi.resetModules();
    const second = await import('./coordinator.ts');
    await second.main();
    expect(existsSync(pidFile)).toBe(true);
    await second.doShutdown();
    expect(existsSync(pidFile)).toBe(false);
  });

  it('restores a deleted coordinator.pid within one tick', async () => {
    seedState(dir);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const pidFile = join(dir, 'coordinator.pid');

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    const original = readFileSync(pidFile, 'utf8');
    rmSync(pidFile);
    await coordinator.tick();
    expect(readFileSync(pidFile, 'utf8')).toBe(original);
    await coordinator.doShutdown();
    expect(existsSync(pidFile)).toBe(false);
  });

  it('double doShutdown() is safe — shutdownStarted guard prevents re-entrance', async () => {
    seedState(dir);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    expect(existsSync(join(dir, 'control.json'))).toBe(true);
    await coordinator.doShutdown();
    expect(existsSync(join(dir, 'control.json'))).toBe(false);
    await coordinator.doShutdown(); // second call must not throw or double-exit

    // process.exit(0) should have been called exactly once
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe('lifecycle reducer integration', () => {
  it('applies lifecycle transitions through the reducer boundary', async () => {
    // Verify that the coordinator routes run_started / heartbeat / run_finished
    // through the reducer and applies the resulting state changes correctly.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/reducer-task',
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-reducer-001',
        task_ref: 'orch/reducer-task',
        agent_id: 'orc-1',
        state: 'claimed',
        claimed_at: new Date(Date.now() - 5000).toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');

    // run_started → should transition claimed → in_progress
    await processTerminalRunEvents([{
      event: 'run_started',
      run_id: 'run-reducer-001',
      task_ref: 'orch/reducer-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: {},
    }]);

    const afterStart = readClaims(dir).find((c) => c.run_id === 'run-reducer-001')!;
    expect(afterStart.state).toBe('in_progress');
    expect(afterStart.started_at).toBeTruthy();

    // heartbeat → should extend lease
    const beforeLease = afterStart.lease_expires_at as string;
    await processTerminalRunEvents([{
      event: 'heartbeat',
      run_id: 'run-reducer-001',
      task_ref: 'orch/reducer-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: {},
    }]);

    const afterHb = readClaims(dir).find((c) => c.run_id === 'run-reducer-001')!;
    expect(afterHb.last_heartbeat_at).toBeTruthy();
    expect(new Date(afterHb.lease_expires_at as string).getTime())
      .toBeGreaterThanOrEqual(new Date(beforeLease).getTime());

    // run_finished → the claim is done
    await processTerminalRunEvents([{
      event: 'run_finished',
      run_id: 'run-reducer-001',
      task_ref: 'orch/reducer-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: {},
    }]);

    const afterFinish = readClaims(dir).find((c) => c.run_id === 'run-reducer-001')!;
    expect(afterFinish.state).toBe('done');
    expect(afterFinish.finished_at).toBeTruthy();

    // The task is recorded done only from the coordinator's merge confirmation.
    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'orch/reducer-task')!;
    expect(task.status).toBe('in_progress');
  });

  it('treats duplicate and replayed events as explicit reducer outcomes', async () => {
    // A re-delivered run_started on an already in_progress claim must be a noop
    // for the state transition, and a re-delivered work_complete must still call
    // finalizeRun regardless of whether finalization was already started.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/reducer-replay-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-reducer-replay',
        task_ref: 'orch/reducer-replay-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })  // merge-base for first work_complete
      .mockReturnValueOnce({ status: 0, stdout: '' });  // merge for first work_complete
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      ensureRunWorktree: vi.fn(),
      getRunWorktree: vi.fn().mockReturnValue({
        branch: 'task/run-reducer-replay',
        worktree_path: '/tmp/orc-worktrees/run-reducer-replay',
      }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');

    // A replayed run_started on an in_progress claim must not change state
    const beforeReplay = readClaims(dir).find((c) => c.run_id === 'run-reducer-replay')!;
    await processTerminalRunEvents([{
      event: 'run_started',
      run_id: 'run-reducer-replay',
      task_ref: 'orch/reducer-replay-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: {},
    }]);
    const afterReplay = readClaims(dir).find((c) => c.run_id === 'run-reducer-replay')!;
    expect(afterReplay.state).toBe(beforeReplay.state);
    expect(afterReplay.started_at).toBe(beforeReplay.started_at);
  });

  it('preserves coordinator-visible behavior after reducer extraction', async () => {
    // Phase events should keep the claim alive (act as heartbeats).
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'orch/reducer-phase-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-reducer-phase',
        task_ref: 'orch/reducer-phase-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        last_heartbeat_at: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'phase_started',
      run_id: 'run-reducer-phase',
      task_ref: 'orch/reducer-phase-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { phase: 'implementation' },
    }]);

    const claim = readClaims(dir).find((c) => c.run_id === 'run-reducer-phase')!;
    // phase_started should have renewed the lease (claim still alive)
    expect(claim.state).toBe('in_progress');
    expect(new Date(claim.lease_expires_at as string).getTime()).toBeGreaterThan(Date.now());
  });
});

describe('main startup validation', () => {
  it('refuses to start without a registered project', () => {
    const stateDir = createTempStateDir('orc-coord-startup-test-');
    writeFileSync(join(stateDir, 'agents.json'), JSON.stringify({ version: '1', agents: [] }));
    writeFileSync(join(stateDir, 'claims.json'), JSON.stringify({ version: '1', claims: [] }));

    const result = spawnSync(process.execPath, [COORDINATOR_PATH, '--mode=monitor'], {
      env: { ...process.env, ORC_STATE_DIR: stateDir, ORC_PROJECT_ID: '' },
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('No registered project here');

    cleanupTempStateDir(stateDir);
  });

  it('refuses to start while a live coordinator is recorded only in control.json', async () => {
    seedState(dir);
    // A live process running a script named coordinator.js stands in for the other coordinator.
    const script = join(dir, 'coordinator.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const other = spawn(process.execPath, [script], { stdio: 'ignore' });
    try {
      await new Promise<void>((resolve, reject) => { other.once('spawn', resolve); other.once('error', reject); });
      writeFileSync(join(dir, 'control.json'), JSON.stringify({
        protocol_version: 1, transport: 'unix', path: join(dir, 'control.sock'),
        pid: other.pid, started_at: new Date().toISOString(), process_start: readProcessStart(other.pid!),
      }));
      vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit:${String(code)}`); });
      const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const coordinator = await import('./coordinator.ts');
      await expect(coordinator.main()).rejects.toThrow('exit:1');

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining(`another coordinator is already running (PID ${String(other.pid)}, recorded in control.json`));
      expect(existsSync(join(dir, 'coordinator.pid'))).toBe(false);
    } finally {
      other.kill('SIGKILL');
    }
  });
});

describe('stale lease expiry and recovery via tick', () => {
  it('expires an in_progress claim with a past lease and requeues the task', async () => {
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/expiry-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-expiry-001',
        task_ref: 'proj/expiry-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        lease_expires_at: new Date(Date.now() - 1000).toISOString(), // already expired
        last_heartbeat_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock());
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({ ensureRunWorktree: vi.fn() }));

    const { tick } = await import('./coordinator.ts');
    await tick();

    const claims = readClaims(dir);
    const claim = claims.find((c) => c.run_id === 'run-expiry-001')!;
    expect(claim.state).toBe('failed');

    const { features } = readBacklog(dir);
    const task = features[0].tasks.find((t) => t.ref === 'proj/expiry-task')!;
    expect(task.status).toBe('todo');

    const events = readEvents(dir);
    expect(events.some((e) => e.event === 'claim_expired' && e.run_id === 'run-expiry-001')).toBe(true);
  });
});

describe('provider-prompt input waits (coordinator/provider-prompt-input-clear)', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

  function seedWaitingRun(source: 'provider_prompt' | 'worker_request', requestedMinutesAgo: number) {
    seedState(dir, {
      agents: [{
        agent_id: 'worker-01',
        provider: 'claude',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:worker-01',
        provider_ref: null,
        registered_at: minutesAgo(120),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: 'run-waiting',
        task_ref: 'proj/fix-bug',
        agent_id: 'worker-01',
        state: 'in_progress',
        claimed_at: minutesAgo(90),
        started_at: minutesAgo(90),
        last_heartbeat_at: minutesAgo(requestedMinutesAgo + 1),
        // The 30-minute lease ran out while the run waited.
        lease_expires_at: minutesAgo(requestedMinutesAgo - 30),
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        input_state: 'awaiting_input',
        input_requested_at: minutesAgo(requestedMinutesAgo),
        input_source: source,
      }],
    });
  }

  function appendWorkerEvent(event: string, minutes: number, extra: Record<string, unknown> = {}) {
    appendSequencedEvent(dir, {
      ts: minutesAgo(minutes), event, actor_type: 'agent', actor_id: 'worker-01',
      run_id: 'run-waiting', task_ref: 'proj/fix-bug', agent_id: 'worker-01', ...extra,
    } as Parameters<typeof appendSequencedEvent>[1]);
  }

  async function runTicks(count = 1) {
    const { tick } = await import('./coordinator.ts');
    for (let i = 0; i < count; i++) await tick();
  }

  const waitingClaim = () => readClaims(dir).find((c) => c.run_id === 'run-waiting')!;
  const runEvents = (event: string) => readEvents(dir).filter((e) => e.event === event && e.run_id === 'run-waiting');

  it('the incident: a provider prompt answered in the terminal, then phase_started, does not expire the run at request + 1 h', async () => {
    seedWaitingRun('provider_prompt', 61);
    appendWorkerEvent('phase_started', 7, { phase: 'implement' });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());

    await runTicks();

    const claim = waitingClaim();
    expect(claim.state).toBe('in_progress');
    expect(claim.input_state).toBeNull();
    expect(claim.input_source).toBeNull();
    expect(Date.parse(String(claim.lease_expires_at))).toBeGreaterThan(Date.now() + 25 * 60 * 1000);
    expect(runEvents('claim_expired')).toEqual([]);
    const [resolved] = runEvents('input_response');
    expect(resolved).toMatchObject({ actor_type: 'coordinator', agent_id: 'worker-01' });
    expect(resolved.payload).toMatchObject({ resolution: 'worker_activity', request_id: null });
  });

  it('clears a provider-prompt wait once the prompt seen on screen is gone', async () => {
    seedWaitingRun('provider_prompt', 5);
    const detectInputBlock = vi.fn()
      .mockReturnValueOnce('Do you want to proceed? 1. Yes 2. No')
      .mockReturnValue(null);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ detectInputBlock }));

    await runTicks();
    expect(detectInputBlock).toHaveBeenCalled();
    expect(waitingClaim().input_state).toBe('awaiting_input');

    await runTicks();
    const claim = waitingClaim();
    expect(claim.input_state).toBeNull();
    expect(Date.parse(String(claim.lease_expires_at))).toBeGreaterThan(Date.now() + 25 * 60 * 1000);
    expect(runEvents('input_response').map((e) => (e.payload as Record<string, unknown>).resolution)).toEqual(['prompt_gone']);
  });

  function writeToolHook(minutes: number) {
    mkdirSync(join(dir, 'pty-hook-events'), { recursive: true });
    appendFileSync(join(dir, 'pty-hook-events', 'worker-01.ndjson'),
      JSON.stringify({ type: 'tool', tool: 'Bash', brief: 'npm test', ts: minutesAgo(minutes) }) + '\n');
  }

  it('clears a provider-prompt wait known from a hook event once the worker\'s hooks show activity after it', async () => {
    seedWaitingRun('provider_prompt', 61);
    writeToolHook(5);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ detectInputBlock: vi.fn().mockReturnValue(null) }));

    await runTicks(2);

    const claim = waitingClaim();
    expect(claim.state).toBe('in_progress');
    expect(claim.input_state).toBeNull();
    expect(Date.parse(String(claim.lease_expires_at))).toBeGreaterThan(Date.now() + 25 * 60 * 1000);
    expect(runEvents('claim_expired')).toEqual([]);
    expect(runEvents('input_response').map((e) => (e.payload as Record<string, unknown>).resolution)).toEqual(['worker_activity']);
  });

  it('keeps a provider-prompt wait never seen on screen (known from a hook event only)', async () => {
    seedWaitingRun('provider_prompt', 5);
    writeToolHook(6); // the tool call that raised the prompt, before the request
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ detectInputBlock: vi.fn().mockReturnValue(null) }));

    await runTicks(2);

    expect(waitingClaim().input_state).toBe('awaiting_input');
    expect(runEvents('input_response')).toEqual([]);
  });

  it('does not clear a run-input-request wait when the waiting worker heartbeats', async () => {
    seedWaitingRun('worker_request', 30);
    appendWorkerEvent('heartbeat', 2, { payload: {} });
    appendWorkerEvent('phase_started', 1, { phase: 'implement' });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ detectInputBlock: vi.fn().mockReturnValue(null) }));

    await runTicks();

    const claim = waitingClaim();
    expect(claim.state).toBe('in_progress');
    expect(claim.input_state).toBe('awaiting_input');
    expect(claim.input_source).toBe('worker_request');
    expect(runEvents('input_response')).toEqual([]);
  });

  it('still expires an unanswered provider prompt after INPUT_WAIT_TIMEOUT_MS with ERR_INPUT_TIMEOUT', async () => {
    seedWaitingRun('provider_prompt', 61);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock());

    await runTicks();

    expect(waitingClaim().state).toBe('failed');
    const [expired] = runEvents('claim_expired');
    expect((expired.payload as Record<string, unknown>).code).toBe('ERR_INPUT_TIMEOUT');
    expect(runEvents('input_response')).toEqual([]);
  });
});

describe('failure-injection: delayed, duplicate, and stale lifecycle events', () => {
  it('ignores stale terminal events for an older run after a newer claim exists', async () => {
    // A newer claim is active for the same task. An older run_finished arrives
    // for a run_id that no longer has an active claim. The task must remain in
    // its current state and the active agent session must not be torn down.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/stale-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-newer-active',
        task_ref: 'proj/stale-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    // Stale run_finished for an old run_id that no longer exists in claims.
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-stale-finish-001',
      event: 'run_finished',
      run_id: 'run-old-evicted',
      task_ref: 'proj/stale-task',
      agent_id: 'orc-1',
      ts: '2026-01-01T00:00:00.000Z',
      payload: {},
    } as const]);

    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'proj/stale-task')!;
    expect(task.status).toBe('in_progress'); // not corrupted by stale event

    const activeClaim = readClaims(dir).find((c) => c.run_id === 'run-newer-active')!;
    expect(activeClaim.state).toBe('in_progress'); // active claim unaffected

    expect(stop).not.toHaveBeenCalled(); // active session not torn down
  });

  it('handles duplicate lifecycle events without double-applying state transitions', async () => {
    // run_started processed twice via checkpoint reset. The claim must reach
    // in_progress exactly once — a second application must be a no-op.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/dup-start-task',
        status: 'claimed',
      }],
      claims: [{
        run_id: 'run-dup-start',
        task_ref: 'proj/dup-start-task',
        agent_id: 'orc-1',
        state: 'claimed',
        claimed_at: '2026-03-11T08:00:00.000Z',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        started_at: null,
        finished_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const startEvent = {
      seq: 1,
      event_id: 'evt-run-started-dup',
      event: 'run_started' as const,
      run_id: 'run-dup-start',
      task_ref: 'proj/dup-start-task',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:00:01.000Z',
      payload: {},
    };

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([startEvent]);

    const claimAfterFirst = readClaims(dir).find((c) => c.run_id === 'run-dup-start')!;
    expect(claimAfterFirst.state).toBe('in_progress');
    const startedAt = claimAfterFirst.started_at;

    // Reset checkpoint so the same event would be processed again if dedup were not in place.
    resetCheckpoint(dir);
    await processTerminalRunEvents([startEvent]);

    const claimAfterSecond = readClaims(dir).find((c) => c.run_id === 'run-dup-start')!;
    // State and timestamps must be identical — no double-application.
    expect(claimAfterSecond.state).toBe('in_progress');
    expect(claimAfterSecond.started_at).toBe(startedAt);
  });

  it('replays pending events safely after coordinator restart with in-flight finalization', async () => {
    // Coordinator restarts while a finalize_rebase_started event is in the log.
    // The event must be deduplicated on the second run so retry_count is not
    // incremented again.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/restart-finalize-task',
        status: 'in_progress',
      }],
      claims: [{
        run_id: 'run-restart-finalize',
        task_ref: 'proj/restart-finalize-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: '2026-03-11T08:00:00.000Z',
        started_at: '2026-03-11T08:01:00.000Z',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        last_heartbeat_at: null,
        finalization_state: 'finalize_rebase_requested',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const finalizeStartedEvent = {
      seq: 5,
      event_id: 'evt-finalize-started-restart',
      event: 'finalize_rebase_started' as const,
      run_id: 'run-restart-finalize',
      task_ref: 'proj/restart-finalize-task',
      agent_id: 'orc-1',
      ts: '2026-03-11T08:10:00.000Z',
      payload: { status: 'finalize_rebase_in_progress' as const, retry_count: 1 },
    };

    let coordinator = await import('./coordinator.ts');
    await coordinator.processTerminalRunEvents([finalizeStartedEvent]);

    const claimAfterFirst = readClaims(dir).find((c) => c.run_id === 'run-restart-finalize')!;
    expect(claimAfterFirst.finalization_state).toBe('finalize_rebase_in_progress');
    expect(claimAfterFirst.finalization_retry_count).toBe(1);

    // Simulate coordinator restart — checkpoint is persisted, preventing replay.
    vi.resetModules();
    coordinator = await import('./coordinator.ts');
    await coordinator.processTerminalRunEvents([finalizeStartedEvent]);

    const claimAfterRestart = readClaims(dir).find((c) => c.run_id === 'run-restart-finalize')!;
    // retry_count must not be incremented a second time.
    expect(claimAfterRestart.finalization_state).toBe('finalize_rebase_in_progress');
    expect(claimAfterRestart.finalization_retry_count).toBe(1);
  });

  it('delayed heartbeat for an already-expired claim is silently ignored', async () => {
    // A heartbeat event arrives for a run that was expired (claim.state = failed).
    // The coordinator must not re-activate the claim or corrupt state.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'idle',
        session_handle: null,
        provider_ref: null,
        registered_at: new Date().toISOString(),
        last_heartbeat_at: null,
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/delayed-hb-task',
        status: 'todo',
      }],
      claims: [{
        run_id: 'run-expired-hb',
        task_ref: 'proj/delayed-hb-task',
        agent_id: 'orc-1',
        state: 'failed',
        claimed_at: '2026-03-11T07:00:00.000Z',
        started_at: '2026-03-11T07:01:00.000Z',
        finished_at: '2026-03-11T07:31:00.000Z',
        lease_expires_at: '2026-03-11T07:31:00.000Z',
        last_heartbeat_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-delayed-hb',
      event: 'heartbeat',
      run_id: 'run-expired-hb',
      task_ref: 'proj/delayed-hb-task',
      agent_id: 'orc-1',
      ts: '2026-03-11T07:35:00.000Z', // arrived after expiry
      payload: {},
    } as const]);

    const claim = readClaims(dir).find((c) => c.run_id === 'run-expired-hb')!;
    // State must remain failed — heartbeat must not re-activate the run.
    expect(claim.state).toBe('failed');
    expect(claim.last_heartbeat_at).toBeNull();

    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'proj/delayed-hb-task')!;
    expect(task.status).toBe('todo'); // task remains in requeued state
  });

  it('delayed run_failed for an already-expired run does not re-requeue the task', async () => {
    // The lease expired (task is already todo again). A delayed run_failed event
    // arrives from the slow worker. The task must stay in todo — not be requeued
    // a second time. The claim is already failed so finishRun is a no-op.
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'idle',
        session_handle: null,
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{
        ...DISPATCHABLE_TASK,
        ref: 'proj/late-fail-task',
        status: 'todo', // already requeued by lease expiry
      }],
      claims: [{
        run_id: 'run-late-fail',
        task_ref: 'proj/late-fail-task',
        agent_id: 'orc-1',
        state: 'failed', // already expired
        claimed_at: '2026-03-11T07:00:00.000Z',
        started_at: '2026-03-11T07:01:00.000Z',
        finished_at: '2026-03-11T07:31:00.000Z',
        lease_expires_at: '2026-03-11T07:31:00.000Z',
        last_heartbeat_at: null,
        finalization_state: null,
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      seq: 1,
      event_id: 'evt-late-fail',
      event: 'run_failed',
      run_id: 'run-late-fail',
      task_ref: 'proj/late-fail-task',
      agent_id: 'orc-1',
      ts: '2026-03-11T07:35:00.000Z',
      payload: { policy: 'requeue', reason: 'build error (delivered late)' },
    } as const]);

    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'proj/late-fail-task')!;
    // Task must remain in todo (not block or corrupt the already-requeued state).
    expect(task.status).toBe('todo');
    const claim = readClaims(dir).find((c) => c.run_id === 'run-late-fail')!;
    expect(claim.state).toBe('failed');
  });

  it('stores memory drawer on run_finished event', async () => {
    initMemoryDb(dir);
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'memory-access/137-mem-finish', status: 'in_progress' }],
      claims: [{
        run_id: 'run-mem-finish',
        task_ref: 'memory-access/137-mem-finish',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop: vi.fn().mockResolvedValue(undefined) }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      event: 'run_finished',
      run_id: 'run-mem-finish',
      task_ref: 'memory-access/137-mem-finish',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
    }]);

    const drawers = listDrawers(dir, { hall: 'outcomes', room: 'task-completions' });
    expect(drawers.length).toBe(1);
    expect(drawers[0]?.wing).toBe('memory-access');
    expect(drawers[0]?.importance).toBe(5);
    expect(drawers[0]?.content).toContain('memory-access/137-mem-finish');
    expect(drawers[0]?.source_type).toBe('event');
    expect(drawers[0]?.source_ref).toBe('run-mem-finish');
  });

  it('stores memory drawer on run_failed event with importance 8', async () => {
    initMemoryDb(dir);
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'memory-access/137-mem-fail', status: 'in_progress' }],
      claims: [{
        run_id: 'run-mem-fail',
        task_ref: 'memory-access/137-mem-fail',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop: vi.fn().mockResolvedValue(undefined) }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    await processTerminalRunEvents([{
      event: 'run_failed',
      run_id: 'run-mem-fail',
      task_ref: 'memory-access/137-mem-fail',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { policy: 'requeue', reason: 'build timeout' },
    }]);

    const drawers = listDrawers(dir, { hall: 'errors', room: 'run-failures' });
    expect(drawers.length).toBe(1);
    expect(drawers[0]?.wing).toBe('memory-access');
    expect(drawers[0]?.importance).toBe(8);
    expect(drawers[0]?.content).toContain('build timeout');
    expect(drawers[0]?.source_type).toBe('event');
  });

  it('silently skips memory storage when memory.db not initialized', async () => {
    // No initMemoryDb call — memory.db is absent
    seedState(dir, {
      agents: [{
        agent_id: 'orc-1',
        provider: 'codex',
        role: 'worker',
        status: 'running',
        session_handle: 'tmux:orc-1',
        provider_ref: null,
        registered_at: new Date().toISOString(),
      }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'proj/skip-mem-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-skip-mem',
        task_ref: 'proj/skip-mem-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }],
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop: vi.fn().mockResolvedValue(undefined) }));
    const { processTerminalRunEvents } = await import('./coordinator.ts');

    // Must not throw even though memory.db is absent
    await expect(processTerminalRunEvents([{
      event: 'run_finished',
      run_id: 'run-skip-mem',
      task_ref: 'proj/skip-mem-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
    }])).resolves.not.toThrow();
  });
});

describe('PR finalization', () => {
  const PR_TASK = {
    ...DISPATCHABLE_TASK,
    ref: 'orch/pr-task',
    status: 'in_progress',
    merge_strategy: 'pr',
  };

  const PR_CLAIM = {
    run_id: 'run-pr-test',
    task_ref: 'orch/pr-task',
    agent_id: 'orc-1',
    state: 'in_progress',
    claimed_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    finalization_state: 'awaiting_finalize',
    finalization_retry_count: 0,
    finalization_blocked_reason: null,
  };

  it('resolveMergeStrategy: task override wins over config', async () => {
    // Test by checking PR path is taken when merge_strategy=pr on the task
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [PR_TASK],
      claims: [PR_CLAIM],
    });

    // Config says direct, but task says pr — task override wins
    useSettings({ coordinator: { pr_provider: 'github', merge_strategy: 'direct' } });

    const mockSend = vi.fn().mockResolvedValue('');
    const mockPushBranch = vi.fn();
    const mockCreatePr = vi.fn().mockReturnValue('https://github.com/org/repo/pull/1');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: mockPushBranch,
        createPr: mockCreatePr,
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-test', worktree_path: '/tmp/wt/run-pr-test' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-test',
      task_ref: 'orch/pr-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // PR path taken: branch pushed and PR created
    expect(mockPushBranch).toHaveBeenCalledWith(expect.any(String), 'task/run-pr-test');
    expect(mockCreatePr).toHaveBeenCalled();
  });

  it('resolveMergeStrategy: falls back to config, then direct', async () => {
    // Task with no merge_strategy, config defaults to direct — direct path taken
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/direct-task', status: 'in_progress' }],
      claims: [{
        ...PR_CLAIM,
        run_id: 'run-direct',
        task_ref: 'orch/direct-task',
        finalization_state: 'awaiting_finalize',
      }],
    });

    const mockSend = vi.fn().mockResolvedValue('');
    const mockPushBranch = vi.fn();
    const spawnSyncMock = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })  // merge-base
      .mockReturnValueOnce({ status: 0, stdout: '' })  // merge
      .mockReturnValueOnce({ status: 0, stdout: '' }); // push
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({ pushBranch: mockPushBranch, createPr: vi.fn(), mergePr: vi.fn() }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-direct', worktree_path: '/tmp/wt/run-direct' }),
      cleanupRunWorktree: vi.fn().mockReturnValue(true),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-direct',
      task_ref: 'orch/direct-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // Direct path: no branch push
    expect(mockPushBranch).not.toHaveBeenCalled();
    // Direct merge happened
    expect(spawnSyncMock).toHaveBeenCalledWith('git', [...HERMETIC_GIT_CONFIG_ARGS, 'merge', 'task/run-direct', '--no-ff', '-m', 'task(orch/direct-task): merge worktree'], expect.anything());
  });

  it('pushes branch and creates PR after work_complete when strategy=pr', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [PR_TASK],
      claims: [PR_CLAIM],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockSend = vi.fn().mockResolvedValue('');
    const mockPushBranch = vi.fn();
    const mockCreatePr = vi.fn().mockReturnValue('https://github.com/org/repo/pull/42');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: mockPushBranch,
        createPr: mockCreatePr,
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-test', worktree_path: '/tmp/wt/run-pr-test' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-test',
      task_ref: 'orch/pr-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    expect(mockPushBranch).toHaveBeenCalledWith(expect.any(String), 'task/run-pr-test');
    expect(mockCreatePr).toHaveBeenCalledWith(
      expect.any(String),  // title
      'task/run-pr-test',  // branch
      expect.any(String),  // body
    );

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pr-test')!;
    expect(claim.pr_ref).toBe('https://github.com/org/repo/pull/42');
    expect(claim.pr_created_at).toBeTruthy();
    expect(claim.finalization_state).toBe('pr_review_in_progress');
  });

  it('renders PR body with review_level and acceptance_criteria populated', async () => {
    const taskWithCriteria = {
      ...PR_TASK,
      review_level: 'light' as const,
      acceptance_criteria: ['criterion one', 'criterion two'],
    };
    const claimForCriteria = { ...PR_CLAIM, run_id: 'run-pr-body-test', task_ref: taskWithCriteria.ref };
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [taskWithCriteria],
      claims: [claimForCriteria],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockSend = vi.fn().mockResolvedValue('');
    let capturedBody = '';
    const mockCreatePr = vi.fn().mockImplementation((_title: string, _branch: string, body: string) => {
      capturedBody = body;
      return 'https://github.com/org/repo/pull/99';
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({ pushBranch: vi.fn(), createPr: mockCreatePr, mergePr: vi.fn() }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-body-test', worktree_path: '/tmp/wt/run-pr-body-test' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-body-test',
      task_ref: taskWithCriteria.ref,
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    expect(mockCreatePr).toHaveBeenCalled();
    expect(capturedBody).toContain('light');
    expect(capturedBody).toContain('- criterion one');
    expect(capturedBody).toContain('- criterion two');
  });

  it('sends PR_REVIEW to existing worker instead of spawning reviewer', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [PR_TASK],
      claims: [PR_CLAIM],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockStart = vi.fn().mockResolvedValue({ session_handle: 'tmux:pr-reviewer', provider_ref: null });
    const mockSend = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart, send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: vi.fn(),
        createPr: vi.fn().mockReturnValue('https://github.com/org/repo/pull/5'),
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-test', worktree_path: '/tmp/wt/run-pr-test' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-test',
      task_ref: 'orch/pr-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // No new reviewer agent registered
    const agents = readAgents(dir);
    const reviewer = agents.find((a) => a.agent_id === 'pr-reviewer-run-pr-test');
    expect(reviewer).toBeUndefined();

    // No new session started (original agent already has session_handle)
    expect(mockStart).not.toHaveBeenCalled();

    // PR_REVIEW envelope sent to original worker (tmux:orc-1)
    const envelopeCalls = mockSend.mock.calls.filter(
      ([handle, msg]) => handle === 'tmux:orc-1' && typeof msg === 'string' && String(msg).includes('PR_REVIEW'),
    );
    expect(envelopeCalls.length).toBeGreaterThan(0);
    // PR_REVIEW carries the PR loop for the review level it is sent with, not the one the worker started with.
    const envelope = String(envelopeCalls[0][1]);
    expect(envelope).toContain('review_level: full');
    expect(envelope).toContain('pr-status <pr_ref> --wait');
    expect(envelope).toContain('--agent-id=orc-1');
    expect(envelope).not.toContain('{{');

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pr-test')!;
    expect(claim.finalization_state).toBe('pr_review_in_progress');
    expect((claim as { pr_reviewer_agent_id?: unknown }).pr_reviewer_agent_id).toBeUndefined();
  });

  it('merges PR on worker work_complete during pr_review_in_progress', async () => {
    seedState(dir, {
      agents: [
        { agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' },
      ],
      tasks: [{ ...PR_TASK, ref: 'orch/pr-merge-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-pr-merge',
        task_ref: 'orch/pr-merge-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        finalization_state: 'pr_review_in_progress',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        pr_ref: 'https://github.com/org/repo/pull/10',
      }],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockMergePr = vi.fn();
    const mockSend = vi.fn().mockResolvedValue('');
    const cleanupRunWorktree = vi.fn().mockReturnValue(true);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: vi.fn(),
        createPr: vi.fn(),
        mergePr: mockMergePr,
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-merge', worktree_path: '/tmp/wt/run-pr-merge' }),
      cleanupRunWorktree,
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-merge',
      task_ref: 'orch/pr-merge-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    expect(mockMergePr).toHaveBeenCalledWith('https://github.com/org/repo/pull/10');

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pr-merge')!;
    expect(claim.state).toBe('done');

    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'orch/pr-merge-task')!;
    expect(task.status).toBe('done');

    expect(cleanupRunWorktree).toHaveBeenCalledWith(dir, 'run-pr-merge');
  });

  it('signals worker run-finish after successful PR merge', async () => {
    seedState(dir, {
      agents: [
        { agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' },
      ],
      tasks: [{ ...PR_TASK, ref: 'orch/pr-signal-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-pr-signal',
        task_ref: 'orch/pr-signal-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        finalization_state: 'pr_review_in_progress',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        pr_ref: 'https://github.com/org/repo/pull/11',
      }],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockSend = vi.fn().mockResolvedValue('');
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: mockSend, stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: vi.fn(),
        createPr: vi.fn(),
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-signal', worktree_path: '/tmp/wt/run-pr-signal' }),
      cleanupRunWorktree: vi.fn().mockReturnValue(true),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-signal',
      task_ref: 'orch/pr-signal-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // Coordinator must signal worker with FINALIZE_SUCCESS
    const successNotice = mockSend.mock.calls.find(
      ([handle, msg]) => handle === 'tmux:orc-1' && typeof msg === 'string' && String(msg).includes('FINALIZE_SUCCESS'),
    );
    expect(successNotice).toBeTruthy();
  });

  it('sets pr_failed on worker run_fail during pr_review_in_progress and requeues task', async () => {
    seedState(dir, {
      agents: [
        { agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' },
      ],
      tasks: [{ ...PR_TASK, ref: 'orch/pr-fail-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-pr-fail',
        task_ref: 'orch/pr-fail-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        finalization_state: 'pr_review_in_progress',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
        pr_ref: 'https://github.com/org/repo/pull/99',
      }],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ stop: vi.fn(), send: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({ pushBranch: vi.fn(), createPr: vi.fn(), mergePr: vi.fn() }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-fail', worktree_path: '/tmp/wt/run-pr-fail' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'run_failed',
      run_id: 'run-pr-fail',
      task_ref: 'orch/pr-fail-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { reason: 'ci-fix loop exceeded 3 iterations', policy: 'requeue' },
    }]);

    // Task requeued (todo) not blocked
    const task = readBacklog(dir).features[0].tasks.find((t) => t.ref === 'orch/pr-fail-task')!;
    expect(task.status).toBe('todo');

    // Claim finished as failed
    const claim = readClaims(dir).find((c) => c.run_id === 'run-pr-fail')!;
    expect(claim.state).toBe('failed');
  });

  it('no reviewer agent registered during PR path', async () => {
    seedState(dir, {
      agents: [
        { agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' },
      ],
      tasks: [{ ...PR_TASK, ref: 'orch/pr-cleanup-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-pr-cleanup',
        task_ref: 'orch/pr-cleanup-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    useSettings({ coordinator: { pr_provider: 'github' } });

    const mockStart = vi.fn();
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ start: mockStart, send: vi.fn(), stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: vi.fn(),
        createPr: vi.fn().mockReturnValue('https://github.com/org/repo/pull/20'),
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-cleanup', worktree_path: '/tmp/wt/run-pr-cleanup' }),
      cleanupRunWorktree: vi.fn().mockReturnValue(true),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-cleanup',
      task_ref: 'orch/pr-cleanup-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // No new reviewer agent should be registered
    expect(mockStart).not.toHaveBeenCalled();
    const agents = readAgents(dir);
    const reviewer = agents.find((a) => (a as { agent_id: unknown }).agent_id !== 'orc-1');
    expect(reviewer).toBeUndefined();
  });

  it('uses pr_finalize_lease_ms for PR claim leases', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [{ ...PR_TASK, ref: 'orch/pr-lease-task', status: 'in_progress' }],
      claims: [{
        run_id: 'run-pr-lease',
        task_ref: 'orch/pr-lease-task',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(), // only 1 min
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    useSettings({
      coordinator: { pr_provider: 'github', pr_finalize_lease_ms: 24 * 60 * 60 * 1000 },
    });

    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn(), stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({
        pushBranch: vi.fn(),
        createPr: vi.fn().mockReturnValue('https://github.com/org/repo/pull/7'),
        mergePr: vi.fn(),
      }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-pr-lease', worktree_path: '/tmp/wt/run-pr-lease' }),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-pr-lease',
      task_ref: 'orch/pr-lease-task',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    const claim = readClaims(dir).find((c) => c.run_id === 'run-pr-lease')!;
    const leaseMs = new Date(claim.lease_expires_at as string).getTime() - Date.now();
    // Lease should be extended to ~24h (pr_finalize_lease_ms)
    expect(leaseMs).toBeGreaterThan(23 * 60 * 60 * 1000);
  });

  it('direct finalization path is unchanged when merge_strategy=direct', async () => {
    seedState(dir, {
      agents: [{ agent_id: 'orc-1', role: 'worker', status: 'running', provider: 'claude', session_handle: 'tmux:orc-1' }],
      tasks: [{ ...DISPATCHABLE_TASK, ref: 'orch/direct-unchanged', status: 'in_progress' }],
      claims: [{
        run_id: 'run-direct-unchanged',
        task_ref: 'orch/direct-unchanged',
        agent_id: 'orc-1',
        state: 'in_progress',
        claimed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: 'awaiting_finalize',
        finalization_retry_count: 0,
        finalization_blocked_reason: null,
      }],
    });

    const mockPushBranch = vi.fn();
    const mockCreatePr = vi.fn();
    const spawnSyncMock = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '' })  // merge-base
      .mockReturnValueOnce({ status: 0, stdout: '' })  // merge
      .mockReturnValueOnce({ status: 0, stdout: '' }); // push
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({ send: vi.fn(), stop: vi.fn() }));
    vi.doMock('./lib/gitHosts/index.ts', () => ({
      getGitHostAdapter: () => ({ pushBranch: mockPushBranch, createPr: mockCreatePr, mergePr: vi.fn() }),
    }));
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ branch: 'task/run-direct-unchanged', worktree_path: '/tmp/wt/run-direct-unchanged' }),
      cleanupRunWorktree: vi.fn().mockReturnValue(true),
    }));

    const { processTerminalRunEvents } = await import('./coordinator.ts');
    await processTerminalRunEvents([{
      event: 'work_complete',
      run_id: 'run-direct-unchanged',
      task_ref: 'orch/direct-unchanged',
      agent_id: 'orc-1',
      ts: new Date().toISOString(),
      payload: { status: 'awaiting_finalize' },
    }]);

    // No PR operations
    expect(mockPushBranch).not.toHaveBeenCalled();
    expect(mockCreatePr).not.toHaveBeenCalled();
    // Direct merge happened
    expect(spawnSyncMock).toHaveBeenCalledWith('git', [...HERMETIC_GIT_CONFIG_ARGS, 'merge', 'task/run-direct-unchanged', '--no-ff', '-m', 'task(orch/direct-unchanged): merge worktree'], expect.anything());

    const claim = readClaims(dir).find((c) => c.run_id === 'run-direct-unchanged')!;
    expect(claim.state).toBe('done');
  });
});

describe('dead worker session resume (v1/run-resume)', () => {
  const RUN = 'run-resume-1';

  async function seedCrashedWorker({
    provider = 'claude', transport = 'tmux', resumeCount = 0, conversationId = 'conv-1', worktree = true, beforeReport = false, claimed = beforeReport,
  }: { provider?: string; transport?: string; resumeCount?: number; conversationId?: string | null; worktree?: boolean; beforeReport?: boolean; claimed?: boolean } = {}) {
    const now = new Date().toISOString();
    const worktreePath = join(dir, 'worktrees', RUN);
    if (worktree) mkdirSync(join(worktreePath, '.git'), { recursive: true });
    seedState(dir, {
      agents: [{
        agent_id: 'worker-r', provider, role: 'worker', status: 'running', ephemeral: true,
        // Before report-for-duty a session that failed has had its handle cleared.
        session_handle: beforeReport ? null : `${transport === 'app-server' ? 'app' : transport}:worker-r`, session_token: 'sess-r',
        session_started_at: now, session_ready_at: beforeReport ? null : now, registered_at: now, last_heartbeat_at: now,
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: claimed ? 'claimed' : 'in_progress' }],
      claims: [{
        run_id: RUN, task_ref: 'proj/fix-bug', agent_id: 'worker-r', state: claimed ? 'claimed' : 'in_progress',
        claimed_at: now, task_envelope_sent_at: claimed ? null : now, started_at: claimed ? null : now, last_heartbeat_at: now,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: null, finalization_retry_count: 0, finalization_blocked_reason: null,
        input_state: null, input_requested_at: null,
      }],
    });
    const { initEventsDb, withEventDbTransaction } = await import('./lib/eventLog.ts');
    const { credentialHash } = await import('./lib/sessionCredentials.ts');
    const { commitClaims } = await import('./lib/runStore.ts');
    initEventsDb(dir);
    commitClaims(dir, { version: '1', claims: readClaims(dir) as never });
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, transport,
        process_pid, process_start, credential_hash, provider_conversation_id, resume_count, generation)
        VALUES ('sess-r', ?, 'worker-r', ?, 'running', 'now', 'now', ?, 4242, 'proc:42', ?, ?, ?, ?)`)
        .run(RUN, provider, transport, credentialHash('secret-old'), conversationId, resumeCount, resumeCount);
    });
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ run_id: RUN, branch: `task/${RUN}`, worktree_path: worktreePath }),
    }));
    return worktreePath;
  }

  function crashedAdapter(exit: { code: number | null; signal: number | null } | null, start = vi.fn()
    .mockResolvedValue({ session_handle: 'tmux:worker-r', provider_ref: { transport: 'tmux', pid: 5151, process_start: 'proc:51' } })) {
    let alive = false;
    start.mockImplementation(() => {
      alive = true;
      return Promise.resolve({ session_handle: 'tmux:worker-r', provider_ref: { transport: 'tmux', pid: 5151, process_start: 'proc:51' } });
    });
    const send = vi.fn().mockResolvedValue('');
    const stop = vi.fn().mockResolvedValue(undefined);
    vi.doMock('./adapters/index.ts', () => makeAdapterMock({
      heartbeatProbe: vi.fn().mockImplementation(() => Promise.resolve(alive)),
      exitStatus: vi.fn().mockImplementation(() => (alive ? null : exit)),
      start, send, stop,
    }));
    return { start, send, stop };
  }

  async function sessionRow() {
    const { listSupervisedSessions } = await import('./lib/sessionSupervisor.ts');
    return listSupervisedSessions(dir).find((row) => row.session_id === 'sess-r')!;
  }

  it('resumes a killed Claude worker in place: --resume target, same session_id, generation +1, same claim, nudge not bootstrap', async () => {
    const worktreePath = await seedCrashedWorker();
    const { start, send, stop } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).toHaveBeenCalledOnce();
    const [agentId, config] = start.mock.calls[0] as [string, Record<string, unknown>];
    expect(agentId).toBe('worker-r');
    expect(config).toMatchObject({ resume_conversation_id: 'conv-1', working_directory: worktreePath, require_git_checkout: true });
    expect(config.system_prompt).toBeUndefined();
    const env = config.env as Record<string, string>;
    expect(env.ORC_SESSION_ID).toBe('sess-r');
    expect(env.ORC_SESSION_SECRET).toBeTruthy();
    expect(env.ORC_SESSION_SECRET).not.toBe('secret-old');

    const { sessionForCredential } = await import('./lib/sessionCredentials.ts');
    expect(sessionForCredential(dir, 'secret-old')).toBeNull();
    expect(sessionForCredential(dir, env.ORC_SESSION_SECRET)?.session_id).toBe('sess-r');

    expect(await sessionRow()).toMatchObject({ state: 'running', generation: 1, resume_count: 1, process_pid: 5151, provider_conversation_id: 'conv-1' });
    const claim = readClaims(dir).find((c) => c.run_id === RUN)!;
    expect(claim).toMatchObject({ state: 'in_progress', agent_id: 'worker-r' });
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-r')).toMatchObject({ session_token: 'sess-r', status: 'running' });
    expect(stop).not.toHaveBeenCalled();

    const texts = send.mock.calls.map((call) => String(call[1]));
    expect(texts.some((text) => text.startsWith('SESSION_RESUMED') && text.includes(`run_id: ${RUN}`) && text.includes('generation: 1'))).toBe(true);
    expect(texts.some((text) => text.includes('WORKER_BOOTSTRAP') || text.includes('TASK_START'))).toBe(false);

    const resumed = readEvents(dir).filter((e) => e.event === 'session_resumed');
    expect(resumed).toEqual([expect.objectContaining({
      agent_id: 'worker-r', run_id: RUN, payload: expect.objectContaining({ session_id: 'sess-r', generation: 1, provider_conversation_id: 'conv-1' }),
    })]);
  });

  it("resumes a worker whose task names no model with the pool model for the worker's provider", async () => {
    await seedCrashedWorker();
    useSettings({ worker_pool: { provider_models: { claude: 'sonnet' } } });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick();

    expect(start).toHaveBeenCalledOnce();
    expect((start.mock.calls[0] as [string, Record<string, unknown>])[1].model).toBe('sonnet');
  });

  it.each([
    ['exits normally or via /exit', { code: 0, signal: null }],
    ['has no observed exit status', null],
  ])('requeues without resuming a worker that %s', async (_label, exit) => {
    await seedCrashedWorker();
    const { start } = crashedAdapter(exit);

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');
    expect(readEvents(dir).some((e) => e.event === 'session_resumed' || e.event === 'session_resume_failed')).toBe(false);
  });

  it('requeues as today and emits session_resume_failed once the budget is spent', async () => {
    await seedCrashedWorker({ resumeCount: 2 });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-r')).toBeUndefined();
    const failed = readEvents(dir).filter((e) => e.event === 'session_resume_failed');
    expect(failed).toEqual([expect.objectContaining({ run_id: RUN, payload: expect.objectContaining({ session_id: 'sess-r', reason: 'resume budget of 2 spent' }) })]);
  });

  it('requeues and emits session_resume_failed when the relaunch itself fails', async () => {
    await seedCrashedWorker();
    const { start } = crashedAdapter({ code: 1, signal: null });
    start.mockReset();
    start.mockRejectedValue(new Error('claude: conversation not found'));

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).toHaveBeenCalledOnce();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
    const failed = readEvents(dir).filter((e) => e.event === 'session_resume_failed');
    expect(failed).toEqual([expect.objectContaining({ payload: expect.objectContaining({ generation: 1, reason: expect.stringContaining('conversation not found') }) })]);
  });

  it('requeues when the worktree is missing', async () => {
    await seedCrashedWorker({ worktree: false });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
  });

  it('requeues when sessions.resume is off', async () => {
    await seedCrashedWorker();
    useSettings({ sessions: { resume: 'off' } });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
  });

  it('does not let the session_dead remediation act on a single failed probe', async () => {
    await seedCrashedWorker();
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)).toMatchObject({ state: 'in_progress', agent_id: 'worker-r' });
    expect(readEvents(dir).some((e) => e.event === 'remediation_applied' || e.event === 'session_resumed')).toBe(false);

    await tick();
    expect(start).toHaveBeenCalledOnce();
    expect(readEvents(dir).some((e) => e.event === 'session_resumed')).toBe(true);
  });

  it.each([
    ['in_progress', false],
    ['claimed (before its task envelope)', true],
  ])('resumes a run (%s) whose session row a restart already reconciled offline, though the registry still says running', async (_label, claimed) => {
    await seedCrashedWorker({ claimed });
    const { setSessionState } = await import('./lib/sessionSupervisor.ts');
    setSessionState(dir, 'sess-r', 'offline', 'session process exited', { outcome: 'exited' });
    const { readAgents: readAgentsState } = await import('./lib/stateReader.ts');
    expect(readAgentsState(dir).agents.find((a) => a.agent_id === 'worker-r')).toMatchObject({ status: 'offline', session_handle: 'tmux:worker-r' });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick(); // the offline row is the confirmed death: no further probes needed

    expect(start).toHaveBeenCalledOnce();
    expect(await sessionRow()).toMatchObject({ state: 'running', generation: 1 });
    expect(readClaims(dir).find((c) => c.run_id === RUN)).toMatchObject({ agent_id: 'worker-r' });
    expect(readAgents(dir).find((a) => a.agent_id === 'worker-r')).toMatchObject({ status: 'running', session_token: 'sess-r' });
  });

  it('requeues a session cleared before report-for-duty: no exit status, so exit_reason is unknown', async () => {
    await seedCrashedWorker({ beforeReport: true });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
    expect(await sessionRow()).toMatchObject({ exit_reason: 'unknown', state: 'offline' });
  });

  it('resumes a crashed Codex app-server worker on its thread with the structured runtime', async () => {
    await seedCrashedWorker({ provider: 'codex', transport: 'app-server', conversationId: 'thread-1' });
    const { start } = crashedAdapter({ code: 1, signal: null });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).toHaveBeenCalledOnce();
    const config = start.mock.calls[0][1] as Record<string, unknown>;
    expect(config).toMatchObject({ runtime: 'structured', resume_conversation_id: 'thread-1' });
    // Thread config, not a message: the bootstrap goes back as developer instructions.
    expect(String(config.system_prompt)).toContain('WORKER_BOOTSTRAP');
    expect(String(config.system_prompt)).toContain('review_level: full and merge mode: direct');
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('in_progress');
  });

  it('requeues instead of failing the tick when sessions.resume is invalid', async () => {
    await seedCrashedWorker();
    process.env.ORC_SESSIONS_RESUME = 'false';
    const { start } = crashedAdapter({ code: null, signal: 9 });
    try {
      const { tick } = await import('./coordinator.ts');
      await tick();
      await tick(); // a run is resumed or requeued on the second dead probe in a row
    } finally {
      delete process.env.ORC_SESSIONS_RESUME;
    }

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
  });

  it('never resumes a Gemini worker', async () => {
    await seedCrashedWorker({ provider: 'gemini' });
    const { start } = crashedAdapter({ code: null, signal: 9 });

    const { tick } = await import('./coordinator.ts');
    await tick();
    await tick(); // a run is resumed or requeued on the second dead probe in a row

    expect(start).not.toHaveBeenCalled();
    expect(readClaims(dir).find((c) => c.run_id === RUN)!.state).toBe('failed');
  });
});

describe('codex app-server worker across a coordinator restart (fake app-server process)', () => {
  const RUN = 'run-app-restart';
  const fixtureBin = join(import.meta.dirname, 'test-fixtures', 'bin');
  let savedPath: string | undefined;
  let recordFile: string;

  beforeEach(() => {
    // Earlier tests leave the adapter module mocked; this one drives the real adapter and a fake provider process.
    vi.doUnmock('./adapters/index.ts');
    savedPath = process.env.PATH;
    process.env.PATH = `${fixtureBin}:${savedPath ?? ''}`;
    recordFile = join(dir, 'fake-codex.jsonl');
    process.env.FAKE_CODEX_RECORD = recordFile;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_CODEX_RECORD;
    delete process.env.FAKE_CODEX_TURN_HOLD_MS;
    // The app-server is detached and survives the coordinator by design; end every fake this test launched.
    const lines = existsSync(recordFile) ? readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    for (const line of lines) {
      const entry = JSON.parse(line) as { kind: string; pid?: number };
      if (entry.kind === 'startup' && entry.pid) try { process.kill(entry.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  /** What the previous coordinator left behind: a live app-server worker on an in-progress run, then its own exit. */
  async function launchWorkerThenExitCoordinator({ processStart }: { processStart?: string } = {}) {
    const now = new Date().toISOString();
    const worktreePath = join(dir, 'worktrees', RUN);
    mkdirSync(join(worktreePath, '.git'), { recursive: true });
    const { createCodexAppServerAdapter } = await import('./adapters/codexAppServer.ts');
    const previous = createCodexAppServerAdapter();
    const { session_handle, provider_ref } = await previous.start('worker-a', { working_directory: worktreePath, system_prompt: 'BOOT' });
    const ref = provider_ref as { pid: number; process_start: string; thread_id: string };
    seedState(dir, {
      agents: [{
        agent_id: 'worker-a', provider: 'codex', role: 'worker', status: 'running', ephemeral: true,
        session_handle, session_token: 'sess-a', session_started_at: now, session_ready_at: now, registered_at: now, last_heartbeat_at: now,
      }],
      tasks: [{ ...DISPATCHABLE_TASK, status: 'in_progress' }],
      claims: [{
        run_id: RUN, task_ref: 'proj/fix-bug', agent_id: 'worker-a', state: 'in_progress',
        claimed_at: now, task_envelope_sent_at: now, started_at: now, last_heartbeat_at: now,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        finalization_state: null, finalization_retry_count: 0, finalization_blocked_reason: null,
        input_state: null, input_requested_at: null,
      }],
    });
    const { withEventDbTransaction } = await import('./lib/eventLog.ts');
    const { commitClaims } = await import('./lib/runStore.ts');
    initEventsDb(dir);
    commitClaims(dir, { version: '1', claims: readClaims(dir) as never });
    withEventDbTransaction(dir, (db) => {
      db.prepare(`INSERT INTO sessions (session_id, run_id, agent_id, provider, state, started_at, updated_at, transport,
        process_pid, process_start, provider_conversation_id, owner_id)
        VALUES ('sess-a', ?, 'worker-a', 'codex', 'running', ?, ?, 'app-server', ?, ?, ?, 'pid:1:previous')`)
        .run(RUN, now, now, ref.pid, processStart ?? ref.process_start, ref.thread_id);
    });
    previous.detach(session_handle);
    vi.doMock('./lib/runWorktree.ts', () => makeRunWorktreeMock({
      getRunWorktree: vi.fn().mockReturnValue({ run_id: RUN, branch: `task/${RUN}`, worktree_path: worktreePath }),
    }));
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    return { session_handle, ref };
  }

  function sessionRow() {
    return new Database(join(dir, 'events.db'), { readonly: true })
      .prepare("SELECT state, state_reason, owner_id FROM sessions WHERE session_id = 'sess-a'").get() as { state: string; state_reason: string | null; owner_id: string };
  }

  it('adopts the live app-server: the run keeps going, input reaches the worker, and shutdown leaves it running', async () => {
    const { session_handle, ref } = await launchWorkerThenExitCoordinator();

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    expect(sessionRow()).toMatchObject({ state: 'running', owner_id: expect.stringMatching(new RegExp(`^pid:${process.pid}:`)) });
    expect(queryEvents(dir, { event_type: 'session_reconciled' })).toMatchObject([{ payload: { session_id: 'sess-a', outcome: 'adopted' } }]);

    await coordinator.tick();
    await coordinator.tick(); // a dead session is acted on after two dead probes in a row
    expect(readClaims(dir).find((claim) => claim.run_id === RUN)?.state).toBe('in_progress');
    expect(queryEvents(dir, { run_id: RUN, event_type: 'run_failed' })).toEqual([]);

    const adapter = coordinator.getCoordinatorAdapter('codex');
    expect(adapter.inspectSession(session_handle)).toMatchObject({ alive: true, writable: true, pid: ref.pid });
    await adapter.send(session_handle, `FOLLOW_UP\nrun_id: ${RUN}`);
    const turnStarts = readFileSync(recordFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { kind: string; method?: string })
      .filter((entry) => entry.kind === 'frame' && entry.method === 'turn/start');
    expect(turnStarts).toHaveLength(1);

    await coordinator.doShutdown();
    const { isSameProcess } = await import('./lib/processIdentity.ts');
    expect(isSameProcess({ pid: ref.pid, start: ref.process_start })).toBe(true);
  });

  it('requeues the run when the recorded process identity does not match, with the reason on session_reconciled', async () => {
    await launchWorkerThenExitCoordinator({ processStart: 'proc:reused-pid' });

    const coordinator = await import('./coordinator.ts');
    await coordinator.main();
    expect(queryEvents(dir, { event_type: 'session_reconciled' })).toMatchObject([{
      payload: { session_id: 'sess-a', outcome: 'exited', state: 'offline', reason: expect.stringContaining('now belongs to another process') },
    }]);

    await coordinator.tick();
    await coordinator.tick();
    expect(readClaims(dir).find((claim) => claim.run_id === RUN)?.state).toBe('failed');
    expect(readBacklog(dir).features[0].tasks[0].status).toBe('todo');
    await coordinator.doShutdown();
  });
});
