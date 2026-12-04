#!/usr/bin/env node
/**
 * Real-process smoke test for the DSH bridge.
 *
 * It creates an isolated DSH home under the system temp directory, installs the
 * `paseo-bridge` profile there, boots one bridge child, and drives the protocol
 * end to end: initialize, catalog, session/open (with a real stdio MCP server
 * and a custom system prompt), prompt, cancel, configure, close, list, shutdown.
 *
 * A `--patch` overlay declares one keyless, local pi-ai provider so the catalog,
 * model selection, and thinking options are real without any credential or
 * network dependency. Its endpoint is the discard port, so the prompt reaches
 * the native model call and fails there; the test asserts the protocol contract
 * around that failure instead of pretending a turn succeeded.
 *
 * Usage: node scripts/smoke.mjs [--keep]
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const failures = [];
const observations = [];

/** Record a check result. */
function check(label, ok, detail = '') {
  const line = `${ok ? 'PASS' : 'FAIL'} ${label}${detail.length === 0 ? '' : `: ${detail}`}`;
  (ok ? console.log : console.error)(line);
  if (!ok) failures.push(label);
}

/** Resolve the installed `dsh` launcher entry point. */
function resolveDshBin() {
  if (process.env.DSH_BIN !== undefined) return process.env.DSH_BIN;
  const candidates = [
    // A global npm install keeps node.exe and node_modules side by side.
    join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ];
  for (const candidate of candidates) {
    if (candidate !== '' && existsSync(candidate)) return candidate;
  }
  const root = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
    encoding: 'utf8',
  }).trim();
  const bin = join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!existsSync(bin)) throw new Error(`cannot find the dsh launcher at ${bin}`);
  return bin;
}

