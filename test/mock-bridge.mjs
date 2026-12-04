#!/usr/bin/env node
// Mock DSH bridge for provider unit tests. Implements bridge protocol v1:
// NDJSON JSON-RPC on stdout, diagnostics on stderr, no stdout logging.
import readline from "node:readline";
import fs from "node:fs";

// Optional cross-process persistence so session/list and resume can be tested with
// the short-lived children the provider spawns. Tests point this at a temp file.
const STATE_FILE = process.env.MOCK_BRIDGE_STATE;

// Mirrors the capability vocabulary the real DSH bridge reports: feature names,
// not Paseo capability ids.
const CAPABILITIES = [
  "catalog",
  "session/open",
  "session/prompt",
  "session/cancel",
  "session/close",
  "session/configure",
  "session/resume",
  "session/list",
  "timeline",
  "turn",
  "mcp",
  "thinking",
  "system-prompt",
  "permission",
  "question",
  "commands",
  "image-input",
  "prompt.steer",
  "modes",
  "persistence",
];

const MODELS = [
  { id: "mock-fast", label: "Mock Fast", description: "Fast mock model", isDefault: true },
  { id: "mock-think", label: "Mock Think", description: "Thinking mock model" },
];
const MODES = [
  { id: "default", label: "Default", isDefault: true },
  { id: "plan", label: "Plan", description: "Plan only" },
];
const THINKING = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
];

/** @type {Map<string, any>} */
const sessions = new Map();
/** @type {Map<string, any>} */
const persisted = new Map();
let catalogCalls = 0;

function loadPersisted() {
  if (!STATE_FILE) return;
  try {
    const entries = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (Array.isArray(entries)) {
      for (const entry of entries) persisted.set(entry.sessionId, entry);
    }
  } catch {
    // Missing or malformed state starts empty.
  }
}

function savePersisted() {
  if (!STATE_FILE) return;
  const entries = [...persisted.values()].slice(-50).map((session) => ({
    sessionId: session.sessionId,
    cwd: session.cwd,
    model: session.model,
    mode: session.mode,
    thinkingOption: session.thinkingOption,
    title: session.title,
  }));
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(entries));
  } catch {
    // A read-only temp directory only disables cross-process tests.
  }
}

loadPersisted();
/** @type {Map<string, any>} */
const pendingAnswers = new Map();
let turnCounter = 0;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function event(sessionId, payload) {
  send({ jsonrpc: "2.0", method: "event", params: { sessionId, event: payload } });
}

function configFor(session) {
  return {
    model: session.model,
    mode: session.mode,
    thinkingOption: session.thinkingOption,
    models: MODELS,
    modes: MODES,
    thinkingOptions: THINKING,
    ...(session.received ? { providerOptions: session.received } : {}),
  };
}

