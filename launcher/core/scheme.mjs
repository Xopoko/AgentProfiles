import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyOrchestrators } from './apply.mjs';
import { accountIdFromCodexAuth, EFFORTS, seedScheme } from './seed.mjs';
import { createContext, isBusy, normPathKey, readJsonFile, retryBusy, writeFileAtomic } from './paths.mjs';
import { MAX_LOCAL, validLimit } from './parallel.mjs';
import { message } from './messages.mjs';

export const SOURCE_KINDS = new Set(['subscription', 'api', 'local']);
export const SANDBOX_MODES = new Set(['workspace-write', 'full-access', 'read-only']);
export const TASK_SCOPES = new Set(['all', 'writers', 'read-only']);
export { EFFORTS };

const KNOWN_TOP_KEYS = new Set(['version', 'disabled', 'sources', 'orchestrators', 'subagents', 'rules']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Protect the current Codex home, its other sign-ins and legacy Main sources.
 * The home stays protected even if its label changes or it is absent from the list.
 * @param {object} scheme
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<{ main: Set<string>, unknown: Set<string> }>}
 */
export async function mainAccountSources(scheme, ctx) {
  const sources = (Array.isArray(scheme?.sources) ? scheme.sources : []).filter(
    (s) => isPlainObject(s) && s.vendor === 'openai' && typeof s.id === 'string',
  );
  const homeOf = (s) => (typeof s.home === 'string' && s.home.trim() ? s.home.trim() : ctx.codexHome);
  const ids = new Map(await Promise.all(sources.map(async (s) => [s.id, await accountIdFromCodexAuth(homeOf(s))])));
  const ownKey = normPathKey(ctx.codexHome, ctx.platform);
  const own = sources.filter(s => normPathKey(homeOf(s), ctx.platform) === ownKey);
  const protectedSources = new Set([...own, ...sources.filter(isMainSource)]);
  const mainIds = new Set([...protectedSources].map(s => ids.get(s.id)).filter(Boolean));
  if (!own.length) {
    const current = await accountIdFromCodexAuth(ctx.codexHome);
    if (current) mainIds.add(current);
  }
  const main = new Set([...protectedSources].map(s => s.id));
  const unknown = new Set();
  for (const s of sources) {
    const id = ids.get(s.id);
    if (!id) unknown.add(s.id);
    else if (mainIds.has(id)) main.add(s.id);
  }
  return { main, unknown };
}

/**
 * Determine whether a source represents the protected `Main` OpenAI account
 * which must never have `resets: true`.
 * @param {Record<string, unknown>} source
 */
export function isMainSource(source) {
  if (typeof source.name === 'string' && source.name.trim().toLowerCase() === 'main') {
    return true;
  }
  if (typeof source.id === 'string') {
    const id = source.id.trim().toLowerCase();
    if (id === 'main') return true;
    if (!source.name && /(?:^|-)main$/.test(id)) return true;
  }
  return false;
}

/**
 * Validate a v2 orchestration scheme. Returns an array of Russian error messages
 * (empty when valid). Unknown keys are allowed and ignored.
 *
 * @param {unknown} scheme
 * @returns {string[]}
 */
