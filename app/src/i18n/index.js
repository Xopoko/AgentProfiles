import languages from '../../electron/languages.json' with { type: 'json' };
import english from './locales/en.json' with { type: 'json' };

export { languages };
export const LANGUAGE_KEY = 'agentprofiles.language';
let active = 'en';
let messages = english;
let plurals = new Intl.PluralRules(active);
const listeners = new Set();

export const locale = () => active;
export const isRTL = () => active === 'ar' || active === 'he';

export function navigationKey(key) {
  if (!isRTL()) return key;
  return key === 'ArrowLeft' ? 'ArrowRight' : key === 'ArrowRight' ? 'ArrowLeft' : key;
}

export function subscribeLanguage(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Values may contain user text, braces or dollar signs. Substitute once, as plain text.
export function t(key, values = {}) {
  const entry = messages[key] ?? english[key];
  if (entry == null) return key;
  const text = typeof entry === 'string' ? entry : entry[plurals.select(values.count)] ?? entry.other;
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : match);
}

let request = 0;
export async function setLanguage(language, { persist = true } = {}) {
  const current = ++request;
  const code = typeof language === 'string' && Object.hasOwn(languages, language) ? language : 'en';
  const catalog = code === 'en' ? english : (await import(`./locales/${code}.json`, { with: { type: 'json' } })).default;
  if (current !== request) return;

  if (persist && typeof window !== 'undefined') {
    if (window.api?.language) await window.api.language.set(code);
    else window.localStorage.setItem(LANGUAGE_KEY, code);
  }
  if (current !== request) return;
  active = code;
  messages = catalog;
  plurals = new Intl.PluralRules(active);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = active;
    document.documentElement.dir = isRTL() ? 'rtl' : 'ltr';
  }
  for (const listener of listeners) listener();
}

export async function initializeLanguage() {
  try {
    const code = window.api?.language ? await window.api.language.get() : window.localStorage.getItem(LANGUAGE_KEY);
    await setLanguage(code, { persist: false });
  } catch {
    // A missing translation file or inaccessible preference must not block startup.
    await setLanguage('en', { persist: false });
  }
}