function persistenceFor(sessionId) {
  return { version: 1, data: { sessionId } };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function promptText(prompt) {
  if (!prompt || prompt.input?.type !== "message") return "";
  return (prompt.input.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function isCancelled(session, turnId) {
  return session.cancelled.has(turnId);
}

async function streamNormal(session, turnId) {
  const assistantId = `${turnId}:assistant`;
  const toolId = `${turnId}:tool`;
  await sleep(15);
  if (isCancelled(session, turnId)) return;
  event(session.sessionId, { type: "timeline.item", item: { type: "assistant_message", id: assistantId, text: "Hello " } });
  await sleep(20);
  if (isCancelled(session, turnId)) return;
  event(session.sessionId, {
    type: "timeline.item",
    item: { type: "assistant_message", id: assistantId, text: "Hello from the mock bridge." },
  });
  await sleep(20);
  if (isCancelled(session, turnId)) return;
  event(session.sessionId, {
    type: "timeline.item",
    item: {
      type: "tool_call",
      id: toolId,
      callId: "call-1",
      name: "bash",
      status: "running",
      input: { command: "echo mock", workdir: "/mock" },
    },
  });
  await sleep(20);
  if (isCancelled(session, turnId)) return;
  event(session.sessionId, {
    type: "timeline.item",
    item: {
      type: "tool_call",
      id: toolId,
      callId: "call-1",
      name: "bash",
      status: "completed",
      input: { command: "echo mock", workdir: "/mock" },
      output: "mock\n",
    },
  });
  event(session.sessionId, {
    type: "timeline.item",
    item: { type: "todo", id: `${turnId}:todo`, items: [
      { text: "Write mock", completed: true },
      { text: "Run tests", completed: false, status: "in_progress" },
    ] },
  });
  await sleep(20);
  if (isCancelled(session, turnId)) return;
  event(session.sessionId, {
    type: "timeline.item",
    item: { type: "assistant_message", id: `${turnId}:final`, text: "Done." },
  });
  event(session.sessionId, {
    type: "session.turn",
    turnId,
    state: "completed",
    metrics: [
      { label: "input tokens", value: 21 },
      { label: "output tokens", value: 21, tone: "positive" },
    ],
  });
  event(session.sessionId, {
    type: "session.metrics",
    metrics: [
      { label: "input tokens", value: 21 },
      { label: "output tokens", value: 21, tone: "positive" },
    ],
  });
  session.activeTurns.delete(turnId);
}

async function streamSlow(session, turnId) {
  const id = `${turnId}:assistant`;
  for (let index = 0; index < 80; index += 1) {
    await sleep(40);
    if (isCancelled(session, turnId)) return;
    event(session.sessionId, {
      type: "timeline.item",
      item: { type: "assistant_message", id, text: `chunk-${index} ` },
    });
  }
  event(session.sessionId, { type: "session.turn", turnId, state: "completed" });
  session.activeTurns.delete(turnId);
}

async function requestPermission(session, turnId) {
  const requestId = `perm-${turnId}`;
  pendingAnswers.set(requestId, { kind: "permission", session, turnId });
  event(session.sessionId, {
    type: "permission.request",
    requestId,
    name: "bash",
    title: "Run echo mock?",
    description: "The mock bridge wants to run a shell command.",
    input: { callId: "call-1" },
    detail: "mock approval reason",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "reject", label: "Reject" },
    ],
  });
}

async function requestQuestion(session, turnId) {
  const requestId = `question-${turnId}`;
  pendingAnswers.set(requestId, { kind: "question", session, turnId });
  event(session.sessionId, {
    type: "question.request",
    requestId,
    questions: [{ id: "q1", question: "Which environment?", options: ["dev", "prod"] }],
  });
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId);
  if (!session) {
    fail(id, -32000, `Unknown session: ${params.sessionId}`);
    return;
  }
  const text = promptText(params.prompt);
  turnCounter += 1;
  const turnId = `turn-${turnCounter}`;

  if (text.includes("timeout")) {
    // Deliberately never answers so the provider request timeout is observable.
    return;
  }
  if (text.includes("crashearly")) {
    process.stderr.write("mock bridge crashing before accepting the prompt\n");
    setTimeout(() => process.exit(4), 30);
    return;
  }
  respond(id, { turnId });

  if (text.includes("fail")) {
    event(session.sessionId, {
      type: "session.prompt_result",
      clientMessageId: params.prompt.clientMessageId,
      result: { type: "failed", error: { message: "mock prompt failure" } },
    });
    event(session.sessionId, { type: "session.turn", turnId, state: "failed" });
    return;
  }

  event(session.sessionId, {
    type: "session.prompt_result",
    clientMessageId: params.prompt.clientMessageId,
    result: { type: "turn", turnId },
  });
  event(session.sessionId, {
    type: "timeline.item",
    item: {
      type: "user_message",
      id: params.prompt.clientMessageId,
      text,
      clientMessageId: params.prompt.clientMessageId,
    },
  });
  event(session.sessionId, { type: "session.turn", turnId, state: "started" });
  session.activeTurns.add(turnId);

  if (text.includes("crash")) {
    process.stderr.write("mock bridge crashing on request\n");
    setTimeout(() => process.exit(3), 40);
    return;
  }
  if (text.includes("permission")) {
    await requestPermission(session, turnId);
    return;
  }
  if (text.includes("question")) {
    await requestQuestion(session, turnId);
    return;
  }
  if (text.includes("slow")) {
    void streamSlow(session, turnId);
    return;
  }
  void streamNormal(session, turnId);
}