export function validateScheme(scheme) {
  if (!isPlainObject(scheme) || scheme.version !== 2) {
    return [message('core.schemeVersion', 'Схема должна быть объектом с version = 2.')];
  }

  /** @type {string[]} */
  const problems = [];
  if (scheme.disabled !== undefined && typeof scheme.disabled !== 'boolean') {
    problems.push(message('core.disabledBoolean', 'Поле disabled должно быть логическим значением.'));
  }
  const sourceIds = new Set();

  // sources
  if (scheme.sources !== undefined) {
    if (!Array.isArray(scheme.sources)) {
      problems.push(message('core.sourcesList', 'Раздел sources должен быть списком.'));
    } else {
      for (const src of scheme.sources) {
        if (!isPlainObject(src) || !isNonEmptyString(src.id)) {
          problems.push(message('core.sourceIdRequired', 'У каждого источника должен быть непустой строковый id.'));
          continue;
        }
        const id = src.id.trim();
        if (sourceIds.has(id)) {
          problems.push(message('core.sourceIdDuplicate', 'Повторяющийся id источника: {id}.', { id }));
        }
        sourceIds.add(id);

        if (src.kind !== undefined && (!isNonEmptyString(src.kind) || !SOURCE_KINDS.has(src.kind))) {
          problems.push(message('core.sourceKindUnknown', 'Неизвестный тип источника (kind) у {id}.', { id }));
        }
        if (src.vendor !== undefined && !isNonEmptyString(src.vendor)) {
          problems.push(message('core.sourceVendorInvalid', 'Некорректный vendor у источника {id}.', { id }));
        }
        if (src.name !== undefined && typeof src.name !== 'string') {
          problems.push(message('core.sourceNameString', 'Имя источника {id} должно быть строкой.', { id }));
        }
        if (src.home !== undefined && (!isNonEmptyString(src.home) || /[;\r\n]/.test(src.home))) {
          problems.push(message('core.sourceHomeInvalid', 'Некорректный путь home у источника {id}.', { id }));
        }
        if (src.url !== undefined && !isNonEmptyString(src.url)) {
          problems.push(message('core.sourceUrlInvalid', 'Некорректный url у источника {id}.', { id }));
        }
        if (src.keyEnv !== undefined && !isNonEmptyString(src.keyEnv)) {
          problems.push(message('core.sourceKeyEnvInvalid', 'Некорректный keyEnv у источника {id}.', { id }));
        }
        if (src.off !== undefined && typeof src.off !== 'boolean') {
          problems.push(message('core.sourceOffBoolean', 'Флаг off у источника {id} должен быть true или false.', { id }));
        }
        if (src.reservePercent !== undefined &&
            (!Number.isInteger(src.reservePercent) || src.reservePercent < 0 || src.reservePercent > 100)) {
          problems.push(message('core.sourceReserveRange', 'Резерв источника {id} должен быть целым числом от 0 до 100.', { id }));
        }
        if (src.resets !== undefined && typeof src.resets !== 'boolean') {
          problems.push(message('core.sourceResetsBoolean', 'Флаг resets у источника {id} должен быть true или false.', { id }));
        }
        if (src.resets === true && isMainSource(src)) {
          problems.push(message('core.sourceMainResets', 'Источник Main нельзя включать в автосброс (resets).'));
        }
      }
    }
  } else {
    problems.push(message('core.sourcesMissing', 'Нет раздела sources.'));
  }

  // orchestrators
  if (scheme.orchestrators !== undefined) {
    if (!Array.isArray(scheme.orchestrators)) {
      problems.push(message('core.orchestratorsList', 'Раздел orchestrators должен быть списком.'));
    } else {
      const orchIds = new Set();
      for (const orch of scheme.orchestrators) {
        if (!isPlainObject(orch) || !isNonEmptyString(orch.id)) {
          problems.push(message('core.primaryIdRequired', 'У каждого Primary Agent должен быть непустой id.'));
          continue;
        }
        const id = orch.id.trim();
        if (orchIds.has(id)) {
          problems.push(message('core.primaryIdDuplicate', 'Повторяющийся id Primary Agent: {id}.', { id }));
        }
        orchIds.add(id);

        if (!isNonEmptyString(orch.agent)) {
          problems.push(message('core.primaryAgentRequired', 'У Primary Agent {id} не задан agent.', { id }));
        }
        if (!isNonEmptyString(orch.source)) {
          problems.push(message('core.primarySourceRequired', 'У Primary Agent {id} не задан source.', { id }));
        } else if (sourceIds.size > 0 && !sourceIds.has(orch.source.trim())) {
          problems.push(message('core.primarySourceUnknown', 'Primary Agent {id} ссылается на неизвестный источник {source}.', { id, source: orch.source }));
        }
        if (orch.off !== undefined && typeof orch.off !== 'boolean') {
          problems.push(message('core.primaryOffBoolean', 'Флаг off у Primary Agent {id} должен быть true или false.', { id }));
        }
        if (orch.models !== undefined) {
          if (!Array.isArray(orch.models)) {
            problems.push(message('core.primaryModelsList', 'Поле models у Primary Agent {id} должно быть списком.', { id }));
          } else {
            for (const entry of orch.models) {
              if (!isPlainObject(entry) || !isNonEmptyString(entry.model)) {
                problems.push(message('core.primaryModelInvalid', 'Некорректная запись модели у Primary Agent {id}.', { id }));
                continue;
              }
              if (entry.effort !== undefined && (!isNonEmptyString(entry.effort) || !EFFORTS.has(entry.effort))) {
                problems.push(message('core.primaryEffortUnknown', 'Неизвестный effort у Primary Agent {id} ({model}).', { id, model: entry.model }));
              }
              if (entry.off !== undefined && typeof entry.off !== 'boolean') {
                problems.push(message('core.primaryModelOffBoolean', 'Флаг off у модели {model} Primary Agent {id} должен быть true или false.', { model: entry.model, id }));
              }
            }
          }
        }
      }
    }
  }

  // subagents
  if (scheme.subagents !== undefined) {
    if (!isPlainObject(scheme.subagents)) {
      problems.push(message('core.subagentsObject', 'Раздел subagents должен быть объектом.'));
    } else {
      const sub = scheme.subagents;
      if (sub.workspaceWriters !== undefined && typeof sub.workspaceWriters !== 'boolean') {
        problems.push(message('core.workspaceWritersBoolean', 'subagents.workspaceWriters должен быть true или false.'));
      }
      if (sub.economy !== undefined && typeof sub.economy !== 'boolean') {
        problems.push(message('core.economyBoolean', 'subagents.economy должен быть true или false.'));
      }
      if (sub.feedback !== undefined && typeof sub.feedback !== 'boolean') {
        problems.push(message('core.feedbackBoolean', 'subagents.feedback должен быть true или false.'));
      }
      if (sub.localLimit !== undefined && !validLimit(sub.localLimit, MAX_LOCAL)) {
        problems.push(message('core.localLimitRange', 'Лимит локальных субагентов должен быть целым числом от 1 до 32.'));
      }
      if (sub.modelLimits !== undefined && (!isPlainObject(sub.modelLimits) ||
        Object.entries(sub.modelLimits).some(([model, limit]) => !isNonEmptyString(model) || !validLimit(limit)))) {
        problems.push(message('core.modelLimitRange', 'Лимит субагентов для каждой модели должен быть целым числом от 1 до 64.'));
      }
      if ([sub.autoStartLocal, sub.autoStartQwen4, sub.autoStartCyberfrost].some(value => value !== undefined && typeof value !== 'boolean')) {
        problems.push(message('core.autoStartBoolean', 'Флаг автозапуска локальной модели должен быть логическим значением.'));
      }
      if (sub.enabled !== undefined && typeof sub.enabled !== 'boolean') {
        problems.push(message('core.subagentsEnabledBoolean', 'subagents.enabled должен быть true или false.'));
      }
      if (sub.sandbox !== undefined && (!isNonEmptyString(sub.sandbox) || !SANDBOX_MODES.has(sub.sandbox))) {
        problems.push(message('core.sandboxUnknown', 'Неизвестный режим доступа subagents.sandbox.'));
      }
      if (sub.levels !== undefined) {
        if (!Array.isArray(sub.levels)) {
          problems.push(message('core.levelsList', 'subagents.levels должен быть списком.'));
        } else {
          const levelIds = new Set();
          const execIds = new Set();
          for (const level of sub.levels) {
            if (!isPlainObject(level) || !isNonEmptyString(level.id)) {
              problems.push(message('core.levelIdRequired', 'У каждого уровня в subagents.levels должен быть непустой id.'));
              continue;
            }
            const lid = level.id.trim();
            if (levelIds.has(lid)) {
              problems.push(message('core.levelIdDuplicate', 'Повторяющийся id уровня: {id}.', { id: lid }));
            }
            levelIds.add(lid);

            if (!Array.isArray(level.executors)) {
              problems.push(message('core.levelExecutorsList', 'Поле executors у уровня {id} должно быть списком.', { id: lid }));
              continue;
            }
            for (const exec of level.executors) {
              if (!isPlainObject(exec) || !isNonEmptyString(exec.id)) {
                problems.push(message('core.executorIdRequired', 'У каждого исполнителя на уровне {level} должен быть непустой id.', { level: lid }));
                continue;
              }
              const eid = exec.id.trim();
              if (execIds.has(eid)) {
                problems.push(message('core.executorIdDuplicate', 'Повторяющийся id исполнителя: {id}.', { id: eid }));
              }
              execIds.add(eid);

              if (!isNonEmptyString(exec.agent)) {
                problems.push(message('core.executorAgentRequired', 'У исполнителя {id} не задан agent.', { id: eid }));
              }
              if (!isNonEmptyString(exec.source)) {
                problems.push(message('core.executorSourceRequired', 'У исполнителя {id} не задан source.', { id: eid }));
              } else if (sourceIds.size > 0 && !sourceIds.has(exec.source.trim())) {
                problems.push(message('core.executorSourceUnknown', 'Исполнитель {id} ссылается на неизвестный источник {source}.', { id: eid, source: exec.source }));
              }
              if (!isNonEmptyString(exec.model)) {
                problems.push(message('core.executorModelRequired', 'У исполнителя {id} не задана модель (model).', { id: eid }));
              }
              if (exec.effort !== undefined && (!isNonEmptyString(exec.effort) || !EFFORTS.has(exec.effort))) {
                problems.push(message('core.executorEffortUnknown', 'Неизвестный effort у исполнителя {id}.', { id: eid }));
              }
              if (exec.tasks !== undefined && (!isNonEmptyString(exec.tasks) || !TASK_SCOPES.has(exec.tasks))) {
                problems.push(message('core.executorTasksUnknown', 'Неизвестный фильтр задач (tasks) у исполнителя {id}.', { id: eid }));
              }
              if (exec.models !== undefined) {
                if (!Array.isArray(exec.models) || !exec.models.every(isNonEmptyString)) {
                  problems.push(message('core.executorModelsList', 'Поле models у исполнителя {id} должно быть списком непустых строк.', { id: eid }));
                }
              }
              if (exec.bypassPermissions !== undefined && typeof exec.bypassPermissions !== 'boolean') {
                problems.push(message('core.executorBypassBoolean', 'Флаг bypassPermissions у исполнителя {id} должен быть true или false.', { id: eid }));
              }
              if (exec.clean !== undefined && typeof exec.clean !== 'boolean') {
                problems.push(message('core.executorCleanBoolean', 'Флаг clean у исполнителя {id} должен быть true или false.', { id: eid }));
              }
              if (exec.off !== undefined && typeof exec.off !== 'boolean') {
                problems.push(message('core.executorOffBoolean', 'Флаг off у исполнителя {id} должен быть true или false.', { id: eid }));
              }
            }
          }
        }
      }
    }
  }

  // rules
  if (scheme.rules !== undefined) {
    if (!isPlainObject(scheme.rules)) {
      problems.push(message('core.rulesObject', 'Раздел rules должен быть объектом.'));
    } else {
      if (scheme.rules.guide !== undefined && typeof scheme.rules.guide !== 'string') {
        problems.push(message('core.guideString', 'rules.guide должен быть строкой.'));
      }
      for (const key of ['selection', 'savedSelection']) {
        const selection = scheme.rules[key];
        if (selection === undefined) continue;
        if (!isPlainObject(selection) || !['lead', 'smart', 'priority', 'local'].includes(selection.mode) ||
            !Array.isArray(selection.models) ||
            (selection.useNotes !== undefined && typeof selection.useNotes !== 'boolean') ||
            (selection.fallback !== undefined && !isNonEmptyString(selection.fallback))) {
          problems.push(message('core.selectionInvalid', 'Проверьте режим выбора, список моделей и модель по умолчанию в rules.{key}.', { key }));
        } else {
          const seen = new Set();
          for (const profile of selection.models) {
            if (!isPlainObject(profile) || !isNonEmptyString(profile.model) || seen.has(profile.model.trim())) {
              problems.push(message('core.selectionModelUnique', 'У каждого профиля в rules.{key}.models должен быть уникальный идентификатор модели.', { key }));
              continue;
            }
            seen.add(profile.model.trim());
            const { tags = [], strong = '', avoid = '' } = profile;
            if (!Array.isArray(tags) || tags.length > 32 ||
                !tags.every((tag) => isNonEmptyString(tag) && tag.length <= 64 && !/[\r\n]/.test(tag))) {
              problems.push(message('core.modelTagsLimit', 'У {model} допустимо до 32 непустых тегов по 64 символа.', { model: profile.model }));
            }
            if (![strong, avoid].every((v) => typeof v === 'string' && v.length <= 2000)) {
              problems.push(message('core.modelNotesLimit', 'У {model} допустимо до 2000 символов в каждой заметке.', { model: profile.model }));
            }
          }
        }
      }
      if (scheme.rules.models !== undefined) {
        if (!Array.isArray(scheme.rules.models)) {
          problems.push(message('core.ruleModelsList', 'rules.models должен быть списком.'));
        } else {
          for (const rule of scheme.rules.models) {
            if (!isPlainObject(rule) || !isNonEmptyString(rule.model)) {
              problems.push(message('core.ruleModelRequired', 'Каждое правило в rules.models должно содержать непустую строку model.'));
              continue;
            }
            if (rule.effort !== undefined && (!isNonEmptyString(rule.effort) || !EFFORTS.has(rule.effort))) {
              problems.push(message('core.ruleEffortUnknown', 'Неизвестный effort в правиле для модели {model}.', { model: rule.model }));
            }
            if (rule.when !== undefined && typeof rule.when !== 'string') {
              problems.push(message('core.ruleWhenString', 'Поле when в правиле для модели {model} должно быть строкой.', { model: rule.model }));
            }
          }
        }
      }
    }
  }

  return problems;
}

