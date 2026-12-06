import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PROVIDER_CAPABILITIES } from "@getpaseo/plugin/server/provider";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderLaunch,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createBridgeDshProvider, type BridgeProviderOptions } from "./provider.js";

const MOCK_BRIDGE = fileURLToPath(new URL("../../test/mock-bridge.mjs", import.meta.url));
const RUN_ID = `${process.pid}-${Date.now()}`;
const STATE_FILE = path.join(os.tmpdir(), "paseo-dsh-bridge-mock-state.json");

type EventOf<T extends ProviderEvent["type"]> = Extract<ProviderEvent, { type: T }>;
type TimelineEvent = EventOf<"timeline.item">;

function environment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.MOCK_BRIDGE_STATE = STATE_FILE;
  return env;
}

function mockLaunch(): ProviderLaunch {
  return { command: process.execPath, args: [MOCK_BRIDGE], env: environment() };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Recorder {
  readonly events: ProviderEvent[] = [];
  private readonly listeners: Array<{
    check: (event: ProviderEvent) => boolean;
    resolve: (event: ProviderEvent) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(connection: ProviderConnection) {
    connection.onEvent((event) => {
      this.events.push(event);
      for (const listener of [...this.listeners]) {
        if (!listener.check(event)) continue;
        clearTimeout(listener.timer);
        this.listeners.splice(this.listeners.indexOf(listener), 1);
        listener.resolve(event);
      }
    });
  }

  clear(): void {
    this.events.length = 0;
  }

  waitFor<T extends ProviderEvent["type"]>(
    type: T,
    predicate: (event: EventOf<T>) => boolean = () => true,
    timeoutMs = 10_000,
  ): Promise<EventOf<T>> {
    const matches = (event: ProviderEvent): event is EventOf<T> =>
      event.type === type && predicate(event as EventOf<T>);
    const existing = this.events.find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.splice(
          this.listeners.findIndex((listener) => listener.timer === timer),
          1,
        );
        reject(
          new Error(
            `Timed out waiting for ${type}. Events: ${this.events.map((event) => event.type).join(", ")}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.listeners.push({
        check: matches,
        resolve: (event) => resolve(event as EventOf<T>),
        timer,
      });
    });
  }

  timeline(): ProviderTimelineItem[] {
    return this.events
      .filter((event): event is TimelineEvent => event.type === "timeline.item")
      .map((event) => event.item);
  }
}

const connections: ProviderConnection[] = [];

async function connect(options: BridgeProviderOptions = {}): Promise<{
  connection: ProviderConnection;
  recorder: Recorder;
}> {
  const provider = createBridgeDshProvider({
    checkRuntime: false,
    requestTimeoutMs: 2_000,
    openTimeoutMs: 10_000,
    catalogTimeoutMs: 10_000,
    closeTimeoutMs: 2_000,
    ...options,
  });
  const connection = await provider.connect({
    launch: mockLaunch(),
    versions: [1],
    capabilities: [...PROVIDER_CAPABILITIES],
  });
  connections.push(connection);
  return { connection, recorder: new Recorder(connection) };
}

let sessionCounter = 0;
function nextSessionId(): string {
  sessionCounter += 1;
  return `session-${RUN_ID}-${sessionCounter}`;
}

async function openSession(
  connection: ProviderConnection,
  recorder: Recorder,
  sessionId: string,
  options: { persist?: boolean; persistenceSessionId?: string } = {},
): Promise<EventOf<"session.opened">> {
  recorder.clear();
  await connection.send({
    type: "session.open",
    requestId: `open-${sessionId}`,
    sessionId,
    ...(options.persistenceSessionId
      ? { persistence: { version: 1, data: { sessionId: options.persistenceSessionId } } }
      : {}),
    config: {
      cwd: process.cwd(),
      env: {},
      systemPrompt: "mock system prompt",
      mcpServers: {
        mock: { type: "stdio", command: "mock-mcp", args: ["--serve"], env: { TOKEN: "1" } },
        remote: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { "X-Test": "1" } },
      },
      toolPolicy: { preapproved: [{ kind: "mcp", server: "mock", tool: "ping" }] },
      settings: {},
      model: "mock-fast",
      mode: "default",
      thinkingOption: "low",
      providerOptions: { fromPaseo: true },
      ...(options.persist === false ? { persist: false } : { persist: true }),
      title: "Mock DSH session",
    },
    history: "skip",
  });
  const opened = await recorder.waitFor("session.opened");
  await recorder.waitFor("session.ready");
  return opened;
}

async function prompt(
  connection: ProviderConnection,
  sessionId: string,
  clientMessageId: string,
  text: string,
): Promise<void> {
  await connection.send({
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close().catch(() => undefined)));
});

describe("DSH bridge provider", () => {
  it("reports the bridge catalog", async () => {
    const { connection, recorder } = await connect();
    await connection.send({ type: "catalog", requestId: "catalog-1", cwd: process.cwd() });
    const event = await recorder.waitFor("catalog");
    expect(event.catalog.models.map((model) => model.id)).toEqual(["mock-fast", "mock-think"]);
    expect(event.catalog.modes.map((mode) => mode.id)).toEqual(["default", "plan"]);
    expect(event.catalog.defaultModel).toBe("mock-fast");
    expect(event.catalog.defaultThinkingOption).toBe("low");
    expect(connection.capabilities).toContain("prompt.message");
    expect(connection.capabilities).toContain("session.persistence");
    expect(connection.capabilities).not.toContain("session.archive");
  }, 20_000);

  it("retries an empty catalog while a fresh profile settles", async () => {
    const provider = createBridgeDshProvider({
      checkRuntime: false,
      requestTimeoutMs: 2_000,
      openTimeoutMs: 10_000,
      catalogTimeoutMs: 10_000,
      catalogRetryMs: 3_000,
      catalogRetryIntervalMs: 100,
      closeTimeoutMs: 2_000,
    });
    const connection = await provider.connect({
      launch: {
        ...mockLaunch(),
        env: { ...environment(), MOCK_BRIDGE_EMPTY_CATALOG_ONCE: "1" },
      },
      versions: [1],
      capabilities: [...PROVIDER_CAPABILITIES],
    });
    connections.push(connection);
    const recorder = new Recorder(connection);
    await connection.send({ type: "catalog", requestId: "catalog-retry", cwd: process.cwd() });
    const event = await recorder.waitFor("catalog");
    expect(event.catalog.models.map((model) => model.id)).toEqual(["mock-fast", "mock-think"]);
  }, 20_000);

  it("opens a session, streams text and tool cards, and closes", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    const opened = await openSession(connection, recorder, sessionId);

    expect(opened.sessionId).toBe(sessionId);
    expect(opened.restoration).toBe("core");
    expect(opened.capabilities).toEqual(
      expect.arrayContaining([
        "prompt.message",
        "prompt.image",
        "prompt.command",
        "prompt.steer",
        "session.configure",
        "session.persistence",
        "session.metrics",
        "permission",
        "timeline.plugin",
      ]),
    );
    // Steer/image/commands aliases are mapped; output schemas stay unadvertised.
    expect(opened.capabilities).toContain("prompt.steer");
    expect(opened.capabilities).not.toContain("prompt.output_schema");
    expect(opened.persistence).toEqual({ version: 1, data: { sessionId } });
    expect(opened.cwd).toBe(process.cwd());
    const initialConfig = recorder.events.find(
      (event): event is EventOf<"session.config"> => event.type === "session.config",
    );
    const commands = recorder.events.find(
      (event): event is EventOf<"session.commands"> => event.type === "session.commands",
    );
    expect(commands?.commands).toEqual([
      { name: "compact", description: "Compact older conversation history" },
    ]);
    expect(initialConfig?.config.providerOptions).toMatchObject({
      mcpServers: ["mock", "remote"],
      systemPrompt: true,
      toolPolicy: { preapproved: [{ kind: "mcp", server: "mock", tool: "ping" }] },
      model: "mock-fast",
      mode: "default",
      thinkingOption: "low",
      title: "Mock DSH session",
      providerOptions: { fromPaseo: true },
    });

    await connection.send({
      type: "session.can_stop_runtime",
      requestId: "can-stop-1",
      sessionId,
    });
    expect((await recorder.waitFor("session.can_stop_runtime")).canStop).toBe(true);

    recorder.clear();
    await prompt(connection, sessionId, "message-1", "hello bridge");
    const completed = await recorder.waitFor(
      "session.turn",
      (event) => event.state === "completed",
    );

    const promptResults = recorder.events.filter((event) => event.type === "session.prompt_result");
    expect(promptResults).toHaveLength(1);
    expect(promptResults[0]).toMatchObject({
      clientMessageId: "message-1",
      result: { type: "turn", turnId: completed.turnId },
    });
    expect(completed.metrics?.map((metric) => metric.label)).toEqual([
      "input tokens",
      "output tokens",
    ]);
    expect(completed.metrics?.map((metric) => metric.value)).toEqual(["21", "21"]);
    expect(completed.metrics?.map((metric) => metric.tone)).toEqual([undefined, "ok"]);
    const metricsEvent = await recorder.waitFor("session.metrics");
    expect(metricsEvent.metrics.map((metric) => metric.label)).toEqual([
      "input tokens",
      "output tokens",
    ]);

    const items = recorder.timeline();
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "user_message",
          text: "hello bridge",
          clientMessageId: "message-1",
        }),
        expect.objectContaining({
          type: "assistant_message",
          id: `${completed.turnId}:assistant`,
          text: "Hello from the mock bridge.",
        }),
        expect.objectContaining({
          type: "tool_call",
          callId: "call-1",
          name: "bash",
          status: "completed",
          detail: expect.objectContaining({
            type: "shell",
            command: "echo mock",
            cwd: "/mock",
            output: "mock\n",
          }),
        }),
        expect.objectContaining({
          type: "todo",
          items: expect.arrayContaining([
            expect.objectContaining({ text: "Run tests", status: "in_progress" }),
          ]),
        }),
      ]),
    );
    const started = recorder.events.find(
      (event) => event.type === "session.turn" && event.state === "started",
    );
    expect(started).toBeDefined();

    recorder.clear();
    await connection.send({ type: "session.close", requestId: "close-1", sessionId });
    await recorder.waitFor("session.closed", (event) => event.sessionId === sessionId);
    await recorder.waitFor("request.completed");
    await expect(prompt(connection, sessionId, "message-after-close", "hello")).rejects.toThrow(
      /Unknown session/,
    );
  }, 20_000);

  it("maps interrupt to session/cancel and closes the turn as canceled", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await prompt(connection, sessionId, "slow-1", "slow please");
    const firstChunk = await recorder.waitFor("timeline.item", (event) =>
      event.item.type === "assistant_message",
    );
    expect(firstChunk.item).toMatchObject({ type: "assistant_message" });

    recorder.clear();
    await connection.send({ type: "session.interrupt", requestId: "interrupt-1", sessionId });
    await recorder.waitFor("request.completed");
    const canceled = await recorder.waitFor(
      "session.turn",
      (event) => event.state === "canceled",
    );
    expect(canceled.state).toBe("canceled");
    expect(recorder.events.some((event) => event.type === "session.turn" && event.state === "completed")).toBe(
      false,
    );
  }, 20_000);

  it("applies configure changes without duplicate config events", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId,
      changes: { model: "mock-think", thinkingOption: "high" },
    });
    const config = await recorder.waitFor("session.config");
    await recorder.waitFor("request.completed");
    await sleep(150);
    expect(recorder.events.filter((event) => event.type === "session.config")).toHaveLength(1);
    expect(config.config.model).toBe("mock-think");
    expect(config.config.thinkingOption).toBe("high");
    expect(config.config.models.map((model) => model.id)).toContain("mock-think");

    recorder.clear();
    await connection.send({
      type: "session.configure",
      requestId: "configure-2",
      sessionId,
      changes: { mode: "plan", model: null },
    });
    const config2 = await recorder.waitFor("session.config");
    expect(config2.config.mode).toBe("plan");
    // Paseo sends null to return to the provider default.
    expect(config2.config.model).toBe("mock-fast");
  }, 20_000);

  it("forwards permissions and questions through the permission surface", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await prompt(connection, sessionId, "permission-1", "permission please");
    const permission = await recorder.waitFor("session.permission");
    expect(permission.request).toMatchObject({
      id: "perm-turn-1",
      name: "bash",
      kind: "tool",
      title: "Run echo mock?",
    });
    expect(permission.request.detail).toMatchObject({
      type: "plain_text",
      text: "mock approval reason",
    });
    expect(permission.request.input).toEqual({ callId: "call-1" });
    expect(permission.request.actions?.map((action) => action.id)).toEqual(["allow", "reject"]);
    expect(permission.request.actions?.map((action) => action.behavior)).toEqual([
      "allow",
      "deny",
    ]);

    await connection.send({
      type: "session.permission",
      sessionId,
      permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" },
    });
    await recorder.waitFor("session.permission_resolved");
    await recorder.waitFor("session.turn", (event) => event.state === "completed");
    expect(recorder.timeline()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "assistant_message",
          text: "permission allowed []",
        }),
      ]),
    );

    recorder.clear();
    await prompt(connection, sessionId, "question-1", "question please");
    const question = await recorder.waitFor(
      "session.permission",
      (event) => event.request.kind === "question",
    );
    expect(question.request.name).toBe("question");
    expect(question.request.input).toMatchObject({ questions: expect.any(Array) });
    await connection.send({
      type: "session.permission",
      sessionId,
      permissionId: question.request.id,
      response: {
        behavior: "allow",
        selectedActionId: "allow",
        updatedInput: {
          ...(question.request.input as Record<string, unknown>),
          answers: { q1: "dev" },
        },
      },
    });
    await recorder.waitFor("session.turn", (event) => event.state === "completed");
    expect(recorder.timeline()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "assistant_message",
          text: expect.stringMatching(
            /question allowed.*"id":"q1".*"selected":\["dev"\]/,
          ),
        }),
      ]),
    );
  }, 20_000);

  it("reports child-exit diagnostics and fails the affected prompt", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await prompt(connection, sessionId, "crash-1", "crashearly");
    const failedPrompt = await recorder.waitFor("session.prompt_result");
    expect(failedPrompt.result.type).toBe("failed");
    const runtimeFailure = await recorder.waitFor("session.runtime_failed");
    expect(runtimeFailure.error.message).toMatch(/DSH bridge exited/);
    expect(runtimeFailure.error.diagnostic).toContain("crashing before accepting");
  }, 20_000);

  it("times out a silent bridge request and keeps the session usable", async () => {
    const { connection, recorder } = await connect({ requestTimeoutMs: 300 });
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await prompt(connection, sessionId, "timeout-1", "timeout");
    const failed = await recorder.waitFor("session.prompt_result");
    expect(failed.result).toMatchObject({
      type: "failed",
      error: { message: expect.stringMatching(/timed out after 300ms/) },
    });

    recorder.clear();
    await prompt(connection, sessionId, "after-timeout", "hello again");
    await recorder.waitFor("session.turn", (event) => event.state === "completed");
    expect(recorder.timeline()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "assistant_message", text: "Done." }),
      ]),
    );
  }, 20_000);

  it("lists persisted sessions and resumes with the full open context", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);

    recorder.clear();
    await connection.send({
      type: "session.configure",
      requestId: "persist-configure",
      sessionId,
      changes: { model: "mock-think" },
    });
    await recorder.waitFor("request.completed");

    recorder.clear();
    await connection.send({ type: "session.close", requestId: "persist-close", sessionId });
    await recorder.waitFor("session.closed");

    recorder.clear();
    await connection.send({
      type: "sessions",
      requestId: "sessions-1",
      cwd: process.cwd(),
    });
    const sessions = await recorder.waitFor("sessions");
    const summary = sessions.sessions.find(
      (candidate) =>
        (candidate.persistence.data as { sessionId?: string }).sessionId === sessionId,
    );
    expect(summary).toMatchObject({ cwd: process.cwd(), title: "Mock DSH session" });

    const resumedId = nextSessionId();
    const opened = await openSession(connection, recorder, resumedId, {
      persistenceSessionId: sessionId,
    });
    expect(opened.persistence).toEqual({ version: 1, data: { sessionId } });
    const config = recorder.events.find(
      (event): event is EventOf<"session.config"> => event.type === "session.config",
    );
    // DSH restores its persisted model, while the resume request carried the
    // open context again. The mock echoes that raw context in providerOptions.
    expect(config?.config.model).toBe("mock-think");
    expect(config?.config.providerOptions).toMatchObject({
      mcpServers: ["mock", "remote"],
      systemPrompt: true,
      toolPolicy: { preapproved: [{ kind: "mcp", server: "mock", tool: "ping" }] },
      title: "Mock DSH session",
      model: "mock-fast",
      mode: "default",
      thinkingOption: "low",
      providerOptions: { fromPaseo: true },
    });

    recorder.clear();
    await prompt(connection, resumedId, "resume-prompt", "hello after resume");
    await recorder.waitFor("session.turn", (event) => event.state === "completed");
    expect(recorder.timeline()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "assistant_message", text: "Done." }),
      ]),
    );
  }, 20_000);

  it("terminates children and rejects input after connection close", async () => {
    const { connection, recorder } = await connect();
    const sessionId = nextSessionId();
    await openSession(connection, recorder, sessionId);
    await connection.close();
    await expect(
      connection.send({ type: "catalog", requestId: "after-close" }),
    ).rejects.toThrow(/closed/);
  }, 20_000);
});
