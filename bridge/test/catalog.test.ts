/** Catalog, MCP declaration, and session-scope helper tests over fake services. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import {
  modelIdOf,
  parseModelId,
  readModes,
  readModels,
  readThinkingOptions,
  resolveModeRequest,
  resolveModelRequest,
  resolveThinkingOption,
  unionThinkingOptions,
} from '../src/catalog.ts';
import { normalizeServerName, preapprovedToolNames, resolveMcpConfig } from '../src/mcp.ts';

/** Minimal Context stand-in exposing only the services a test needs. */
function fakeContext(services: Record<string, unknown>): Context {
  return {
    get: (key: string) => services[key],
  } as unknown as Context;
}

const fakeLlm = {
  listProviders: () => [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
  ],
  listModels: async (provider: string) =>
    provider === 'alpha'
      ? [{ provider: 'alpha', id: 'quick', name: 'Quick', description: 'fast' }]
      : [{ provider: 'beta', id: 'deep', name: 'Deep' }],
  resolveModelInfo: async (provider: string, model: string) =>
    model === 'deep'
      ? { provider, id: model, name: 'Deep', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
      : { provider, id: model, name: 'Quick' },
};

test('model identities round-trip through the opaque id', () => {
  assert.equal(modelIdOf('alpha', 'quick'), 'alpha/quick');
  assert.deepEqual(parseModelId('alpha/quick'), { provider: 'alpha', model: 'quick' });
  assert.deepEqual(parseModelId('alpha/vendor/quick'), { provider: 'alpha', model: 'vendor/quick' });
  assert.throws(() => parseModelId('alpha'), /must be "<provider>\/<model>"/);
});

test('readModels walks every provider and attaches declared reasoning levels', async () => {
  const models = await readModels(fakeContext({ llm: fakeLlm }));
  assert.deepEqual(models.map((model) => model.id), ['alpha/quick', 'beta/deep']);
  assert.equal(models[0]!.thinkingOptions, undefined);
  assert.deepEqual(models[1]!.thinkingOptions, [
    { id: 'low', label: 'Low' },
    { id: 'high', label: 'High' },
  ]);
});

test('readModels tolerates one failing provider', async () => {
  const models = await readModels(
    fakeContext({
      llm: {
        listProviders: () => [{ id: 'alpha', name: 'Alpha' }, { id: 'broken', name: 'Broken' }],
        listModels: async (provider: string) => {
          if (provider === 'broken') throw new Error('adapter offline');
          return [{ provider, id: 'quick', name: 'Quick' }];
        },
        resolveModelInfo: async (provider: string, model: string) => ({ provider, id: model, name: 'Quick' }),
      },
    }),
  );
  assert.deepEqual(models.map((model) => model.id), ['alpha/quick']);
});

test('readThinkingOptions is empty for an unknown route', async () => {
  assert.deepEqual(await readThinkingOptions(fakeContext({ llm: fakeLlm }), 'alpha', 'missing'), []);
  assert.deepEqual(await readThinkingOptions(fakeContext({}), 'alpha', 'quick'), []);
});

test('unionThinkingOptions deduplicates by id', () => {
  assert.deepEqual(
    unionThinkingOptions([
      { id: 'a', label: 'A', thinkingOptions: [{ id: 'low', label: 'Low' }] },
      { id: 'b', label: 'B', thinkingOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
    ]),
    [
      { id: 'low', label: 'Low' },
      { id: 'high', label: 'High' },
    ],
  );
});

test('resolveModelRequest accepts a unique bare model id and rejects ambiguity', async () => {
  const models = await readModels(fakeContext({ llm: fakeLlm }));
  assert.equal(resolveModelRequest(models, 'alpha/quick').id, 'alpha/quick');
  assert.equal(resolveModelRequest(models, 'quick').id, 'alpha/quick');
  assert.throws(() => resolveModelRequest(models, 'nope'), /unknown model/);
  const ambiguous = [
    { id: 'a/shared', label: 'A' },
    { id: 'b/shared', label: 'B' },
  ];
  assert.throws(() => resolveModelRequest(ambiguous, 'shared'), /ambiguous/);
});

test('resolveThinkingOption validates against the exact model', () => {
  const model = { id: 'beta/deep', label: 'Deep', thinkingOptions: [{ id: 'high', label: 'High' }] };
  assert.equal(resolveThinkingOption(model, 'high'), 'high');
  assert.throws(() => resolveThinkingOption(model, 'low'), /unknown thinking option/);
});

test('modes come from the native permission presets', () => {
  const ctx = fakeContext({
    permissionPresets: {
      catalog: () => ({
        options: [
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access', description: 'no prompts' },
          { value: 'auto', name: 'Auto' },
        ],
        defaultOptions: [],
        defaultPreset: 'workspace-write',
      }),
      resolve: (name: string) => ({
        sandbox: 'workspace-write',
        approval: name === 'danger-full-access' ? 'never' : 'ask',
      }),
      names: ['workspace-write'],
      defaultPreset: 'workspace-write',
    },
  });
  assert.deepEqual(readModes(ctx), [
    { id: 'workspace-write', label: 'Workspace write' },
    { id: 'danger-full-access', label: 'Full access', description: 'no prompts', isUnattended: true },
    {
      id: 'auto',
      label: 'Auto review',
      description: 'Experimental: a model reviews each tool call before it runs.',
    },
  ]);
  assert.equal(resolveModeRequest(ctx, 'workspace-write'), 'workspace-write');
  assert.throws(() => resolveModeRequest(ctx, 'nope'), /unknown mode/);
  assert.deepEqual(readModes(fakeContext({})), []);
});

test('MCP server names normalize into the native 32-character namespace', () => {
  assert.equal(normalizeServerName('echo'), 'echo');
  assert.equal(normalizeServerName('paseo_host-tools'), 'paseo_host-tools');
  const long = normalizeServerName('a very long server name with spaces and symbols!');
  assert.ok(long.length <= 32, long);
  assert.match(long, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(long, normalizeServerName('a very long server name with spaces and symbols?'));
  assert.throws(() => normalizeServerName('   '), /invalid server name/);
});

test('MCP declarations translate into native client configs', () => {
  const stdio = resolveMcpConfig('echo', { type: 'stdio', command: 'node', args: ['x.mjs'], env: { A: 'b' } }, '/workspace');
  // The native schema supplies its own defaults, so only the declared fields are asserted.
  assert.equal(stdio.transport, 'stdio');
  assert.equal(stdio.serverName, 'echo');
  assert.equal(stdio.command, 'node');
  assert.deepEqual(stdio.args, ['x.mjs']);
  assert.deepEqual(stdio.env, { A: 'b' });
  assert.equal(stdio.cwd, '/workspace');
  assert.equal(stdio.failOnStartupError, true);
  const http = resolveMcpConfig('remote', { type: 'http', url: 'https://example.test/mcp' }, '/workspace');
  assert.equal(http.transport, 'streamable-http');
  assert.equal(http.serverName, 'remote');
  assert.equal(http.url, 'https://example.test/mcp');
  assert.deepEqual(http.headers, {});
  assert.equal(http.failOnStartupError, true);
  assert.throws(() => resolveMcpConfig('bad', { type: 'http', url: 'ftp://example.test' }, '/workspace'), /absolute HTTP\(S\) URL/);
});

test('preapproved MCP tools expand to public tool names', () => {
  assert.deepEqual(preapprovedToolNames(undefined), []);
  assert.deepEqual(preapprovedToolNames({ preapproved: [{ kind: 'mcp', server: 'echo', tool: 'echo' }] }), [
    { toolName: 'mcp__echo__echo' },
  ]);
});