/**
 * Compute SHA-1 etag for file text, or 'none' if absent.
 * @param {string | null | undefined} text
 */
export function etagOf(text) {
  if (text === null || text === undefined) return 'none';
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

async function readIfPresent(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Parse scheme.json text. `readOnlyReason` marks a file an ordinary save must not replace:
 * not a JSON object, or using an unsupported version.
 * @param {string} text
 */
function parseSchemeText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    const line = Number(/line (\d+)/.exec(err.message)?.[1]);
    const problem = { message: message('core.settingsJson', 'Ошибка JSON в файле настроек.'), ...(line && { line }) };
    return { readOnlyReason: 'unreadable', problems: [problem] };
  }
  if (!isPlainObject(parsed)) {
    return { readOnlyReason: 'unreadable', problems: [{ message: message('core.settingsObject', 'В файле настроек нужен объект JSON.') }] };
  }
  if (typeof parsed.version === 'number' && parsed.version > 2) {
    return { parsed, readOnlyReason: 'newer-version', problems: [message('core.settingsNewer', 'Схема версии {version} создана более новой версией приложения.', { version: parsed.version })] };
  }
  if (parsed.version !== 2) {
    return { parsed, readOnlyReason: 'unknown-version', problems: validateScheme(parsed) };
  }
  return { parsed, problems: validateScheme(parsed) };
}

