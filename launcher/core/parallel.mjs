// Shared by the renderer and launcher. null denotes the single local machine.
export const MAX_PARALLEL = 64;
export const MAX_LOCAL = 32;
export const DEFAULT_PARALLEL = 32;

export function isLocalSource(source) {
  return source?.vendor === 'strata' || source?.kind === 'local';
}

export function parallelKey(model, resolveAlias) {
  const id = resolveAlias((model || 'auto').trim().replace(/\[1m\]$/i, '')).toLowerCase();
  // Antigravity embeds the per-turn effort in its model ID.
  return id.replace(/^(gemini-[a-z0-9.-]+)-(low|medium|high|xhigh)$/, '$1');
}

export function validLimit(value, max = MAX_PARALLEL) {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

export function parallelLimit(subagents, key) {
  if (key === null) return validLimit(subagents?.localLimit, MAX_LOCAL) ? subagents.localLimit : 2;
  const value = subagents?.modelLimits?.[key];
  return validLimit(value) ? value : DEFAULT_PARALLEL;
}

// Existing installations may still use one of the model-specific keys.
export function localStartEnabled(scheme) {
  const sub = scheme?.subagents;
  return (sub?.autoStartLocal ?? sub?.autoStartQwen4 ?? sub?.autoStartCyberfrost) === true;
}