/** NDJSON JSON-RPC client over one bridge child. */
class BridgeClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.stderr = '';
    this.stdoutNoise = [];
    this.waiters = new Set();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) this.onLine(line);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolveExit) => {
      child.on('exit', (code, signal) => resolveExit({ code, signal }));
    });
  }

  onLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this.stdoutNoise.push(line);
      return;
    }
    if (frame.method === 'event' && frame.params !== undefined) {
      this.events.push(frame.params.event);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(frame.params.event)) {
          this.waiters.delete(waiter);
          waiter.resolve(frame.params.event);
        }
      }
      return;
    }
    if (frame.id !== undefined && this.pending.has(frame.id)) {
      const { resolve: resolveRequest, reject } = this.pending.get(frame.id);
      this.pending.delete(frame.id);
      if (frame.error !== undefined) reject(new Error(`${frame.error.code}: ${frame.error.message}`));
      else resolveRequest(frame.result);
    }
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolveRequest, reject) => {
      this.pending.set(id, { resolve: resolveRequest, reject });
      this.child.stdin.write(`${payload}\n`);
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout waiting for ${method}`));
      }, 120_000).unref();
    });
  }

  waitFor(predicate, label, timeoutMs = 120_000) {
    const existing = this.events.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolveWait, reject) => {
      const waiter = {
        predicate,
        resolve: (event) => {
          clearTimeout(timer);
          resolveWait(event);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  /** Count the events matching one predicate. */
  count(predicate) {
    return this.events.filter(predicate).length;
  }
}

const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-bridge-smoke-'));
const workspace = join(home, 'workspace');
mkdirSync(workspace, { recursive: true });
const markerFile = join(home, 'mcp-marker.txt');
const logPath = join(home, 'bridge-stderr.log');
const overlayPath = join(home, 'smoke-provider.yml');
writeFileSync(
  overlayPath,
  [
    '# Smoke-test provider: a static catalog with no credential and no reachable endpoint.',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      smoke:',
    '        displayName: Smoke',
    '        api: openai-completions',
    '        baseURL: http://127.0.0.1:9/v1',
    '        models:',
    '          - id: smoke-model',
    '            name: Smoke Model',
    '            contextWindow: 8192',
    '            reasoningEfforts:',
    '              low: low',
    '              high: high',
    '',
  ].join(String.fromCharCode(10)),
);

console.log(`isolated DSH home: ${home}`);
execFileSync(process.execPath, [join(repoRoot, 'scripts', 'install-profile.mjs'), '--dsh-home', home, '--force'], {
  stdio: 'inherit',
});

const child = spawn(process.execPath, [resolveDshBin(), '--profile', 'paseo-bridge', '--patch', overlayPath], {
  cwd: workspace,
  env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const client = new BridgeClient(child);

try {
  // 1. initialize
  const init = await client.request('initialize', { protocolVersion: 1, cwd: workspace });
  check('initialize reports the bridge identity', init.serverInfo?.name === 'dsh-paseo-bridge', JSON.stringify(init.serverInfo));
  check('initialize reports protocolVersion 1', init.protocolVersion === 1);
  check(
    'initialize advertises native capabilities',
    ['mcp', 'permission', 'question', 'system-prompt', 'persistence'].every((capability) =>
      init.capabilities.includes(capability),
    ),
    init.capabilities.join(','),
  );

  // 2. catalog
  const catalog = await client.request('catalog', { cwd: workspace });
  observations.push(`catalog: ${catalog.models.length} models, ${catalog.modes.length} modes`);
  check('catalog lists native models', Array.isArray(catalog.models) && catalog.models.length > 0, JSON.stringify(catalog.models.map((model) => model.id)));
  check(
    'catalog reports thinking options per model',
    catalog.models.some((model) => (model.thinkingOptions ?? []).some((option) => option.id === 'high')),
    JSON.stringify(catalog.models.flatMap((model) => model.thinkingOptions ?? [])),
  );
  check('catalog default model is selectable', catalog.models.some((model) => model.id === catalog.defaultModel), String(catalog.defaultModel));
  check('catalog lists permission modes', Array.isArray(catalog.modes) && catalog.modes.length > 0, JSON.stringify(catalog.modes.map((mode) => mode.id)));

  // 3. session/open with a real MCP server and a custom system prompt
  const sessionId = `smoke-${Date.now()}`;
  const opened = await client.request('session/open', {
    sessionId,
    cwd: workspace,
    model: catalog.models[0].id,
    ...(catalog.defaultMode === undefined ? {} : { mode: catalog.defaultMode }),
    systemPrompt: 'You are the Paseo bridge smoke-test agent.',
    mcpServers: {
      echo: {
        type: 'stdio',
        command: process.execPath,
        args: [join(repoRoot, 'test', 'fixtures', 'mcp-echo-server.mjs')],
        env: { MCP_MARKER_FILE: markerFile },
      },
    },
    persist: true,
    title: 'Bridge smoke test',
  });
  check('session/open returns a configuration', typeof opened.config === 'object');
  check('session/open returns a persistence token', opened.persistence?.data?.sessionId === sessionId);
  await client.waitFor((event) => event.type === 'session.opened', 'session.opened');
  await client.waitFor((event) => event.type === 'session.config', 'session.config');
  await client.waitFor((event) => event.type === 'session.ready', 'session.ready');
  check('session/open streams opened, config and ready', true);
  check('per-session MCP server completed discovery', existsSync(markerFile), existsSync(markerFile) ? readFileSync(markerFile, 'utf8').trim().split('\n').join(' | ') : 'no marker file');

  // 4. prompt and its events
  await client.request('session/prompt', {
    sessionId,
    prompt: {
      clientMessageId: 'smoke-1',
      delivery: 'auto',
      input: { type: 'message', content: [{ type: 'text', text: 'Reply with the single word hello.' }] },
    },
  });
  const firstResult = await client.waitFor(
    (event) => event.type === 'session.prompt_result' && event.clientMessageId === 'smoke-1',
    'prompt_result smoke-1',
  );
  observations.push(`prompt result: ${JSON.stringify(firstResult.result)}`);
  check('prompt publishes exactly one prompt_result', client.count((event) => event.type === 'session.prompt_result' && event.clientMessageId === 'smoke-1') === 1);
  const turnStarted = client.count((event) => event.type === 'session.turn' && event.state === 'started') >= 1;
  const turnTerminal = client.count((event) => event.type === 'session.turn' && event.state !== 'started') >= 1;
  check('prompt opens a turn that reaches a terminal state', turnStarted && turnTerminal);

  // 5. cancel
  await client.request('session/prompt', {
    sessionId,
    prompt: {
      clientMessageId: 'smoke-cancel',
      delivery: 'auto',
      input: { type: 'message', content: [{ type: 'text', text: 'Long running request that will be cancelled.' }] },
    },
  });
  await client.request('session/cancel', { sessionId });
  const cancelResult = await client.waitFor(
    (event) => event.type === 'session.prompt_result' && event.clientMessageId === 'smoke-cancel',
    'prompt_result smoke-cancel',
  );
  observations.push(`cancel result: ${JSON.stringify(cancelResult.result)}`);
  check('cancel settles its prompt exactly once', client.count((event) => event.type === 'session.prompt_result' && event.clientMessageId === 'smoke-cancel') === 1);

  // 6. configure
  const configured = await client.request('session/configure', {
    sessionId,
    changes: { thinkingOption: 'high' },
  });
  check(
    'session/configure applies a native thinking option',
    configured.config.thinkingOption === 'high',
    JSON.stringify(configured.config.thinkingOption),
  );
  const cleared = await client.request('session/configure', { sessionId, changes: { thinkingOption: null } });
  check('session/configure clears the thinking option', cleared.config.thinkingOption === undefined, JSON.stringify(cleared.config.thinkingOption));
  await client.waitFor((event) => event.type === 'session.config', 'session.config after configure');

  // 7. close
  await client.request('session/close', { sessionId });
  await client.waitFor((event) => event.type === 'session.closed', 'session.closed');
  check('session/close streams session.closed', true);

  // 8. list
  const listed = await client.request('session/list', { cwd: workspace });
  check('session/list returns the persisted session', listed.sessions.some((entry) => entry.persistence.data.sessionId === sessionId), `${listed.sessions.length} listed`);

  // 9. shutdown
  await client.request('shutdown', {});
  const exit = await client.exited;
  check('shutdown exits the child with code 0', exit.code === 0, `code=${exit.code} signal=${exit.signal}`);
  check('stdout carried protocol only', client.stdoutNoise.length === 0, client.stdoutNoise.slice(0, 3).join(' | '));
} catch (error) {
  check(`smoke flow completed without an exception`, false, error instanceof Error ? error.message : String(error));
} finally {
  writeFileSync(logPath, client.stderr);
  const eventCounts = new Map();
  for (const event of client.events) eventCounts.set(event.type, (eventCounts.get(event.type) ?? 0) + 1);
  console.log(`events observed: ${[...eventCounts].map(([type, count]) => `${type}=${count}`).join(', ') || 'none'}`);
  for (const observation of observations) console.log(`observation: ${observation}`);
  console.log(`bridge stderr log: ${logPath}`);
  if (!keep && child.exitCode === null) child.kill();
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('\nsmoke test passed');
  }
}