/**
 * Drop null and other non-object entries from the scheme's lists of objects (and
 * non-strings from lists of strings), so the window never meets a broken card.
 * @param {Record<string, any>} scheme
 * @param {string[]} problems
 */
function dropBrokenEntries(scheme, problems) {
  const listOf = (value) => (Array.isArray(value) ? value : []);
  const clean = (owner, key, label, keep = isPlainObject) => {
    if (!isPlainObject(owner) || !Array.isArray(owner[key])) return;
    const kept = owner[key].filter(keep);
    if (kept.length === owner[key].length) return;
    owner[key] = kept;
    problems.push(message('core.entriesRemoved', 'Убраны пустые или некорректные записи в {label}.', { label }));
  };
  const isString = (value) => typeof value === 'string';
  clean(scheme, 'sources', 'sources');
  clean(scheme, 'orchestrators', 'orchestrators');
  for (const orch of listOf(scheme.orchestrators)) clean(orch, 'models', `orchestrators.${orch.id}.models`);
  clean(scheme.subagents, 'levels', 'subagents.levels');
  for (const level of listOf(scheme.subagents?.levels)) {
    clean(level, 'executors', `subagents.levels.${level.id}.executors`);
    for (const exec of listOf(level.executors)) clean(exec, 'models', message('core.labelExecutorModels', 'models исполнителя {id}', { id: exec.id }), isString);
  }
  for (const key of ['selection', 'savedSelection']) {
    clean(scheme.rules?.[key], 'models', `rules.${key}.models`);
    for (const profile of listOf(scheme.rules?.[key]?.models)) clean(profile, 'tags', message('core.labelModelTags', 'тегах {model}', { model: profile.model }), isString);
  }
  clean(scheme.rules, 'models', 'rules.models');
  return scheme;
}

