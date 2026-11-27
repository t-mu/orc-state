/**
 * Live terminal streams (docs/terminal-streaming.md). One control connection
 * per viewed terminal, shared by all its viewers: started by the first viewer,
 * stopped when the last one leaves. There is no reconnect: when the connection
 * or the terminal ends, every viewer gets an `exit` frame and reopens.
 * tmux control mode (`tmux -C`) is the only backend.
 */
import type { TerminalFrame, TerminalModes } from './controlProtocol.ts';

export interface TerminalSnapshot { screen: string; cursor_x: number; cursor_y: number; columns: number; rows: number; modes?: TerminalModes; normal_screen?: string }

/** A live connection to one terminal's output. Callbacks never fire after `stop()`. */
export interface TerminalConnection {
  /** Snapshot ordered on this output connection. Resolves before post-capture output callbacks. */
  snapshot?(): Promise<TerminalSnapshot>;
  onOutput(listener: (data: Buffer) => void): void;
  /** The window's size changed (tmux `%layout-change`). */
  onResize(listener: (columns: number, rows: number) => void): void;
  /** Fires at most once: the terminal ended or the connection was lost. */
  onExit(listener: (reason: string) => void): void;
  stop(): void;
}

/** What the host needs from a backend; `TmuxTerminalDriver` in `terminalBroker.ts` is the tmux one. */
export interface TerminalSource {
  alive(handle: string): boolean;
  snapshot(handle: string): TerminalSnapshot;
  connect(handle: string): TerminalConnection;
}

export interface TerminalViewer {
  send(frame: TerminalFrame): void;
  /** The stream is over; the viewer closes its side. */
  end(): void;
}

/**
 * Decodes one `%output` payload: tmux writes bytes below 0x20 and `\` as
 * `\ooo` octal and every other byte raw, UTF-8 included.
 */
export function decodeTmuxOutput(payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length);
  let length = 0;
  for (let i = 0; i < payload.length; i++) {
    const byte = payload[i];
    if (byte === 0x5c && isOctal(payload[i + 1]) && isOctal(payload[i + 2]) && isOctal(payload[i + 3])) {
      out[length++] = ((payload[i + 1] - 0x30) << 6) | ((payload[i + 2] - 0x30) << 3) | (payload[i + 3] - 0x30);
      i += 3;
    } else {
      out[length++] = byte;
    }
  }
  return out.subarray(0, length);
}

function isOctal(byte: number | undefined): boolean { return byte !== undefined && byte >= 0x30 && byte <= 0x37; }

export type TmuxControlEvent =
  | { type: 'output'; pane: string; data: Buffer }
  | { type: 'resize'; columns: number; rows: number }
  | { type: 'exit'; reason: string };

/** Events only a parser built with `{ replies: true }` returns. */
export type TmuxControlReplyEvent =
  /**
   * One `%begin` … `%end` (error false) or `%error` (error true) block; lines are UTF-8. `flags` is the
   * guard's last field: 1 for a command the control client wrote to its stdin, 0 for any other command
   * run for this client (the attach-session on its command line).
   */
  | { type: 'reply'; lines: string[]; error: boolean; flags: number }
  | { type: 'sessions-changed' }
  /** Any other `%` notification line, `%layout-change` included (it also yields `resize`). */
  | { type: 'notification'; line: string };

