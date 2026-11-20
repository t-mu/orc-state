import type { Agent } from '../types/agents.ts';
import type { WaitingInputRow } from './waitingInput.ts';

export const MASTER_INPUT_REMINDER_MS = 5 * 60_000;
type MasterSession = Pick<Agent, 'agent_id' | 'session_handle' | 'session_token'>;

/** Wake the master on the next tick, then remind it periodically until questions are answered. */
export class MasterInputNotifier {
  private readonly sentAt = new Map<string, number>();

  async notify(master: MasterSession | undefined, waiting: WaitingInputRow[], send: (text: string) => Promise<unknown>, now = Date.now()): Promise<void> {
    if (!master?.session_handle) { this.sentAt.clear(); return; }
    const session = master.session_token ?? master.session_handle;
    const key = (request: WaitingInputRow) => `${session}:${request.run_id}:${request.request_id ?? request.input_requested_at ?? ''}`;
    const pending = new Set(waiting.map(key));
    for (const previous of this.sentAt.keys()) if (!pending.has(previous)) this.sentAt.delete(previous);
    const due = waiting.filter((request) => {
      const last = this.sentAt.get(key(request));
      return last === undefined || now - last >= MASTER_INPUT_REMINDER_MS;
    });
    if (due.length === 0) return;
    // Send identifiers, not arbitrary worker prose, as instructions to the master.
    const requests = due.map(({ run_id, agent_id, task_ref, request_id }) => ({ run_id, agent_id, task_ref, request_id }));
    await send([
      'MASTER_INPUT_REQUESTS',
      'Workers are waiting for input. Check list_runs(state="waiting_input") now and handle the current pending requests.',
      JSON.stringify(requests),
      'Read the question before answering with respond_input. Provider permission prompts require terminal inspection and operator input instead.',
      'This reminder may have queued while you were busy; verify each request is still pending.',
      'MASTER_INPUT_REQUESTS_END',
    ].join('\n'));
    for (const request of due) this.sentAt.set(key(request), now);
  }
}
