/**
 * Native model and mode catalog projection.
 *
 * Every entry is read from a live DSH service: models come from the `llm`
 * registry (plus each exact route's `resolveModelInfo` for reasoning levels),
 * modes come from `permissionPresets`. Nothing is synthesized: a provider whose
 * catalog fails is reported empty instead of invented.
 *
 * @module dsh-paseo-bridge/catalog
 */

import type { Context } from '@deepseek-ai/cordis';
// Type-only imports register the native `Context` augmentations this module reads.
import type {} from '@deepseek-ai/dsh-permission-presets';
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { ModeOption, ModelOption, ThinkingOption } from './protocol.ts';
import { invalidParams } from './protocol.ts';

/** Split one opaque `"<provider>/<model>"` identity. */
export function parseModelId(id: string): { provider: string; model: string } {
  const index = id.indexOf('/');
  if (index <= 0 || index === id.length - 1) {
    throw invalidParams(`model id must be "<provider>/<model>": ${id}`);
  }
  return { provider: id.slice(0, index), model: id.slice(index + 1) };
}

/** Build the opaque identity of one provider/model route. */
export function modelIdOf(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/** Read every selectable model from the live registry, in provider order. */
export async function readModels(ctx: Context, signal?: AbortSignal): Promise<ModelOption[]> {
  const llm = ctx.get('llm');
  if (llm === undefined) return [];
  const models: ModelOption[] = [];
  for (const provider of llm.listProviders()) {
    let entries;
    try {
      entries = await llm.listModels(provider.id);
    } catch {
      // One failing adapter must not hide the rest of the catalog.
      continue;
    }
    for (const model of entries) {
      const thinkingOptions = await readThinkingOptions(ctx, provider.id, model.id, signal);
      models.push({
        id: modelIdOf(provider.id, model.id),
        label: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(thinkingOptions.length === 0 ? {} : { thinkingOptions }),
      });
    }
  }
  return models;
}

/** Read the reasoning levels one exact route declares. */
export async function readThinkingOptions(
  ctx: Context,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<ThinkingOption[]> {
  const llm = ctx.get('llm');
  if (llm === undefined) return [];
  try {
    const info = await llm.resolveModelInfo(provider, model, signal);
    if (info.reasoning === undefined) return [];
    return info.reasoning.efforts.map((effort) => ({
      id: String(effort.id),
      label: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
    }));
  } catch {
    return [];
  }
}

/** Read the deployment's permission presets as bridge modes. */
export function readModes(ctx: Context): ModeOption[] {
  const presets = ctx.get('permissionPresets');
  if (presets === undefined) return [];
  return presets.catalog().options.map((option) => {
    let unattended = false;
    try {
      unattended = presets.resolve(option.value).approval === 'never';
    } catch {
      unattended = false;
    }
    const auto = option.value === 'auto';
    return {
      id: option.value,
      label: auto ? 'Auto review' : option.name,
      ...(auto
        ? { description: 'Experimental: a model reviews each tool call before it runs.' }
        : option.description === undefined
          ? {}
          : { description: option.description }),
      ...(unattended ? { isUnattended: true } : {}),
    };
  });
}

/** Resolve the mode currently selected for one session. */
export function currentMode(ctx: Context, session: Session): string | undefined {
  const presets = ctx.get('permissionPresets');
  if (presets === undefined) return undefined;
  try {
    const current = presets.current(session);
    return current === 'custom' ? undefined : current;
  } catch {
    return undefined;
  }
}

/** Union of every declared thinking option, deduplicated by id. */
export function unionThinkingOptions(models: ModelOption[]): ThinkingOption[] {
  const seen = new Map<string, ThinkingOption>();
  for (const model of models) {
    for (const option of model.thinkingOptions ?? []) {
      if (!seen.has(option.id)) seen.set(option.id, option);
    }
  }
  return [...seen.values()];
}

/** Resolve one requested model id, accepting a bare model id when it is unambiguous. */
export function resolveModelRequest(models: ModelOption[], requested: string): ModelOption {
  const exact = models.find((model) => model.id === requested);
  if (exact !== undefined) return exact;
  const suffix = `/${requested}`;
  const matches = models.filter((model) => model.id.endsWith(suffix));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw invalidParams(
      `model "${requested}" is ambiguous; use one of ${matches.map((model) => model.id).join(', ')}`,
    );
  }
  throw invalidParams(`unknown model: ${requested}`);
}

/** Validate one requested thinking option against a resolved model. */
export function resolveThinkingOption(model: ModelOption, requested: string): ReasoningEffortId {
  const options = model.thinkingOptions ?? [];
  if (!options.some((option) => option.id === requested)) {
    throw invalidParams(`unknown thinking option for ${model.id}: ${requested}`);
  }
  return requested as ReasoningEffortId;
}

/** Validate one requested mode against the live preset catalog. */
export function resolveModeRequest(ctx: Context, requested: string): string {
  const modes = readModes(ctx);
  if (!modes.some((mode) => mode.id === requested)) {
    throw invalidParams(`unknown mode: ${requested}`);
  }
  return requested;
}
