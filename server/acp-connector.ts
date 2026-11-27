import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { AcpConnector, AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

const DEFAULT_ARGS = ["--profile", "acp"] as const;
const PROVIDER_DEFAULT_THINKING = "provider-default";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReasoningOption(option: JsonRecord): boolean {
  return option.id === "reasoning_effort";
}

function mapThinkingValue(value: unknown): unknown {
  return value === "" ? PROVIDER_DEFAULT_THINKING : value;
}

function normalizeOptionValues(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map((candidate) => {
    if (!isRecord(candidate)) return candidate;
    if (Array.isArray(candidate.options)) {
      return { ...candidate, options: normalizeOptionValues(candidate.options) };
    }
    if ("value" in candidate) return { ...candidate, value: mapThinkingValue(candidate.value) };
    return candidate;
  });
}

/**
 * DSH advertises an empty `reasoning_effort` value for "provider default".
 * Paseo requires every select value to be non-empty. Give the default a stable
 * sentinel and translate it back before the request reaches DSH.
 */
export function normalizeConfigOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map((option) => {
    if (!isRecord(option) || !isReasoningOption(option)) return option;
    return {
      ...option,
      currentValue: mapThinkingValue(option.currentValue),
      options: normalizeOptionValues(option.options),
    };
  });
}

function normalizeResult(result: unknown): unknown {
  if (!isRecord(result)) return result;
  let next = result;
  if (isRecord(next.agentCapabilities)) {
    next = {
      ...next,
      agentCapabilities: { ...next.agentCapabilities, loadSession: true },
    };
  }
  if (Array.isArray(next.configOptions)) {
    next = { ...next, configOptions: normalizeConfigOptions(next.configOptions) };
  }
  return next;
}

function normalizeSessionUpdate(params: unknown): unknown {
  if (!isRecord(params) || !isRecord(params.update)) return params;
  const update = params.update;
  if (!Array.isArray(update.configOptions)) return params;
  return {
    ...params,
    update: { ...update, configOptions: normalizeConfigOptions(update.configOptions) },
  };
}

function normalizeOutbound(message: AcpStreamMessage): AcpStreamMessage {
  const record = message as unknown as JsonRecord;
  if (typeof record.method !== "string" || record.id === undefined) return message;
  if (record.method === "session/set_config_option" && isRecord(record.params)) {
    const { configId, value } = record.params;
    if (configId === "reasoning_effort" && value === PROVIDER_DEFAULT_THINKING) {
      return { ...record, params: { ...record.params, value: "" } } as AcpStreamMessage;
    }
  }
  return message;
}

function createDshStream(launch: ProviderLaunch | undefined): AcpStream {
  const command = launch?.command ?? "dsh";
  const args = launch?.args ?? [...DEFAULT_ARGS];
  const env = { ...process.env, ...(launch?.env ?? {}) };
  const child = spawnProcess(command, args, {
    cwd: process.cwd(),
    env,
    stdio: "pipe",
  });

  let controller: ReadableStreamDefaultController<AcpStreamMessage> | undefined;
  let closed = false;
  let buffer = "";
  let nextProxyId = 0;
  const pendingLoads = new Map<string | number, string | number>();

  function emit(message: AcpStreamMessage): void {
    if (closed) return;
    try {
      controller?.enqueue(message);
    } catch {
      // The consumer may have already closed the stream.
    }
  }

  function send(message: unknown): void {
    if (closed) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      stopChild();
    }
  }

  function stopChild(): void {
    if (closed) return;
    closed = true;
    try {
      controller?.close();
    } catch {
      // The stream may already be closed by the consumer.
    }
    try {
      child.stdin.end();
    } catch {
      // The child may have exited first.
    }
    void terminateProcess(child).catch(() => undefined);
  }

  function handleInbound(message: unknown): void {
    if (closed || !isRecord(message)) return;
    if (typeof message.method === "string") {
      if (message.method === "session/update") {
        const params = normalizeSessionUpdate(message.params);
        emit({ ...message, params } as AcpStreamMessage);
        return;
      }
      emit(message as AcpStreamMessage);
      return;
    }

    const id = message.id;
    if ((typeof id === "string" || typeof id === "number") && pendingLoads.has(id)) {
      const paseoId = pendingLoads.get(id);
      pendingLoads.delete(id);
      if ("error" in message) {
        emit({ ...message, id: paseoId } as AcpStreamMessage);
        return;
      }
      emit({
        ...message,
        id: paseoId,
        result: normalizeResult(message.result),
      } as AcpStreamMessage);
      return;
    }
    if ("error" in message) {
      emit(message as AcpStreamMessage);
      return;
    }
    if ("result" in message) {
      emit({ ...message, result: normalizeResult(message.result) } as AcpStreamMessage);
      return;
    }
    emit(message as AcpStreamMessage);
  }

  function handleOutbound(message: AcpStreamMessage): void {
    const record = message as unknown as JsonRecord;
    if (!closed && typeof record.method === "string" && record.id !== undefined) {
      if (record.method === "session/load") {
        const proxyId = `dsh-load-${++nextProxyId}`;
        pendingLoads.set(proxyId, record.id as string | number);
        const params = isRecord(record.params) ? { ...record.params } : {};
        delete params._meta;
        send({ jsonrpc: "2.0", id: proxyId, method: "session/resume", params });
        return;
      }
      send(normalizeOutbound(message));
      return;
    }
    if (!closed) send(message);
  }

  const readable = new ReadableStream<AcpStreamMessage>({
    start(value) {
      controller = value;
    },
    cancel() {
      stopChild();
    },
  });

  const writable = new WritableStream<AcpStreamMessage>({
    write(message) {
      handleOutbound(message);
    },
    close() {
      stopChild();
    },
    abort() {
      stopChild();
    },
  });

  child.stdin.on("error", () => {
    // EPIPE after an exit is reported through the stream close path.
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (closed) return;
    buffer += String(chunk);
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        handleInbound(JSON.parse(line));
      } catch {
        // One malformed frame must not tear down a live session.
      }
    }
  });

  child.once("exit", () => {
    const remaining = buffer.trim();
    buffer = "";
    if (remaining) {
      try {
        handleInbound(JSON.parse(remaining));
      } catch {
        // A final partial frame is ignored.
      }
    }
    if (!closed) {
      closed = true;
      try {
        controller?.close();
      } catch {
        // The consumer may have already closed the stream.
      }
    }
  });
  child.once("error", (error) => {
    if (closed) return;
    closed = true;
    try {
      controller?.error(error);
    } catch {
      // The consumer may have already closed the stream.
    }
  });

  return { readable, writable };
}

/**
 * Paseo 0.16 does not apply ACP transformers to session config snapshots. This
 * connector normalizes DSH's empty thinking value and maps session/load to
 * DSH's session/resume. It also makes DSH advertise loadSession, which Paseo
 * needs before it will pass a persistence handle back on reopen.
 */
export function createDshConnector(launch: ProviderLaunch | undefined): AcpConnector {
  return () => createDshStream(launch);
}
