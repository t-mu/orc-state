import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_ID_RE } from './constants.ts';
import { ControlError, type SessionOutputTail } from './controlProtocol.ts';
import { withEventDb } from './eventLog.ts';

export const DEFAULT_OUTPUT_TAIL_BYTES = 64 * 1024;
export const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;

/** Read only the approved agent log. The log can include more than one session. */
export async function sessionOutputTail(stateDir: string, sessionId: string, maxBytes = DEFAULT_OUTPUT_TAIL_BYTES): Promise<SessionOutputTail> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OUTPUT_TAIL_BYTES) {
    throw new ControlError('bad_request', `max_bytes must be between 1 and ${MAX_OUTPUT_TAIL_BYTES}`, 400);
  }
  const session = withEventDb(stateDir, (db) => db.prepare('SELECT agent_id, transport FROM sessions WHERE session_id = ?')
    .get(sessionId) as { agent_id: string; transport: string | null } | undefined);
  if (!session) throw new ControlError('not_found', 'Session not found', 404);
  const unavailable = (): SessionOutputTail => ({
    session_id: sessionId, availability: 'unavailable', source_scope: null, text: '', truncated: false,
    observed_at: new Date().toISOString(), source: null,
  });
  if (!AGENT_ID_RE.test(session.agent_id) || !['tmux', 'app-server'].includes(session.transport ?? '')) return unavailable();
  const directory = join(stateDir, 'pty-logs');
  const path = join(directory, `${session.agent_id}.log`);
  try {
    // Reject directory and file symlinks rather than following an unapproved source.
    if (await realpath(directory) !== join(await realpath(stateDir), 'pty-logs')) return unavailable();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile()) return unavailable();
      const start = Math.max(0, before.size - maxBytes);
      const buffer = Buffer.alloc(Math.min(before.size, maxBytes));
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, start + bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      let first = 0;
      if (start > 0) while (first < Math.min(3, bytesRead) && (buffer[first] & 0xc0) === 0x80) first += 1;
      // Streaming decode omits an incomplete final character during an append/truncate.
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
      const text = decoder.decode(buffer.subarray(first, bytesRead), { stream: true });
      const incompleteSuffix = decoder.decode().length > 0;
      // Invalid source bytes can expand to replacement characters. Bound the returned UTF-8 too.
      const bounded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, maxBytes), { stream: true });
      const after = await file.stat();
      const current = await stat(path).catch(() => null);
      return {
        session_id: sessionId, availability: 'available', source_scope: 'agent', text: bounded,
        truncated: start > 0 || bytesRead < buffer.length || bounded !== text || incompleteSuffix,
        observed_at: new Date().toISOString(),
        source: {
          size_bytes: before.size, modified_at: before.mtime.toISOString(), bytes_read: bytesRead,
          changed_during_read: after.size !== before.size || after.mtimeMs !== before.mtimeMs
            || !current || current.ino !== before.ino || current.dev !== before.dev,
        },
      };
    } finally { await file.close(); }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return unavailable();
    throw error;
  }
}
