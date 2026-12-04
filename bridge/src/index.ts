/**
 * DSH side of the Paseo native integration: a stdio JSON-RPC v1 bridge.
 *
 * The plugin is mounted by the `paseo-bridge` profile and serves one Paseo agent
 * session per child process. stdout carries protocol frames only, every
 * diagnostic goes to stderr, and `shutdown` disposes the whole runtime before
 * exiting 0. Native services supply agents, models, sessions, persistence,
 * MCP clients, permissions, and questions; the bridge only translates.
 *
 * @module dsh-paseo-bridge
 */

import { resolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import { NdjsonTransport } from './transport.ts';
import { BridgeServer } from './server.ts';
import { SERVER_NAME } from './protocol.ts';

/** Stable Cordis plugin name. */
export const name = 'paseo-bridge';

/** Native services the bridge cannot serve without. */
export const inject = ['agents', 'llm', 'sessions'];

/** Plugin configuration. */
export interface Config {
  /** Default model reported by `catalog`, as `"<provider>/<model>"`. */
  defaultModel?: string;
  /** Default mode reported by `catalog`; a DSH permission-preset name. */
  defaultMode?: string;
}

export const Config: Schema<Config> = Schema.object({
  defaultModel: Schema.string().required(false),
  defaultMode: Schema.string().required(false),
});

/** Bridge package version reported by `initialize`. */
const VERSION = '0.1.0';

/**
 * Serve the Paseo bridge protocol until the client disconnects or sends
 * `shutdown`.
 * @param ctx - Cordis context carrying the native DSH services.
 * @param config - optional catalog defaults.
 */
export function apply(ctx: Context, config: Config): void {
  // Diagnostics must never reach stdout: it is the protocol channel.
  const log = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };
  process.stdin.setEncoding('utf8');
  let exiting = false;
  const transport = new NdjsonTransport({
    input: process.stdin,
    output: process.stdout,
    log,
    onEnd: (error) => {
      if (error !== undefined) log(`paseo-bridge: input ended with an error: ${error.message}`);
      // The client is gone: release every session, then terminate the child.
      exit(0);
    },
  });
  const exit = (code: number): void => {
    if (exiting) return;
    exiting = true;
    void (async () => {
      try {
        await transport.flush();
        await ctx.root.fiber.dispose();
      } catch (error) {
        log(`paseo-bridge: shutdown failed: ${String(error)}`);
      }
      process.exit(code);
    })();
  };
  const server = new BridgeServer({
    ctx,
    transport,
    version: VERSION,
    ...(config.defaultModel === undefined ? {} : { defaultModel: config.defaultModel }),
    ...(config.defaultMode === undefined ? {} : { defaultMode: config.defaultMode }),
    onShutdown: () => {
      // Give the `shutdown` response one turn of the event loop to flush.
      setImmediate(() => exit(0));
    },
  });
  server.start();
  transport.onRequest((method, params) => server.handle(method, params));
  transport.start();
  log(`paseo-bridge: serving ${SERVER_NAME} v${VERSION} over stdout in ${resolve(process.cwd())}`);
  ctx.effect(() => () => {
    void server.teardown();
  }, 'paseo-bridge.serve');
}