const OUTPUT_PREFIX = /^%output (%\d+) /;
/** `%layout-change @win layout visible-layout flags`: the layout is `checksum,WxH,x,y…`. */
const LAYOUT_CHANGE = /^%layout-change @\d+ \S+ [0-9a-f]+,(\d+)x(\d+)[,\s{[]/;
const EXTENDED_OUTPUT_PREFIX = /^%extended-output (%\d+) \d+[^:]*: /;

/**
 * Splits a control client's stdout into lines (as bytes: a UTF-8 character
 * may straddle two chunks) and returns its output and exit notifications.
 * By default command replies (`%begin` … `%end`|`%error`) and other
 * notifications are skipped; `{ replies: true }` also returns them as
 * `reply`, `sessions-changed` and `notification` events.
 */
export class TmuxControlParser<E extends TmuxControlEvent | TmuxControlReplyEvent = TmuxControlEvent> {
  private pending: Buffer = Buffer.alloc(0);
  /** The `<time> <number> <flags>` of the open reply block's `%begin`; null outside a block. */
  private replyId: string | null = null;
  /** Body lines of the reply block being read; kept only with `replies`. */
  private body: Buffer[] = [];
  private readonly replies: boolean;

  /** With `replies`, pass `TmuxControlEvent | TmuxControlReplyEvent` as `E`. */
  constructor(options: { replies?: boolean } = {}) {
    this.replies = options.replies === true;
  }

  push(chunk: Buffer): E[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const events: E[] = [];
    let start = 0;
    for (let newline = this.pending.indexOf(0x0a, start); newline >= 0; newline = this.pending.indexOf(0x0a, start)) {
      events.push(...(this.line(this.pending.subarray(start, newline)) as E[]));
      start = newline + 1;
    }
    this.pending = this.pending.subarray(start);
    return events;
  }

  private line(line: Buffer): Array<TmuxControlEvent | TmuxControlReplyEvent> {
    const text = line.toString('latin1');
    if (this.replyId !== null) {
      // tmux does not escape reply bodies: only the %end/%error matching the %begin closes the block.
      const error = text === `%error ${this.replyId}`;
      if (!error && text !== `%end ${this.replyId}`) {
        if (this.replies) this.body.push(Buffer.from(line));
        return [];
      }
      const flags = Number(this.replyId.split(' ')[2]);
      this.replyId = null;
      if (!this.replies) return [];
      const lines = this.body.map((part) => part.toString('utf8'));
      this.body = [];
      return [{ type: 'reply', lines, error, flags }];
    }
    if (text.startsWith('%begin ')) { this.replyId = text.slice(7); return []; }
    const match = OUTPUT_PREFIX.exec(text) ?? EXTENDED_OUTPUT_PREFIX.exec(text);
    if (match) return [{ type: 'output', pane: match[1], data: decodeTmuxOutput(line.subarray(match[0].length)) }];
    if (text === '%exit' || text.startsWith('%exit ')) return [{ type: 'exit', reason: text.slice(6) || 'terminal exited' }];
    const events: Array<TmuxControlEvent | TmuxControlReplyEvent> = [];
    const layout = LAYOUT_CHANGE.exec(text);
    if (layout) events.push({ type: 'resize', columns: Number(layout[1]), rows: Number(layout[2]) });
    if (this.replies) {
      if (text === '%sessions-changed') events.push({ type: 'sessions-changed' });
      else if (text.startsWith('%')) events.push({ type: 'notification', line: line.toString('utf8') });
    }
    return events;
  }
}

interface Entry { connection: TerminalConnection; viewers: Set<TerminalViewer>; timer: NodeJS.Timeout; sequence: number }

/** How often a viewed terminal is checked: a provider pane kept by `remain-on-exit` dies without `%exit`. */
const DEFAULT_LIVENESS_MS = 1_000;

export class TerminalStreams {
  private readonly source: TerminalSource;
  private readonly livenessMs: number;
  private readonly entries = new Map<string, Entry>();

  constructor(source: TerminalSource, options: { livenessMs?: number } = {}) {
    this.source = source;
    this.livenessMs = options.livenessMs ?? DEFAULT_LIVENESS_MS;
  }

  viewers(handle: string): number { return this.entries.get(handle)?.viewers.size ?? 0; }

  /** Adds a viewer at a capture barrier on the same ordered control connection. */
  open(handle: string, viewer: TerminalViewer): () => void {
    const entry = this.entries.get(handle) ?? this.start(handle);
    let ready = false;
    let closed = false;
    const gated: TerminalViewer = {
      send: (frame) => { if (ready || frame.type === 'exit') viewer.send(frame); },
      end: () => { closed = true; viewer.end(); },
    };
    const deliver = (snapshot: TerminalSnapshot): void => {
      if (closed) return;
      viewer.send({ type: 'snapshot', ...snapshot, sequence: entry.sequence });
      ready = true;
    };
    entry.viewers.add(gated);
    if (entry.connection.snapshot) {
      void entry.connection.snapshot().then(deliver, () => {
        if (closed) return;
        viewer.send({ type: 'exit', reason: 'snapshot unavailable' });
        gated.end();
        this.leave(handle, gated);
      });
    } else {
      try { deliver(this.source.snapshot(handle)); }
      catch (error) { this.leave(handle, gated); throw error; }
    }
    return () => { closed = true; this.leave(handle, gated); };
  }

  private start(handle: string): Entry {
    const connection = this.source.connect(handle);
    const viewers = new Set<TerminalViewer>();
    const timer = setInterval(() => {
      if (!this.source.alive(handle)) this.end(handle, 'terminal exited');
    }, this.livenessMs);
    timer.unref();
    const entry: Entry = { connection, viewers, timer, sequence: 0 };
    this.entries.set(handle, entry);
    connection.onOutput((data) => {
      const frame: TerminalFrame = { type: 'output', data: data.toString('base64'), sequence: ++entry.sequence };
      for (const viewer of viewers) viewer.send(frame);
    });
    let size = '';
    connection.onResize((columns, rows) => {
      // A layout change that keeps the size is not a resize.
      if (size === `${columns}x${rows}`) return;
      size = `${columns}x${rows}`;
      const frame: TerminalFrame = { type: 'resize', columns, rows };
      for (const viewer of viewers) viewer.send(frame);
    });
    connection.onExit((reason) => this.end(handle, reason));
    return entry;
  }

  private leave(handle: string, viewer: TerminalViewer): void {
    const entry = this.entries.get(handle);
    if (!entry || !entry.viewers.delete(viewer)) return;
    if (entry.viewers.size === 0) this.stop(handle);
  }

  private end(handle: string, reason: string): void {
    const entry = this.entries.get(handle);
    if (!entry) return;
    this.stop(handle);
    for (const viewer of entry.viewers) {
      viewer.send({ type: 'exit', reason });
      viewer.end();
    }
  }

  private stop(handle: string): void {
    const entry = this.entries.get(handle);
    if (!entry) return;
    this.entries.delete(handle);
    clearInterval(entry.timer);
    entry.connection.stop();
  }

  /** Ends every stream; the server calls this on shutdown. */
  close(): void {
    for (const handle of [...this.entries.keys()]) this.end(handle, 'control daemon is shutting down');
  }
}
