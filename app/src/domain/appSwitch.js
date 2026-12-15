// The global switch of AgentProfiles: `disabled: true` at the top of the scheme turns the
// whole app off for the agents. It is not `subagents.enabled`, which only stops the queue.
// Switching off keeps the queue, accounts and rules as they are.

export const appEnabled = (scheme) => scheme?.disabled !== true;

// An enabled scheme carries no key at all, the same as a file written before the switch.
export function setAppEnabled(draft, enabled) {
  if (enabled) delete draft.disabled;
  else draft.disabled = true;
  return draft;
}

export const APP_OFF_TOAST = 'AgentProfiles выключен';
export const APP_ON_TOAST = 'AgentProfiles включён. Уже открытым сессиям агентов может понадобиться перезапуск.';
export const APP_OFF_ROUTE = 'Очередь приостановлена';