async function schemeFromText(text, ctx) {
  const etag = etagOf(text);
  const { parsed, readOnlyReason, problems } = parseSchemeText(text);
  if (readOnlyReason) {
    return { scheme: await seedScheme(ctx), source: 'seed', problems, etag, readOnlyReason };
  }
  return { scheme: dropBrokenEntries(parsed, problems), source: 'file', problems, etag };
}

/**
 * Load scheme from ~/.orchestration/scheme.json, or seed from current settings
 * when the file does not exist. A file that is not JSON or comes from a newer version
 * also falls back to the seed, with `readOnlyReason` so the window does not save over it.
 *
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @returns {Promise<{ scheme: object, source: 'file' | 'seed', problems: (string | { message: string, line?: number })[], etag: string, readOnlyReason?: 'unreadable' | 'newer-version' | 'unknown-version' }>}
 */
export async function loadScheme(envOpts) {
  const ctx = createContext(envOpts);
  const text = await readIfPresent(ctx.schemePath);
  if (text === null) {
    return {
      scheme: await seedScheme(ctx),
      source: 'seed',
      problems: [],
      etag: 'none',
    };
  }
  return schemeFromText(text, ctx);
}

const SCHEME_CHANGED = Symbol('scheme changed');

async function conflictResult(ctx) {
  return {
    status: 409,
    error: message('core.schemeChanged', 'Файл схемы изменился снаружи. Загружена актуальная версия.'),
    ...(await loadScheme(ctx)),
  };
}