function receivedContextOf(params) {
  return {
    mcpServers: Object.keys(params.mcpServers ?? {}).sort(),
    systemPrompt: Boolean(params.systemPrompt),
    toolPolicy: params.toolPolicy ?? null,
    model: params.model ?? null,
    mode: params.mode ?? null,
    thinkingOption: params.thinkingOption ?? null,
    title: params.title ?? null,
    providerOptions: params.providerOptions ?? null,
  };
}

function openSession(sessionId, params, persistence) {
  const session = {
    sessionId,
    cwd: params.cwd ?? process.cwd(),
    model: params.model ?? (persistence?.model ?? "mock-fast"),
    mode: params.mode ?? "default",
    thinkingOption: params.thinkingOption ?? "low",
    // Echo the open payload so tests can prove MCP, system prompt, tool policy and
    // provider options crossed the wire.
    received: receivedContextOf(params),
    activeTurns: new Set(),
    cancelled: new Set(),
  };
  sessions.set(sessionId, session);
  return session;
}

async function handleRequest(id, method, params) {
  switch (method) {
    case "initialize":
      respond(id, {
        serverInfo: { name: "dsh-paseo-bridge", version: "0.0.0-mock" },
        protocolVersion: 1,
        capabilities: CAPABILITIES,
      });
      return;
    case "catalog": {
      catalogCalls += 1;
      const emptyOnce =
        process.env.MOCK_BRIDGE_EMPTY_CATALOG_ONCE === "1" && catalogCalls === 1;
      respond(id, {
        models: emptyOnce ? [] : MODELS,
        modes: MODES,
        thinkingOptions: emptyOnce ? [] : THINKING,
        ...(emptyOnce
          ? {}
          : {
              defaultModel: "mock-fast",
              defaultMode: "default",
              defaultThinkingOption: "low",
            }),
      });
      return;
    }
    case "session/open": {
      const session = openSession(params.sessionId, params, undefined);
      event(params.sessionId, {
        type: "session.opened",
        sessionId: params.sessionId,
        capabilities: CAPABILITIES,
        restoration: "core",
        ...(params.persist ? { persistence: persistenceFor(params.sessionId) } : {}),
        ...(params.title ? { title: params.title } : {}),
        cwd: session.cwd,
      });
      event(params.sessionId, { type: "session.config", config: configFor(session) });
      if (params.persist) {
        session.title = params.title;
        persisted.set(params.sessionId, session);
        savePersisted();
      }
      respond(id, {
        config: configFor(session),
        ...(params.persist ? { persistence: persistenceFor(params.sessionId) } : {}),
        capabilities: CAPABILITIES,
        commands: [{ name: "compact", description: "Compact older conversation history" }],
      });
      return;
    }
    case "session/resume": {
      // Contract assertion: resume must carry the same per-session context as
      // open, so Paseo host MCP tools and the system prompt survive a reload.
      const missing = [
        "mcpServers",
        "systemPrompt",
        "toolPolicy",
        "title",
        "model",
        "mode",
        "thinkingOption",
        "providerOptions",
      ].filter((field) => params[field] === undefined || params[field] === "");
      if (missing.length > 0) {
        fail(id, -32602, `session/resume missing context: ${missing.join(", ")}`);
        return;
      }
      const resumeReceived = receivedContextOf(params);
      const stored = persisted.get(params.persistence?.data?.sessionId);
      const session = openSession(
        params.sessionId,
        {
          ...params,
          ...(stored
            ? {
                model: stored.model,
                mode: stored.mode,
                thinkingOption: stored.thinkingOption,
                title: stored.title,
              }
            : {}),
        },
        stored,
      );
      session.received = resumeReceived;
      event(params.sessionId, {
        type: "session.opened",
        sessionId: params.sessionId,
        capabilities: CAPABILITIES,
        restoration: "core",
        persistence: persistenceFor(params.sessionId),
        cwd: session.cwd,
      });
      respond(id, {
        config: configFor(session),
        persistence: persistenceFor(params.sessionId),
        capabilities: CAPABILITIES,
      });
      return;
    }
    case "session/list":
      respond(id, {
        sessions: [...persisted.values()].map((session) => ({
          persistence: persistenceFor(session.sessionId),
          cwd: session.cwd,
          title: session.title ?? "Mock persisted session",
          updatedAt: new Date(0).toISOString(),
        })),
      });
      return;
    case "session/prompt":
      await handlePrompt(id, params);
      return;
    case "session/cancel": {
      const session = sessions.get(params.sessionId);
      if (!session) {
        fail(id, -32000, `Unknown session: ${params.sessionId}`);
        return;
      }
      for (const turnId of session.activeTurns) {
        session.cancelled.add(turnId);
        event(session.sessionId, { type: "session.turn", turnId, state: "canceled" });
      }
      session.activeTurns.clear();
      respond(id, {});
      return;
    }
    case "session/configure": {
      const session = sessions.get(params.sessionId);
      if (!session) {
        fail(id, -32000, `Unknown session: ${params.sessionId}`);
        return;
      }
      const changes = params.changes ?? {};
      for (const key of ["model", "mode", "thinkingOption"]) {
        if (key in changes) {
          if (changes[key] === null) delete session[key];
          else session[key] = changes[key];
        }
      }
      event(session.sessionId, { type: "session.config", config: configFor(session) });
      if (persisted.has(session.sessionId)) {
        persisted.set(session.sessionId, session);
        savePersisted();
      }
      respond(id, { config: configFor(session) });
      return;
    }
    case "session/close": {
      const session = sessions.get(params.sessionId);
      if (session) {
        sessions.delete(params.sessionId);
      }
      event(params.sessionId, { type: "session.closed", sessionId: params.sessionId });
      respond(id, {});
      return;
    }
    case "permission/respond":
    case "question/respond": {
      const pending = pendingAnswers.get(params.requestId);
      pendingAnswers.delete(params.requestId);
      if (pending) {
        const response = params.response ?? params.result ?? {};
        const decision =
          typeof response === "string"
            ? response
            : (response.behavior ?? "allow");
        const allowed = decision === "allow" || decision === "allowed";
        const answers = Array.isArray(params.result?.answers) ? params.result.answers : [];
        event(pending.session.sessionId, {
          type: "timeline.item",
          item: {
            type: "assistant_message",
            id: `${pending.turnId}:answer`,
            text: `${pending.kind} ${allowed ? "allowed" : "denied"} ${JSON.stringify(answers)}`,
          },
        });
        event(pending.session.sessionId, {
          type: "session.turn",
          turnId: pending.turnId,
          state: "completed",
        });
        pending.session.activeTurns.delete(pending.turnId);
      }
      respond(id, {});
      return;
    }
    case "shutdown":
      respond(id, {});
      setTimeout(() => process.exit(0), 10);
      return;
    default:
      fail(id, -32601, `Unknown bridge method: ${method}`);
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    process.stderr.write(`mock bridge: non-JSON line\n`);
    return;
  }
  if (message.method === undefined) return;
  Promise.resolve(handleRequest(message.id, message.method, message.params ?? {})).catch((error) => {
    process.stderr.write(`mock bridge: ${error?.message ?? error}\n`);
    if (typeof message.id === "number") fail(message.id, -32603, String(error?.message ?? error));
  });
});
input.on("close", () => {
  setTimeout(() => process.exit(0), 10);
});
process.stderr.write("mock bridge ready\n");
