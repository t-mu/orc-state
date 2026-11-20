import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createTempStateDir, cleanupTempStateDir } from '../test-fixtures/stateHelpers.ts';
import { ControlClient } from './controlClient.ts';
import type { ControlHealth } from './controlServer.ts';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: spawnMock }));

const findLiveCoordinatorMock = vi.hoisted(() => vi.fn());
vi.mock('./coordinatorLiveness.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./coordinatorLiveness.ts')>();
  return { ...actual, findLiveCoordinator: vi.fn((stateDir: string) => findLiveCoordinatorMock(stateDir) ?? actual.findLiveCoordinator(stateDir)) };
});
const isZombieMock = vi.hoisted(() => vi.fn());
vi.mock('./processIdentity.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('./processIdentity.ts')>(), isZombie: isZombieMock }));

const { describeCoordinator, restartCoordinator, spawnCoordinator, stopCoordinator } = await import('./coordinatorProcess.ts');

function childProcess() {
  return Object.assign(new EventEmitter(), { unref: vi.fn(), exitCode: null as number | null, signalCode: null });
}

let stateDir: string | null = null;
afterEach(() => {
  spawnMock.mockReset();
  findLiveCoordinatorMock.mockReset();
  isZombieMock.mockReset();
  vi.restoreAllMocks();
  if (stateDir) cleanupTempStateDir(stateDir);
  stateDir = null;
});

describe('spawnCoordinator', () => {
  it('starts a detached, unref\'d coordinator without the spawning session\'s secrets', async () => {
    stateDir = createTempStateDir('orc-coordinator-process-');
    const unref = vi.fn();
    spawnMock.mockReturnValue(Object.assign(childProcess(), { unref }));
    vi.stubEnv('ORC_MASTER_SECRET', 'master-secret');
    vi.stubEnv('ORC_SESSION_SECRET', 'session-secret');
    try {
      expect(await spawnCoordinator(stateDir, 'p1')).toBeNull(); // the mock never comes up
    } finally {
      vi.unstubAllEnvs();
    }
    const [, , options] = spawnMock.mock.calls[0] as [string, string[], { detached: boolean; stdio: [string, number, number]; env: NodeJS.ProcessEnv }];
    expect(options).toMatchObject({ detached: true, stdio: ['ignore', expect.any(Number), expect.any(Number)] });
    expect(options.stdio[1]).toBe(options.stdio[2]);
    expect(statSync(join(stateDir, 'coordinator.log')).mode & 0o777).toBe(0o600);
    expect(unref).toHaveBeenCalled();
    expect(options.env).toMatchObject({ ORC_PROJECT_ID: 'p1', ORC_STATE_DIR: stateDir });
    expect(options.env.ORC_MASTER_SECRET).toBeUndefined();
    expect(options.env.ORC_SESSION_SECRET).toBeUndefined();
  });

  it('waits for health after the pid lock appears, instead of reporting an unready coordinator', async () => {
    stateDir = createTempStateDir('orc-coordinator-ready-');
    spawnMock.mockReturnValue(childProcess());
    findLiveCoordinatorMock.mockReturnValue({ pid: 424242, source: 'pid_file' });
    const health = vi.spyOn(ControlClient.prototype, 'health')
      .mockRejectedValueOnce(new Error('socket not bound yet'))
      .mockResolvedValue({ version: '1.0.0' } as ControlHealth);
    expect(await spawnCoordinator(stateDir, 'p1')).toBe(424242);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it('does not confirm a coordinator that takes its pid lock and exits before the control API is ready, and keeps its error log', async () => {
    stateDir = createTempStateDir('orc-coordinator-crash-');
    writeFileSync(join(stateDir, 'coordinator.log'), 'Error: an older startup failed\n');
    const child = childProcess();
    spawnMock.mockImplementation((_file, _args, options: { stdio: [string, number, number] }) => {
      writeSync(options.stdio[2], 'control API unavailable: bind ENOTSUP\n');
      return child;
    });
    findLiveCoordinatorMock.mockReturnValue({ pid: 424242, source: 'pid_file' });
    const health = vi.spyOn(ControlClient.prototype, 'health').mockImplementation(() => {
      child.exitCode = 1;
      return Promise.reject(new Error('no endpoint'));
    });
    await expect(spawnCoordinator(stateDir, 'p1')).rejects.toMatchObject({
      code: 'unavailable', message: expect.stringContaining('control API unavailable: bind ENOTSUP'),
    });
    expect(health).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(stateDir, 'coordinator.log'), 'utf8')).toContain('bind ENOTSUP');
  });

  it('reports a spawn error instead of leaving an unhandled child-process error', async () => {
    stateDir = createTempStateDir('orc-coordinator-error-');
    const child = childProcess();
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit('error', new Error('spawn failed')));
      return child;
    });
    await expect(spawnCoordinator(stateDir, 'p1')).rejects.toThrow('spawn failed');
  });

  it('reports the published local socket when the state-dir socket could not be used', async () => {
    stateDir = createTempStateDir('orc-coordinator-socket-');
    findLiveCoordinatorMock.mockReturnValue({ pid: 424242, source: 'pid_file' });
    writeFileSync(join(stateDir, 'control.json'), JSON.stringify({ transport: 'unix', path: '/tmp/vm-local.sock' }));
    vi.spyOn(ControlClient.prototype, 'health').mockRejectedValue(new Error('still starting'));
    expect(await describeCoordinator(stateDir)).toMatchObject({ running: true, socket: '/tmp/vm-local.sock' });
  });
});

describe('restartCoordinator', () => {
  it('with none running starts one and reports a coordinator that never comes up as unavailable', async () => {
    stateDir = createTempStateDir('orc-coordinator-process-');
    spawnMock.mockReturnValue(childProcess());
    await expect(restartCoordinator(stateDir, 'p1')).rejects.toMatchObject({ code: 'unavailable' });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

describe('stopCoordinator', () => {
  const PID = 424242;

  function liveCoordinatorAt(pid: number): void {
    stateDir = createTempStateDir('orc-coordinator-process-');
    writeFileSync(join(stateDir, 'coordinator.pid'), JSON.stringify({ pid, started_at: '2026-11-10T00:00:00.000Z' }));
    findLiveCoordinatorMock.mockReturnValue({ pid, source: 'pid_file' });
  }

  it('treats a zombie coordinator as stopped without signalling or waiting, and removes its pid file', async () => {
    liveCoordinatorAt(PID);
    isZombieMock.mockReturnValue(true);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const started = Date.now();
    expect(await stopCoordinator(stateDir!, PID)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(kill).not.toHaveBeenCalledWith(PID, 'SIGTERM');
    expect(existsSync(join(stateDir!, 'coordinator.pid'))).toBe(false);
  });

  it('treats a coordinator that becomes a zombie after SIGTERM as stopped', async () => {
    liveCoordinatorAt(PID);
    let terminated = false;
    isZombieMock.mockImplementation(() => terminated);
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM') terminated = true;
      return true;
    });
    const started = Date.now();
    expect(await stopCoordinator(stateDir!, PID)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(existsSync(join(stateDir!, 'coordinator.pid'))).toBe(false);
  });

  it('still gives up on a live coordinator that ignores SIGTERM', async () => {
    liveCoordinatorAt(PID);
    isZombieMock.mockReturnValue(false);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(await stopCoordinator(stateDir!, PID)).toBe(false);
    expect(kill).toHaveBeenCalledWith(PID, 'SIGTERM');
    expect(existsSync(join(stateDir!, 'coordinator.pid'))).toBe(true);
  });
});
