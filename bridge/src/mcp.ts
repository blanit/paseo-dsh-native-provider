/**
 * Per-session MCP mounting through the native DSH MCP client plugin.
 *
 * Each declared server becomes one `dsh-mcp-client` plugin instance mounted in
 * the unpublished agent scope, so its tools are registered for that agent only
 * and unwind with the agent's scope. Startup failures fail the whole session
 * open instead of silently starting an agent without the requested tools —
 * Paseo host tools depend on this.
 *
 * @module dsh-paseo-bridge/mcp
 */

import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import * as McpClientPlugin from '@deepseek-ai/dsh-mcp-client';
import type { McpServer } from './protocol.ts';
import { invalidParams } from './protocol.ts';

/** Tool names the native MCP client publishes per server. */
const TOOL_PREFIX = 'mcp__';

/** Declared name rule enforced by the native MCP client's namespace reservation. */
const VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** HTTP(S) scheme check for Streamable HTTP declarations. */
const HTTP_URL = /^https?:\/\//;

/** One MCP tool this session may use without asking the client. */
export interface PreapprovedTool {
  /** Public model-facing tool name (`mcp__<server>__<tool>`). */
  toolName: string;
}

/** Translate one declared server into a native MCP client configuration. */
export function resolveMcpConfig(
  name: string,
  server: McpServer,
  cwd: string,
): McpClientPlugin.Config {
  const serverName = normalizeServerName(name);
  if (server.type === 'stdio') {
    return McpClientPlugin.Config({
      transport: 'stdio',
      serverName,
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
      cwd,
      failOnStartupError: true,
    });
  }
  if (!HTTP_URL.test(server.url)) {
    throw invalidParams(`mcpServers.${name}.url must be an absolute HTTP(S) URL`);
  }
  return McpClientPlugin.Config({
    transport: 'streamable-http',
    serverName,
    url: server.url,
    headers: server.headers ?? {},
    failOnStartupError: true,
  });
}

/** Produce the native 32-character namespace of one bridge server name. */
export function normalizeServerName(name: string): string {
  if (name.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalidParams('mcpServers contains an invalid server name');
  }
  if (VALID_SERVER_NAME.test(name)) return name;
  const slug = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 8);
  return `${slug.length === 0 ? 'server' : slug}_${digest}`.slice(0, 32);
}

/** Public model-facing tool names of one approved MCP tool. */
export function preapprovedToolNames(
  policy: { preapproved: Array<{ kind: 'mcp'; server: string; tool: string }> } | undefined,
): PreapprovedTool[] {
  if (policy === undefined) return [];
  const names: PreapprovedTool[] = [];
  for (const entry of policy.preapproved) {
    const server = normalizeServerName(entry.server);
    names.push({ toolName: `${TOOL_PREFIX}${server}__${entry.tool}` });
  }
  return names;
}

/**
 * Mount every declared server in one unpublished agent scope.
 * @param agentCtx - unpublished agent scope that owns the clients and tools.
 * @param servers - declarations keyed by client-visible server name.
 * @param cwd - session workspace used as the stdio working directory.
 */
export async function mountMcpServers(
  agentCtx: Context,
  servers: Record<string, McpServer>,
  cwd: string,
): Promise<void> {
  const names = new Set<string>();
  for (const [name, server] of Object.entries(servers)) {
    const config = resolveMcpConfig(name, server, cwd);
    if (names.has(config.serverName)) {
      throw invalidParams(`mcpServers contains duplicate normalized name: ${config.serverName}`);
    }
    names.add(config.serverName);
    try {
      await (agentCtx.plugin as unknown as (plugin: unknown, config: unknown) => Promise<void>)(
        McpClientPlugin,
        config,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw invalidParams(`mcpServers.${name} failed to start: ${message}`);
    }
  }
}
