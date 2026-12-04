/**
 * Newline-delimited JSON-RPC 2.0 transport over a byte input and a byte output.
 *
 * stdout carries protocol frames only: every log line the bridge writes goes to
 * stderr, so a client can parse each stdout byte. The transport handles inbound
 * requests (the client drives the bridge) and outbound notifications (the bridge
 * streams events); JSON-RPC responses that arrive unsolicited are ignored, and
 * malformed lines are reported through the `log` callback without killing the
 * connection.
 *
 * @module dsh-paseo-bridge/transport
 */

import type { Readable, Writable } from 'node:stream';

/** Inbound request handler; a rejection becomes a JSON-RPC error response. */
export type RequestHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown> | unknown;

/** Transport configuration. */
export interface TransportOptions {
  input: Readable;
  output: Writable;
  /** Diagnostics sink; defaults to a stderr writer. */
  log?: (message: string) => void;
  /** Called once when the input reaches EOF or fails. */
  onEnd?: (error?: Error) => void;
}

/** One parsed outbound frame. */
interface Frame {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Extract the JSON-RPC code carried by a handler failure, if any. */
function codeOf(error: unknown): number {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) return code;
  }
  return -32603;
}

/** Message of a handler failure. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Line-delimited JSON-RPC endpoint owned by one bridge process. */
export class NdjsonTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly log: (message: string) => void;
  private readonly onEnd: ((error?: Error) => void) | undefined;
  private handler: RequestHandler | undefined;
  private buffer = '';
  private started = false;
  private closed = false;
  private ended = false;
  private readonly pendingWrites = new Set<Promise<void>>();

  constructor(options: TransportOptions) {
    this.input = options.input;
    this.output = options.output;
    this.log = options.log ?? ((message) => void process.stderr.write(`${message}\n`));
    this.onEnd = options.onEnd;
  }

  /** Install the inbound request handler. */
  onRequest(handler: RequestHandler): void {
    this.handler = handler;
  }

  /** Attach input listeners. Idempotent. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.input.setEncoding('utf8');
    this.input.on('data', this.onData);
    this.input.on('end', this.onInputEnd);
    this.input.on('error', this.onInputError);
  }

  /** Send one notification frame. */
  notify(method: string, params?: object): void {
    if (this.closed) return;
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  /** Wait for every frame written so far to reach the operating system. */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites]);
    }
  }

  /** Detach listeners and stop accepting frames. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.started) {
      this.input.off('data', this.onData);
      this.input.off('end', this.onInputEnd);
      this.input.off('error', this.onInputError);
    }
  }

  /** Whether the client has closed the input side. */
  get isEnded(): boolean {
    return this.ended;
  }

  private readonly onData = (chunk: string): void => {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  };

  private readonly onInputEnd = (): void => {
    if (this.buffer.trim().length > 0) {
      const line = this.buffer.trim();
      this.buffer = '';
      this.handleLine(line);
    }
    this.markEnded();
  };

  private readonly onInputError = (error: Error): void => {
    this.log(`paseo-bridge: stdin error: ${error.message}`);
    this.markEnded(error);
  };

  private markEnded(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.onEnd?.(error);
  }

  private handleLine(line: string): void {
    let frame: Frame;
    try {
      frame = JSON.parse(line) as Frame;
    } catch {
      this.log('paseo-bridge: ignoring a stdout/stdin line that is not JSON');
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    if (frame.method === undefined) {
      // The bridge never sends requests, so any response frame is unsolicited.
      return;
    }
    if (frame.id === undefined || frame.id === null) {
      this.log(`paseo-bridge: ignoring client notification ${frame.method}`);
      return;
    }
    void this.dispatch(frame.id, frame.method, frame.params);
  }

  private async dispatch(id: string | number, method: string, rawParams: unknown): Promise<void> {
    const params =
      rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};
    if (this.handler === undefined) {
      this.writeError(id, -32603, 'the bridge is not ready');
      return;
    }
    try {
      const result = await this.handler(method, params);
      this.write({ jsonrpc: '2.0', id, result: result ?? {} });
    } catch (error) {
      this.writeError(id, codeOf(error), messageOf(error));
    }
  }

  private writeError(id: string | number, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(frame: Frame): void {
    if (this.closed) return;
    const payload = `${JSON.stringify(frame)}\n`;
    const done = new Promise<void>((resolve) => {
      this.output.write(payload, () => resolve());
    });
    this.pendingWrites.add(done);
    void done.finally(() => this.pendingWrites.delete(done));
  }
}
