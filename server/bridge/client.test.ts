import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient, BridgeRpcError } from "./client.js";
import type { BridgeCatalog, BridgeSessionOpenResult } from "./protocol.js";

const MOCK_BRIDGE = fileURLToPath(new URL("../../test/mock-bridge.mjs", import.meta.url));
const STATE_FILE = path.join(os.tmpdir(), "paseo-dsh-bridge-mock-state.json");

function environment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  env.MOCK_BRIDGE_STATE = STATE_FILE;
  return env;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error("Condition was not met before the timeout");
}

function isRunning(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const clients: BridgeClient[] = [];

async function startClient(requestTimeoutMs = 2_000): Promise<{
  client: BridgeClient;
  diagnostics: string[];
}> {
  const diagnostics: string[] = [];
  const client = await BridgeClient.start({
    command: process.execPath,
    args: [MOCK_BRIDGE],
    cwd: process.cwd(),
    env: environment(),
    requestTimeoutMs,
    startupTimeoutMs: 10_000,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  clients.push(client);
  return { client, diagnostics };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
});

describe("BridgeClient", () => {
  it("initializes, correlates concurrent requests, and records stderr diagnostics", async () => {
    const { client, diagnostics } = await startClient();
    expect(client.initialize.protocolVersion).toBe(1);
    expect(client.initialize.serverInfo.name).toBe("dsh-paseo-bridge");
    expect(client.initialize.capabilities).toContain("session/configure");

    const [first, second] = await Promise.all([
      client.request<BridgeCatalog>("catalog", { cwd: process.cwd() }),
      client.request<BridgeCatalog>("catalog", { cwd: process.cwd() }),
    ]);
    expect(first.models.map((model) => model.id)).toEqual(second.models.map((model) => model.id));

    await waitUntil(() => diagnostics.some((line) => line.includes("mock bridge ready")), 3_000);
    await expect(client.request("does/not/exist", {})).rejects.toBeInstanceOf(BridgeRpcError);
    await expect(client.request("does/not/exist", {})).rejects.toMatchObject({ code: -32601 });
  }, 20_000);

  it("opens a session and times out a silent response without killing the child", async () => {
    const { client } = await startClient(250);
    const sessionId = `client-${process.pid}`;
    const opened = await client.request<BridgeSessionOpenResult>("session/open", {
      sessionId,
      cwd: process.cwd(),
      persist: false,
    });
    expect(opened.config.models.length).toBeGreaterThan(0);
    expect(opened.capabilities).toContain("session/prompt");

    await expect(
      client.request(
        "session/prompt",
        {
          sessionId,
          prompt: {
            clientMessageId: "timeout-1",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "timeout" }] },
          },
        },
        250,
      ),
    ).rejects.toThrow(/timed out after 250ms/);

    const catalog = await client.request<BridgeCatalog>("catalog", { cwd: process.cwd() });
    expect(catalog.defaultModel).toBe("mock-fast");
  }, 20_000);

  it("terminates the bridge child on close", async () => {
    const { client } = await startClient();
    const pid = client.pid;
    expect(pid).toBeTypeOf("number");
    expect(isRunning(pid)).toBe(true);
    await client.close();
    expect(client.alive).toBe(false);
    await waitUntil(() => !isRunning(pid), 5_000);
    expect(isRunning(pid)).toBe(false);
    await expect(client.request("catalog", {})).rejects.toThrow(/closed/);
  }, 20_000);
});
