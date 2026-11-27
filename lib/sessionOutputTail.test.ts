import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { createTempStateDir, cleanupTempStateDir, seedState } from '../test-fixtures/stateHelpers.ts';
import { closeAllDatabases, initEventsDb, withEventDbTransaction } from './eventLog.ts';
import { MAX_OUTPUT_TAIL_BYTES, sessionOutputTail } from './sessionOutputTail.ts';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});

let dir: string;
let log: string;
beforeEach(() => {
  dir = createTempStateDir('orc-output-tail-');
  seedState(dir);
  initEventsDb(dir);
  withEventDbTransaction(dir, (db) => db.prepare(`INSERT INTO sessions
    (session_id, agent_id, provider, transport, state, started_at, updated_at)
    VALUES ('session-a', 'worker-a', 'codex', 'app-server', 'running', '2026-01-01', '2026-01-01')`).run());
  mkdirSync(join(dir, 'pty-logs'));
  log = join(dir, 'pty-logs', 'worker-a.log');
});
afterEach(() => {
  vi.restoreAllMocks();
  closeAllDatabases();
  cleanupTempStateDir(dir);
});

describe('sessionOutputTail', () => {
  it('reads a bounded suffix and reports agent scope and source metadata', async () => {
    writeFileSync(log, 'x'.repeat(1024 * 1024) + 'tail');
    const result = await sessionOutputTail(dir, 'session-a');
    expect(result.text).toHaveLength(65536);
    expect(result.text.endsWith('tail')).toBe(true);
    expect(result).toMatchObject({ availability: 'available', source_scope: 'agent', truncated: true,
      source: { size_bytes: 1024 * 1024 + 4, bytes_read: 65536, changed_during_read: false } });
  });
  it('rejects unknown sessions and invalid bounds', async () => {
    await expect(sessionOutputTail(dir, '../secret')).rejects.toMatchObject({ code: 'not_found' });
    for (const bound of [0, -1, 1.5, MAX_OUTPUT_TAIL_BYTES + 1]) {
      await expect(sessionOutputTail(dir, 'session-a', bound)).rejects.toMatchObject({ code: 'bad_request' });
    }
  });
  it('distinguishes a missing source from a missing session and refuses symlink sources', async () => {
    expect(await sessionOutputTail(dir, 'session-a')).toMatchObject({ availability: 'unavailable', source: null });
    writeFileSync(join(dir, 'secret'), 'private');
    symlinkSync(join(dir, 'secret'), log);
    expect(await sessionOutputTail(dir, 'session-a')).toMatchObject({ availability: 'unavailable', text: '' });
  });
  it('drops split UTF-8 at both boundaries and bounds replacement bytes', async () => {
    writeFileSync(log, Buffer.concat([Buffer.from('😀hi'), Buffer.from([0xf0, 0x9f])]));
    expect((await sessionOutputTail(dir, 'session-a', 7)).text).toBe('hi');
    expect(await sessionOutputTail(dir, 'session-a', 100)).toMatchObject({ text: '😀hi', truncated: true });
    writeFileSync(log, Buffer.from([255, 255, 255, 255]));
    const result = await sessionOutputTail(dir, 'session-a', 4);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(4);
    expect(result.text).toBe('�');
  });
  it.each(['append', 'truncate', 'rotate'] as const)('bounds the open-file read during %s', async (change) => {
    writeFileSync(log, 'a'.repeat(100));
    const { open } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.mocked(fs.open).mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const file = await open(...args);
      const read = file.read.bind(file);
      let changed = false;
      vi.spyOn(file, 'read').mockImplementation((...readArgs: Parameters<typeof file.read>) => {
        if (!changed) {
          changed = true;
          if (change === 'append') appendFileSync(log, 'new data');
          if (change === 'truncate') truncateSync(log, 0);
          if (change === 'rotate') { renameSync(log, log + '.old'); writeFileSync(log, 'replacement'); }
        }
        return read(...readArgs);
      });
      return file;
    });
    const result = await sessionOutputTail(dir, 'session-a', 16);
    expect(result.source?.bytes_read).toBeLessThanOrEqual(16);
    expect(result.source?.changed_during_read).toBe(true);
    expect(result.text).toBe(change === 'truncate' ? '' : 'a'.repeat(16));
  });
});
