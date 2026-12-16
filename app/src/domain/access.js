import { sameModel } from './catalog.js';

/**
 * A card's own full access (executor.bypassPermissions) next to the shared file access.
 * personal: the card has the permission; active: it changes something now;
 * over: what makes it pointless — 'global' (everyone has it), 'read-only' (shared mode), 'tasks' (the card only reads).
 */
export function cardAccess(executor, sandbox) {
  const personal = executor?.bypassPermissions === true;
  const over = sandbox === 'full-access' ? 'global' : sandbox === 'read-only' ? 'read-only'
    : executor?.tasks === 'read-only' ? 'tasks' : null;
  return { personal, over, active: personal && !over };
}

// The permission was given to one agent, account and model; another one has to be allowed again.
export function dropMovedAccess(executor, before) {
  if (executor.agent !== before.agent || executor.source !== before.source || !sameModel(executor.model, before.model)) {
    delete executor.bypassPermissions;
  }
}
