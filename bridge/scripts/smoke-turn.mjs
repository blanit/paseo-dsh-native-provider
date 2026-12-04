#!/usr/bin/env node
/**
 * Full-turn smoke test for the DSH bridge.
 *
 * A local OpenAI-compatible mock answers the native model calls, so this test
 * proves a complete successful turn without any credential or external service:
 * streamed assistant text, a native `pwsh` tool call (the approval path when the
 * sandbox asks for one), a forwarded `ask_user_question` request answered through
 * `question/respond`, and a real MCP tool call into the per-session stdio server
 * mounted at `session/open`.
 *
 * Usage: node scripts/smoke-turn.mjs [--keep]
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const failures = [];

/** Record a check result. */
function check(label, ok, detail = '') {
  (ok ? console.log : console.error)(`${ok ? 'PASS' : 'FAIL'} ${label}${detail.length === 0 ? '' : `: ${detail}`}`);
  if (!ok) failures.push(label);
}

/** Resolve the installed `dsh` launcher entry point. */
function resolveDshBin() {
  if (process.env.DSH_BIN !== undefined) return process.env.DSH_BIN;
  const candidates = [
    join(dirname(process.execPath), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ].filter((candidate) => candidate !== '');
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error('cannot find the dsh launcher; set DSH_BIN');
  return found;
}

const home = mkdtempSync(join(tmpdir(), 'dsh-paseo-bridge-turn-'));
const workspace = join(home, 'workspace');
mkdirSync(workspace, { recursive: true });
const modelLog = join(home, 'model-requests.log');
const outsideFile = join(home, 'outside-workspace.txt');
const systemPromptMarker = 'PASEO_BRIDGE_SYSTEM_PROMPT_MARKER';

execFileSync(process.execPath, [join(repoRoot, 'scripts', 'install-profile.mjs'), '--dsh-home', home, '--force'], {
  stdio: 'inherit',
});

const mock = spawn(
  process.execPath,
  [join(repoRoot, 'test', 'fixtures', 'mock-openai-server.mjs'), modelLog, '0'],
  { stdio: 'ignore' },
);
const port = await new Promise((resolvePort, rejectPort) => {
  const started = Date.now();
  const timer = setInterval(() => {
    if (existsSync(modelLog)) {
      const match = /LISTENING (\d+)/.exec(readFileSync(modelLog, 'utf8'));
      if (match !== null) {
        clearInterval(timer);
        resolvePort(Number(match[1]));
        return;
      }
    }
    if (Date.now() - started > 20_000) {
      clearInterval(timer);
      rejectPort(new Error('the mock model server never started'));
    }
  }, 100);
});

const overlayPath = join(home, 'overlay.yml');
writeFileSync(
  overlayPath,
  [
    '# A keyed but purely local model route so the native adapter completes real turns.',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      smoke:',
    '        displayName: Smoke',
    '        apiKeyEnv: SMOKE_KEY',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${port}/v1`,
    '        models:',
    '          - id: smoke-model',
    '            name: Smoke Model',
    '            contextWindow: 65536',
    '            reasoningEfforts:',
    '              low: low',
    '              high: high',
    '',
  ].join(String.fromCharCode(10)),
);

const child = spawn(process.execPath, [resolveDshBin(), '--profile', 'paseo-bridge', '--patch', overlayPath], {
  cwd: workspace,
  env: {
    ...process.env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    SMOKE_KEY: 'sk-smoke',
    SMOKE_OUTSIDE_FILE: outsideFile,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const events = [];
const pending = new Map();
let nextId = 1;
let buffer = '';
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => (stderr += chunk));
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length > 0) onLine(line);
    index = buffer.indexOf('\n');
  }
});

/** Handle one stdout frame. */
function onLine(line) {
  const frame = JSON.parse(line);
  if (frame.method === 'event') {
    const event = frame.params.event;
    events.push(event);
    if (event.type === 'question.request') {
      void request('question/respond', {
        requestId: event.requestId,
        result: { answers: [{ id: 'confirm', selected: ['Continue (Recommended)'] }] },
      });
    }
    if (event.type === 'permission.request') {
      void request('permission/respond', { requestId: event.requestId, response: { action: 'allow' } });
    }
    return;
  }
  if (frame.id !== undefined && pending.has(frame.id)) {
    const { resolve: resolveRequest, reject } = pending.get(frame.id);
    pending.delete(frame.id);
    if (frame.error !== undefined) reject(new Error(`${frame.error.code}: ${frame.error.message}`));
    else resolveRequest(frame.result);
  }
}

/** Send one request and await its reply. */
function request(method, params) {
  const id = nextId++;
  return new Promise((resolveRequest, reject) => {
    pending.set(id, { resolve: resolveRequest, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`timeout waiting for ${method}`));
    }, 120_000).unref();
  });
}

/** Wait until one event matches. */
async function waitFor(predicate, label, timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`timeout waiting for ${label}`);
}

const sessionId = `turn-${Date.now()}`;
try {
  await request('initialize', { protocolVersion: 1 });
  const catalog = await request('catalog', { cwd: workspace });
  check('catalog uses the local smoke route', catalog.models[0]?.id === 'smoke/smoke-model');
  await request('session/open', {
    sessionId,
    cwd: workspace,
    model: 'smoke/smoke-model',
    thinkingOption: 'high',
    systemPrompt: systemPromptMarker,
    mcpServers: {
      echo: {
        type: 'stdio',
        command: process.execPath,
        args: [join(repoRoot, 'test', 'fixtures', 'mcp-echo-server.mjs')],
      },
    },
    persist: true,
  });
  await waitFor((event) => event.type === 'session.ready', 'session.ready');
  await request('session/prompt', {
    sessionId,
    prompt: {
      clientMessageId: 'turn-1',
      delivery: 'auto',
      input: { type: 'message', content: [{ type: 'text', text: 'Run the tool sequence.' }] },
    },
  });
  const result = await waitFor(
    (event) => event.type === 'session.prompt_result' && event.clientMessageId === 'turn-1',
    'prompt_result turn-1',
  );
  check('the turn completes', JSON.stringify(result.result) === JSON.stringify({ type: 'turn', turnId: '1' }), JSON.stringify(result.result));
  check(
    'the turn reaches the completed state',
    events.some((event) => event.type === 'session.turn' && event.state === 'completed'),
  );
  check(
    'assistant text streams as timeline items',
    events.filter((event) => event.type === 'timeline.item' && event.item.type === 'assistant_message').length >= 2,
  );
  const toolItems = events.filter((event) => event.type === 'timeline.item' && event.item.type === 'tool_call');
  check(
    'the MCP tool call is reported with its result',
    toolItems.some((event) => event.item.callId === 'call_echo_1' && event.item.status === 'completed'),
    toolItems.map((event) => `${event.item.callId}:${event.item.status}`).join(','),
  );
  check(
    'the MCP tool result reaches the model',
    toolItems.some((event) => event.item.callId === 'call_echo_1' && String(event.item.output ?? '').includes('echo: hello from the bridge')),
  );
  const questionRequest = await waitFor((event) => event.type === 'question.request', 'question.request');
  check('a native user question is forwarded', questionRequest.questions.length === 1);
  check(
    'the question answer settles the model tool call',
    toolItems.some((event) => event.item.callId === 'call_ask_1' && event.item.status === 'completed'),
  );
  const permissionRequests = events.filter((event) => event.type === 'permission.request');
  check(
    'a native approval request is forwarded to the client',
    permissionRequests.length > 0,
    permissionRequests.map((event) => event.name).join(','),
  );
  const deniedWrite = toolItems.find((event) => event.item.callId === 'call_pwsh_1' && event.item.status === 'failed');
  if (deniedWrite === undefined) {
    console.log('INFO the sandbox allowed the first outside write, so no denial preceded the escalation');
  } else {
    console.log(`PASS the sandbox denied the first outside write: ${String(deniedWrite.item.error ?? '').slice(0, 100)}`);
  }
  check(
    'the approved escalation writes outside the workspace',
    toolItems.some((event) => event.item.callId === 'call_pwsh_2' && event.item.status === 'completed') &&
      existsSync(outsideFile),
    `${outsideFile} exists=${existsSync(outsideFile)}`,
  );
  const modelLogText = readFileSync(modelLog, 'utf8');
  check('the per-session system prompt reaches the model', modelLogText.includes(systemPromptMarker));
  check('the mounted MCP tool schema reaches the model', modelLogText.includes('mcp__echo__echo'));

  // Reload path: the client re-supplies the whole per-session context.
  await request('session/close', { sessionId });
  await waitFor((event) => event.type === 'session.closed', 'session.closed');
  const resumed = await request('session/resume', {
    sessionId,
    persistence: { version: 1, data: { sessionId } },
    cwd: workspace,
    systemPrompt: systemPromptMarker,
    mcpServers: {
      echo: {
        type: 'stdio',
        command: process.execPath,
        args: [join(repoRoot, 'test', 'fixtures', 'mcp-echo-server.mjs')],
      },
    },
    toolPolicy: { preapproved: [{ kind: 'mcp', server: 'echo', tool: 'echo' }] },
    title: 'Resumed smoke session',
    thinkingOption: 'low',
  });
  check(
    'resume advertises the provider-facing capabilities',
    resumed.capabilities.includes('prompt.steer') && resumed.capabilities.includes('permission.tool_policy'),
    resumed.capabilities.join(','),
  );
  check('resume restores the model selection', resumed.config.model === 'smoke/smoke-model', String(resumed.config.model));
  check('resume applies the requested thinking option', resumed.config.thinkingOption === 'low', String(resumed.config.thinkingOption));
  await waitFor(
    (event) => event.type === 'session.opened' && String(event.title ?? '') === 'Resumed smoke session',
    'session.opened after resume',
  );
  await request('session/prompt', {
    sessionId,
    prompt: {
      clientMessageId: 'turn-2',
      delivery: 'steer',
      input: { type: 'message', content: [{ type: 'text', text: 'Continue after the reload.' }] },
    },
  });
  const secondResult = await waitFor(
    (event) => event.type === 'session.prompt_result' && event.clientMessageId === 'turn-2',
    'prompt_result turn-2',
  );
  check('a resumed session runs another turn', secondResult.result.type === 'turn', JSON.stringify(secondResult.result));
  const listedAfterResume = await request('session/list', { cwd: workspace });
  check(
    'session/list keeps the documented shape',
    listedAfterResume.sessions.every(
      (entry) => entry.persistence.version === 1 && typeof entry.persistence.data.sessionId === 'string' && typeof entry.cwd === 'string',
    ),
    `${listedAfterResume.sessions.length} listed`,
  );
  await request('session/close', { sessionId });
  await request('shutdown', {});
  await new Promise((resolveExit) => child.on('exit', resolveExit));
} catch (error) {
  check('full turn flow completed without an exception', false, error instanceof Error ? error.message : String(error));
} finally {
  mock.kill();
  if (!keep && child.exitCode === null) child.kill();
  if (stderr.trim().length > 0) console.log(`bridge stderr:\n${stderr.trim()}`);
  const counts = new Map();
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  console.log(`events observed: ${[...counts].map(([type, count]) => `${type}=${count}`).join(', ')}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('\nfull-turn smoke test passed');
  }
}
