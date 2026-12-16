/** @type {Record<string, string> | null} */
let appMessages = null;

/**
 * Replace the built-in texts with localized ones, keyed like the calls below.
 * Only the desktop app calls this. Without it every message keeps its inline fallback.
 * @param {Record<string, string> | null} [messages]
 */
export function setAppMessages(messages) {
  appMessages = messages ?? null;
}

/**
 * The localized text for `key`, or `fallback`, with each known `{name}` filled in.
 * Values are inserted as they are: braces and `$` inside them are never expanded.
 * @param {string} key
 * @param {string} fallback
 * @param {Record<string, unknown>} [values]
 * @returns {string}
 */
export function message(key, fallback, values = {}) {
  const localized = appMessages && Object.hasOwn(appMessages, key) ? appMessages[key] : undefined;
  const template = typeof localized === 'string' ? localized : fallback;
  return template.replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(values, name) ? String(values[name]) : match));
}
