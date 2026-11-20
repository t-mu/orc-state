import { describe, expect, it, vi } from 'vitest';
import { MASTER_INPUT_REMINDER_MS, MasterInputNotifier } from './masterInputNotifier.ts';
import type { WaitingInputRow } from './waitingInput.ts';

const master = { agent_id: 'master', session_handle: 'tmux:master', session_token: 'session-1' };
const waiting = (request_id = 'q1'): WaitingInputRow => ({
  run_id: 'run-1', agent_id: 'worker-1', task_ref: 'feature/task', request_id,
  question: 'Untrusted worker text', waiting_seconds: 1, input_requested_at: '2026-11-20T00:00:00Z',
});

describe('MasterInputNotifier', () => {
  it('pushes pending request identifiers once, then repeats at five-minute intervals', async () => {
    const notifier = new MasterInputNotifier();
    const send = vi.fn().mockResolvedValue('');
    await notifier.notify(master, [waiting()], send, 0);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toContain('MASTER_INPUT_REQUESTS');
    expect(send.mock.calls[0][0]).toContain('"request_id":"q1"');
    expect(send.mock.calls[0][0]).not.toContain('Untrusted worker text');
    await notifier.notify(master, [waiting()], send, MASTER_INPUT_REMINDER_MS - 1);
    expect(send).toHaveBeenCalledOnce();
    await notifier.notify(master, [waiting()], send, MASTER_INPUT_REMINDER_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops answered reminders and immediately notifies new requests or a restarted master', async () => {
    const notifier = new MasterInputNotifier();
    const send = vi.fn().mockResolvedValue('');
    await notifier.notify(master, [waiting()], send, 0);
    await notifier.notify(master, [], send, 1);
    expect(send).toHaveBeenCalledOnce();
    await notifier.notify(master, [waiting('q2')], send, 2);
    expect(send).toHaveBeenCalledTimes(2);
    await notifier.notify({ ...master, session_token: 'session-2' }, [waiting('q2')], send, 3);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('retries failed delivery and preserves pending requests while no master is available', async () => {
    const notifier = new MasterInputNotifier();
    const send = vi.fn().mockRejectedValueOnce(new Error('session unavailable')).mockResolvedValue('');
    await notifier.notify(undefined, [waiting()], send, 0);
    expect(send).not.toHaveBeenCalled();
    await expect(notifier.notify(master, [waiting()], send, 1)).rejects.toThrow('session unavailable');
    await notifier.notify(master, [waiting()], send, 2);
    expect(send).toHaveBeenCalledTimes(2);
    await notifier.notify(master, [waiting()], send, 3);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