async function backupScheme(ctx) {
  const d = new Date(ctx.now());
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  for (let i = 0; ; i++) {
    const name = `scheme.broken-${stamp}${i ? '-' + i : ''}.json`;
    const backup = path.join(path.dirname(ctx.schemePath), name);
    try {
      await fs.copyFile(ctx.schemePath, backup, fs.constants.COPYFILE_EXCL);
      return backup;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

const APPLY_AGENTS = ['claude-code', 'codex'];

// The scheme each agent's settings were last applied from: the one kept after a failed
// apply while it is pending, otherwise the scheme on disk.
async function appliedBaselines(ctx, currentText) {
  const pending = await readJsonFile(ctx.applyPendingPath);
  let disk;
  const byAgent = {};
  for (const agent of APPLY_AGENTS) {
    const kept = pending?.byAgent?.[agent];
    if (isPlainObject(kept)) byAgent[agent] = kept;
    else {
      disk ??= currentText === null ? (await loadScheme(ctx)).scheme : (await schemeFromText(currentText, ctx)).scheme;
      byAgent[agent] = disk;
    }
  }
  return byAgent;
}

/**
 * Validate, check optimistic concurrency etag, preserve unknown keys, write
 * scheme.json atomically, and apply orchestrator settings.
 *
 * Saves are serialized by `scheme.json.lock`, and the etag is checked again right
 * before the rename. A file that is not JSON or comes from a newer version is
 * replaced only with `opts.force`. When applying fails after the write, the answer is
 * still 200 with `applyError`, and the next save applies each agent against the scheme
 * it was last applied from.
 *
 * @param {unknown} scheme
 * @param {string} etag
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ status: 200 | 400 | 409 | 423, [key: string]: unknown }>}
 */
export async function saveScheme(scheme, etag, envOpts, opts = {}) {
  const ctx = createContext(envOpts);
  const problems = validateScheme(scheme);
  if (problems.length === 0) {
    const { main, unknown } = await mainAccountSources(scheme, ctx);
    for (const s of scheme.sources.filter((src) => src.resets === true && !src.off)) {
      if (main.has(s.id) && !isMainSource(s)) problems.push(message('core.resetsMainAccount', 'Источник «{name}» использует основной аккаунт: ресеты для него запрещены.', { name: s.name ?? s.id }));
      else if (s.vendor === 'openai' && unknown.has(s.id)) problems.push(message('core.resetsAccountUnknown', 'Не удалось узнать аккаунт источника «{name}»: ресеты для него нельзя включить.', { name: s.name ?? s.id }));
    }
  }
  if (problems.length > 0) {
    return {
      status: 400,
      problems,
      error: problems.join(' '),
    };
  }

  return withLock(ctx.schemeLockPath, ctx, async () => {
    const currentText = await readIfPresent(ctx.schemePath);
    if (etag !== etagOf(currentText)) return conflictResult(ctx);

    const disk = currentText === null ? null : parseSchemeText(currentText);
    if (disk?.readOnlyReason && opts?.force !== true) {
      return {
        status: 423,
        error: disk.readOnlyReason === 'newer-version'
          ? message('core.saveNewer', 'Схема создана более новой версией приложения. Обычное сохранение её не заменит.')
          : disk.readOnlyReason === 'unknown-version'
            ? message('core.saveUnknownVersion', 'Неизвестная версия настроек. Сохранение отключено.')
            : message('core.saveUnreadable', 'Файл схемы повреждён. Обычное сохранение его не заменит.'),
        readOnlyReason: disk.readOnlyReason,
      };
    }

    // Preserve any unknown top-level keys from the existing file while keeping all
    // unknown keys already present on the incoming scheme object and its children.
    const preservedUnknowns = Object.create(null);
    if (isPlainObject(disk?.parsed)) {
      for (const [key, value] of Object.entries(disk.parsed)) {
        if (!KNOWN_TOP_KEYS.has(key) && !Object.hasOwn(scheme, key)) {
          preservedUnknowns[key] = value;
        }
      }
    }

    const baselines = await appliedBaselines(ctx, currentText);
    const merged = { ...preservedUnknowns, ...scheme };
    const serialized = JSON.stringify(merged, null, 2) + '\n';
    const backup = opts?.force === true && currentText !== null ? await backupScheme(ctx) : null;
    try {
      await writeFileAtomic(ctx.schemePath, serialized, {
        beforeRename: async () => {
          if (etagOf(await readIfPresent(ctx.schemePath)) !== etag) throw SCHEME_CHANGED;
        },
      });
    } catch (err) {
      if (err === SCHEME_CHANGED) return conflictResult(ctx);
      throw err;
    }

    const saved = JSON.parse(serialized);
    const result = { status: 200, scheme: saved, etag: etagOf(serialized), problems: [], source: 'file' };
    if (backup) result.backup = backup;
    try {
      result.applied = await applyOrchestrators(saved, ctx, { byAgent: baselines });
      await fs.rm(ctx.applyPendingPath, { force: true });
    } catch (err) {
      // An agent that applied now matches `saved`; the others keep their last applied scheme.
      const byAgent = { ...baselines };
      for (const agent of err?.appliedAgents ?? []) byAgent[agent] = saved;
      await writeFileAtomic(ctx.applyPendingPath, JSON.stringify({ byAgent }, null, 2) + '\n').catch(() => {});
      result.applied = { changed: Array.isArray(err?.changed) ? err.changed : [] };
      result.applyError = `Схема сохранена, но настройки агентов не применены: ${err?.message ?? err}`;
    }
    return result;
  });
}

const LOCK_STALE_MS = 10_000;

/**
 * Run `fn` under an exclusive lockfile. Locks older than 10 seconds are treated as
 * abandoned and removed.
 * @template T
 * @param {string} lockPath
 * @param {ReturnType<typeof createContext>} ctx
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withLock(lockPath, ctx, fn) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  const token = `${process.pid}\n${ctx.now()}\n${crypto.randomUUID()}\n`;
  const deadline = Date.now() + 12_000;
  let handle;
  while (!handle) {
    try {
      handle = await fs.open(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST' && !isBusy(err)) throw err;
      if (Date.now() >= deadline) throw new Error(message('core.lockTimeout', 'Timed out waiting for lock {path}', { path: lockPath }));
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          // All contenders for this generation use the same claim before rechecking it.
          const claim = `${lockPath}.${st.ino}.${st.mtimeMs}.claim`;
          try {
            await fs.mkdir(claim);
          } catch (err) {
            // Recover an empty claim left by a crash before the rename.
            if (err.code === 'EEXIST' && Date.now() - (await fs.stat(claim)).mtimeMs > LOCK_STALE_MS) {
              await fs.rmdir(claim);
            }
            throw err;
          }
          try {
            const current = await fs.stat(lockPath);
            if (current.ino === st.ino && current.mtimeMs === st.mtimeMs) {
              await fs.rename(lockPath, path.join(claim, 'stale'));
              await retryBusy(() => fs.unlink(path.join(claim, 'stale')));
            }
          } finally {
            await fs.rmdir(claim);
          }
        }
      } catch (err) {
        if (!['ENOENT', 'EEXIST'].includes(err.code) && !isBusy(err)) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  let heartbeat;
  try {
    await handle.writeFile(token);
    heartbeat = setInterval(() => {
      const now = new Date();
      handle.utimes(now, now).catch(() => {});
    }, LOCK_STALE_MS / 4);
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await handle.close();
    await retryBusy(async () => {
      try {
        if (await fs.readFile(lockPath, 'utf8') === token) await fs.unlink(lockPath);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    });
  }
}

/**
 * Read ~/.orchestration/usage.json, returning `{ sources: {}, models: {} }` when absent.
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function readUsage(envOpts) {
  const ctx = createContext(envOpts);
  const data = await readJsonFile(ctx.usagePath);
  return {
    sources: isPlainObject(data?.sources) ? data.sources : {},
    models: isPlainObject(data?.models) ? data.models : {},
  };
}

/**
 * Update ~/.orchestration/usage.json under an exclusive lockfile (`usage.json.lock`).
 * Locks older than 10 seconds are treated as abandoned and removed.
 *
 * @param {(usage: { sources: Record<string, any>, models: Record<string, any> }) => unknown} updater
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function updateUsage(updater, envOpts) {
  const ctx = createContext(envOpts);
  return withLock(ctx.usageLockPath, ctx, async () => {
    const text = await readIfPresent(ctx.usagePath);
    const data = text === null ? {} : JSON.parse(text.replace(/^\uFEFF/, ''));
    const current = { sources: {}, models: {}, ...data };
    if (!isPlainObject(data) || !isPlainObject(current.sources) || !isPlainObject(current.models)) {
      throw new Error(message('core.usageFormat', 'Неверный формат usage.json.'));
    }
    const before = JSON.stringify(current);
    const next = (await updater(current)) ?? current;
    const output = { ...current, ...next };
    if (!isPlainObject(output.sources) || !isPlainObject(output.models)) throw new Error(message('core.usageMarks', 'Неверные отметки лимитов.'));
    if (JSON.stringify(output) !== before) {
      await writeFileAtomic(ctx.usagePath, JSON.stringify(output, null, 2) + '\n', {
        beforeRename: async () => {
          if (await readIfPresent(ctx.usagePath) !== text) throw new Error(message('core.usageChanged', 'Файл usage.json изменился во время записи.'));
        },
      });
    }
    return output;
  });
}

/**
 * Drop a source's exhaustion mark once live limits show it lifted. Only the mark that was
 * seen is removed: a newer one written meanwhile by another process stays.
 *
 * @param {string} sourceId
 * @param {number} untilMs
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function clearExhaustion(sourceId, untilMs, envOpts) {
  await updateUsage((usage) => {
    const entry = usage.sources[sourceId];
    if (typeof entry === 'number' && entry === untilMs) delete usage.sources[sourceId];
    if (!isPlainObject(entry) || entry.exhaustedUntil !== untilMs) return usage;
    const { exhaustedUntil: _dropped, estimated: _estimated, ...rest } = entry;
    if (Object.keys(rest).length) usage.sources[sourceId] = rest;
    else delete usage.sources[sourceId];
    return usage;
  }, envOpts);
}
