import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  BRIDGE_PROTOCOL_VERSION,
  isRecord,
  type BridgeEventEnvelope,
  type BridgeInitializeResult,
} from "./protocol.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500;
const STDERR_RING_SIZE = 40;
const STDOUT_BUFFER_LIMIT = 8 * 1024 * 1024;

export class BridgeRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(method: string, error: { code?: unknown; message?: unknown; data?: unknown }) {
    const code = typeof error.code === "number" ? error.code : -32603;
    const message = typeof error.message === "string" ? error.message : "unknown bridge error";
    super(`Bridge ${method} failed (${code}): ${message}`);
    this.name = "BridgeRpcError";
    this.code = code;
    this.data = error.data;
  }
}

export interface BridgeExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  diagnostics: string;
}

export interface BridgeClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** Receives stderr lines and provider-side diagnostics. Never written to stdout. */
  onDiagnostic?: (line: string) => void;
  onEvent?: (envelope: BridgeEventEnvelope) => void;
  /** Called once when the child exits without the client being closed first. */
  onExit?: (info: BridgeExitInfo) => void;
  /** Overrides the wire `initialize` payload; tests and future protocol versions only. */
  initializeParams?: Record<string, unknown>;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class BridgeClient {
  private readonly options: BridgeClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnostics: string[] = [];
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 0;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closing = false;
  private exited = false;
  private spawnError: Error | undefined;
  private initialized = false;
  private initializeResult: BridgeInitializeResult | undefined;

  private constructor(options: BridgeClientOptions) {
    this.options = options;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  static async start(options: BridgeClientOptions): Promise<BridgeClient> {
    const client = new BridgeClient(options);
    try {
      await client.spawn();
      client.initializeResult = await client.request<BridgeInitializeResult>(
        "initialize",
        {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          ...(options.initializeParams ?? {}),
        },
        client.startupTimeoutMs,
      );
      client.initialized = true;
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  get initialize(): BridgeInitializeResult {
    if (!this.initialized || !this.initializeResult) {
      throw new Error("Bridge client is not initialized");
    }
    return this.initializeResult;
  }

  get alive(): boolean {
    return !this.closing && !this.exited && this.child !== undefined;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Last stderr and framing diagnostics, oldest first. */
  get stderrTail(): string {
    return this.diagnostics.slice(-STDERR_RING_SIZE).join("\n");
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.closing) throw new Error("Bridge client is closed");
    return this.sendRequest<T>(method, params, timeoutMs);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const child = this.child;
    this.rejectPending(new Error("Bridge client closed"));
    if (!child || this.exited) {
      this.child = undefined;
      return;
    }
    if (this.initialized && child.stdin.writable) {
      // Best effort: let the bridge flush and exit on its own before it is killed.
      try {
        await this.sendRequest("shutdown", {}, this.shutdownTimeoutMs);
      } catch {
        // A bridge that does not answer shutdown is terminated below.
      }
    }
    try {
      child.stdin.end();
    } catch {
      // The child may have exited first.
    }
    try {
      await terminateProcess(child);
    } catch {
      // Already gone.
    }
    this.child = undefined;
  }

  private sendRequest<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.exited) {
      return Promise.reject(new Error(`Bridge process is not running${this.exitSuffix()}`));
    }
    const id = ++this.nextId;
    const response = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bridge ${method} timed out after ${timeoutMs}ms${this.exitSuffix()}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => resolve(value as T),
        reject,
      });
    });
    try {
      this.write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      return Promise.reject(error);
    }
    return response;
  }

  private async spawn(): Promise<void> {
    const child = spawnProcess(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: "pipe",
    });
    this.child = child;

    child.stdin.on("error", (error) => {
      this.noteDiagnostic(`stdin: ${describeError(error)}`);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consumeStdout(String(chunk)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.consumeStderr(String(chunk)));

    child.once("error", (error) => {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      this.noteDiagnostic(`spawn: ${this.spawnError.message}`);
      this.rejectPending(this.spawnError);
      this.exited = true;
      child.stdin.destroy();
    });
    child.once("exit", (_code, _signal) => {
      this.exited = true;
    });
    child.once("close", (code, signal) => {
      this.handleClose(code, signal);
    });
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > STDOUT_BUFFER_LIMIT) {
      this.noteDiagnostic("stdout: frame buffer exceeded limit and was reset");
      this.stdoutBuffer = "";
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      this.handleLine(line);
    }
  }

  private consumeStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    for (;;) {
      const newline = this.stderrBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stderrBuffer.slice(0, newline).trimEnd();
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      if (line) this.noteDiagnostic(line);
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.noteDiagnostic(`stdout: non-JSON line: ${truncate(line)}`);
      return;
    }
    if (!isRecord(message)) {
      this.noteDiagnostic(`stdout: non-object frame: ${truncate(line)}`);
      return;
    }
    if (typeof message.method === "string") {
      this.handleServerMessage(message);
      return;
    }
    const id = message.id;
    if (typeof id !== "number") {
      this.noteDiagnostic(`stdout: response without numeric id: ${truncate(line)}`);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      this.noteDiagnostic(`stdout: response for unknown request ${id}`);
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      pending.reject(new BridgeRpcError(pending.method, message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private handleServerMessage(message: Record<string, unknown>): void {
    const method = message.method as string;
    if (method === "event") {
      const params = message.params;
      if (!isRecord(params) || typeof params.sessionId !== "string" || !isRecord(params.event)) {
        this.noteDiagnostic("stdout: malformed event notification");
        return;
      }
      if (typeof params.event.type !== "string") {
        this.noteDiagnostic("stdout: event without a type");
        return;
      }
      try {
        this.options.onEvent?.(params as unknown as BridgeEventEnvelope);
      } catch (error) {
        this.noteDiagnostic(`event handler: ${describeError(error)}`);
      }
      return;
    }
    // Protocol v1 has no server-initiated requests. Answer instead of hanging the bridge.
    if (typeof message.id === "number") {
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Unknown bridge method: ${method}` },
      });
      return;
    }
    this.noteDiagnostic(`stdout: unknown notification: ${method}`);
  }

  private write(message: unknown): void {
    const child = this.child;
    if (!child || this.exited) {
      throw new Error(`Bridge process is not running${this.exitSuffix()}`);
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      throw new Error(`Could not write to the bridge process: ${describeError(error)}`);
    }
  }

  private handleClose(code: number | null, signal: NodeJS.Signals | null): void {
    const remaining = this.stdoutBuffer.trim();
    this.stdoutBuffer = "";
    if (remaining) {
      try {
        this.handleLine(remaining);
      } catch {
        // A final partial frame is not actionable.
      }
    }
    const stderrRemaining = this.stderrBuffer.trim();
    this.stderrBuffer = "";
    if (stderrRemaining) this.noteDiagnostic(stderrRemaining);

    this.exited = true;
    const error = this.spawnError ?? new Error(`Bridge process exited (${signal ?? code ?? "unknown"})`);
    this.rejectPending(error);
    if (this.closing) return;
    try {
      this.options.onExit?.({
        code,
        signal,
        diagnostics: this.stderrTail,
      });
    } catch (error) {
      this.noteDiagnostic(`exit handler: ${describeError(error)}`);
    }
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private noteDiagnostic(line: string): void {
    this.diagnostics.push(line);
    if (this.diagnostics.length > STDERR_RING_SIZE * 2) {
      this.diagnostics.splice(0, this.diagnostics.length - STDERR_RING_SIZE);
    }
    try {
      this.options.onDiagnostic?.(line);
    } catch {
      // Diagnostics must never break protocol handling.
    }
  }

  private exitSuffix(): string {
    const tail = this.stderrTail;
    return tail ? `\n${tail}` : "";
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, limit = 500): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}
