import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, ChevronRight, GripVertical, Minus,
  Plus, Search, Settings2, SquareTerminal, WandSparkles, Workflow, X,
} from 'lucide-react';
import {
  TASK_SCOPES, agentLabel, inferModelVendor, modelEfforts, modelLabel,
} from '../domain/catalog.js';
import { formatShortDateTime, formatTimeHM } from '../domain/format.js';
import { suggestedTags } from '../domain/selection.js';
import { AccountBalance } from './AccountBalance.jsx';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import './ModelsView.css';

const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const MAX_NOTE_LENGTH = 2000;
const VENDOR_NAMES = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  github: 'GitHub',
  openrouter: 'OpenRouter',
  local: 'Локальная модель',
};
const scopeLabel = { all: 'Как в проекте', writers: 'Только задачи с правками', 'read-only': 'Только чтение' };

function searchKey(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g, 'е');
}

function distinct(values) {
  return [...new Set(values)];
}

function modelRows(profiles, catalog, selectedId) {
  const rows = new Map(profiles.map(profile => [profile.model, profile]));
  for (const model of catalog?.models || []) {
    if (!model.hidden && !rows.has(model.id)) {
      rows.set(model.id, { model: model.id, executors: [], tags: [], enabled: false });
    }
  }
  if (selectedId && !rows.has(selectedId)) {
    rows.set(selectedId, { model: selectedId, executors: [], tags: [], enabled: false });
  }
  return [...rows.values()];
}

function agentsForModel(profile, catalog) {
  if (profile.executors.length) return distinct(profile.executors.map(item => item.agent));
  return catalog?.models?.find(item => item.id === profile.model)?.agents || [];
}

function ModelCatalog({ rows, currentId, catalog, onPick, onAdd, onAuto }) {
  const [query, setQuery] = useState('');
  const search = searchKey(query.trim());
  const onScheme = rows.filter(profile => profile.executors.length > 0);
  const inCatalog = rows.filter(profile => profile.executors.length === 0);
  const items = (group) => group.map(profile => {
    const id = profile.model;
    const name = modelLabel(id, catalog);
    const agentIds = agentsForModel(profile, catalog);
    const agents = agentIds.map(agent => agentLabel(agent, catalog)).join(' · ');
    const provider = VENDOR_NAMES[inferModelVendor(id, catalog)] || '';
    const enabled = profile.executors.length === 0 || profile.enabled;
    if (search && !searchKey([id, name, agents, provider, ...profile.tags].join(' ')).includes(search)) {
      return null;
    }
    return (
      <li key={id}>
        <button
          type="button"
          className="mv-model-item"
          data-testid={`model-item-${id}`}
          aria-current={id === currentId ? 'true' : undefined}
          onClick={() => onPick(id)}
        >
          <ModelGlyph modelId={id} agentId={agentIds[0]} catalog={catalog} size={26} />
          <span>
            <strong title={name}>{name}</strong>
            <small title={agents || provider}>{[agents || provider, !enabled && 'Выключена'].filter(Boolean).join(' · ')}</small>
          </span>
          {id === currentId && <ChevronRight size={16} aria-hidden="true" />}
        </button>
      </li>
    );
  }).filter(Boolean);
  const schemeItems = items(onScheme);
  const catalogItems = items(inCatalog);

  return (
    <aside className="mv-catalog" aria-label="Каталог моделей">
      <header className="mv-catalog-head ap-row">
        <h2>Модели</h2>
        <button type="button" className="icon-btn mv-icon" aria-label="Добавить модель на схему" onClick={() => onAdd()}>
          <Plus size={21} />
        </button>
      </header>
      <label className="mv-search">
        <Search size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label="Поиск модели, агента или тега"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="Модель, агент или тег"
        />
      </label>
      <nav className="mv-catalog-scroll" aria-label="Модели">
        {schemeItems.length > 0 && (
          <section aria-label="На схеме">
            <h3>На схеме <span className="mv-count">{schemeItems.length}</span></h3>
            <ul>{schemeItems}</ul>
          </section>
        )}
        {catalogItems.length > 0 && (
          <section aria-label="В каталоге">
            <h3>В каталоге</h3>
            <ul>{catalogItems}</ul>
          </section>
        )}
        {!schemeItems.length && !catalogItems.length && (
          <p className="mv-empty" role="status">{search ? 'Ничего не найдено' : 'Пока нет моделей'}</p>
        )}
      </nav>
      <button type="button" className="ap-link mv-catalog-footer" onClick={onAuto}>
        <WandSparkles size={18} aria-hidden="true" /> Настроить автовыбор
      </button>
    </aside>
  );
}

function TagEditor({ tags, suggestions, onChange, onAuto, activates }) {
  const [value, setValue] = useState('');
  const inputRef = useRef(null);
  const canAdd = tags.length < MAX_TAGS;
  const used = new Set(tags.map(searchKey));

  function addTag(raw) {
    const tag = raw.trim().replace(/^#+/, '').trim();
    if (!tag || !canAdd) return;
    if (!used.has(searchKey(tag))) onChange([...tags, tag]);
    setValue('');
    inputRef.current?.focus();
  }

  return (
    <section className="mv-editor-section">
      <div className="ap-row mv-section-title">
        <h2>Теги для выбора</h2>
        <button type="button" className="ap-link" onClick={onAuto}>
          Автовыбор <ArrowUpRight size={16} aria-hidden="true" />
        </button>
      </div>
      <form className="mv-tags" data-testid="model-tags" onSubmit={(event) => {
        event.preventDefault();
        addTag(value);
      }}>
        {tags.map((tag, index) => (
          <span className="ap-tag match" key={`${tag}-${index}`}>
            <span title={tag}>{tag}</span>
            <button type="button" className="icon-btn" aria-label={`Удалить тег «${tag}»`}
              onClick={() => onChange(tags.filter((_, position) => position !== index))}>
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        ))}
        {canAdd && (
          <input
            ref={inputRef}
            type="text"
            autoComplete="off"
            value={value}
            maxLength={MAX_TAG_LENGTH}
            placeholder="+ Свой тег"
            aria-label="Новый тег"
            title="Введите тег и нажмите Enter"
            data-testid="model-tag-input"
            onChange={event => setValue(event.target.value)}
          />
        )}
      </form>
      {activates && <p className="mv-tag-help">Добавление тега включит выбор ведущим агентом.</p>}
      {!canAdd ? <p className="mv-tag-help">Можно добавить до {MAX_TAGS} тегов.</p> : suggestions.length > 0 ? (
        <div className="mv-suggestions">
          <span>Добавить</span>
          {suggestions.map(tag => <button key={tag} type="button" onClick={() => addTag(tag)}>+ {tag}</button>)}
        </div>
      ) : <p className="mv-tag-help">Опишите, для каких задач подходит модель. Свой тег добавляется по Enter.</p>}
    </section>
  );
}

function NoteField({ value = '', label, field, icon: Icon, placeholder, onSave }) {
  const [draft, setDraft] = useState(value);
  const changed = useRef(false);
  useEffect(() => {
    if (!changed.current) setDraft(value);
  }, [value]);

  function commit() {
    if (!changed.current) return;
    changed.current = false;
    if (draft !== value) onSave(draft);
  }

  // Closing an inactive native window does not always dispatch a blur event.
  useEffect(() => {
    if (!changed.current) return;
    window.addEventListener('orch:commit-fields', commit);
    return () => window.removeEventListener('orch:commit-fields', commit);
  }, [draft, value, onSave]);

  return (
    <label className={`mv-note mv-note-${field}`}>
      <span className="ap-row"><Icon size={17} aria-hidden="true" /> {label}</span>
      <textarea
        data-testid={`model-${field}`}
        rows={3}
        maxLength={MAX_NOTE_LENGTH}
        placeholder={placeholder}
        value={draft}
        onChange={event => {
          changed.current = true;
          setDraft(event.target.value);
        }}
        onBlur={commit}
      />
    </label>
  );
}

function RoutingSelect({ label, labelId, value, options, onChange }) {
  return (
    <label className="mv-setting">
      <span>{label}</span>
      <span className="mv-select">
        <select data-testid={labelId} value={value} onChange={event => onChange(event.target.value)}>
          {options.map(([id, title]) => <option value={id} key={id}>{title}</option>)}
        </select>
        <ChevronDown size={16} aria-hidden="true" />
      </span>
    </label>
  );
}

function AccountOrder({ profile, scheme, catalog, status, nowMs, showAgent, onNavigate, onEdit, onMove, onAdd }) {
  const dragged = useRef(null);
  const [dropTarget, setDropTarget] = useState(null);
  const { model, executors } = profile;
  const sourceById = new Map((scheme.sources || []).map(source => [source.id, source]));
  const plural = executors.length > 1;
  const title = plural ? 'Порядок источников' : 'Источник';
  const subscriptions = executors.every(item => sourceById.get(item.source)?.kind === 'subscription');

  function clearDrag() {
    dragged.current = null;
    setDropTarget(null);
  }

  function dropAt(event, index) {
    if (dragged.current === null) return;
    event.preventDefault();
    const from = executors.findIndex(executor => executor.id === dragged.current);
    if (from >= 0 && from !== index) onMove(model, from, index);
    clearDrag();
  }

  return (
    <section className="ap-section mv-accounts">
      <div className="ap-row mv-section-title">
        <h3>{plural && subscriptions ? 'Порядок аккаунтов' : title}</h3>
        <button type="button" className="icon-btn mv-icon" aria-label="Добавить связку для модели" onClick={() => onAdd(model)}>
          <Plus size={18} />
        </button>
      </div>
      {executors.length > 0 ? (
        <ul className="mv-account-list">
          {executors.map((executor, index) => {
            const source = sourceById.get(executor.source);
            const name = source?.name || source?.id || executor.source;
            const tasks = TASK_SCOPES.find(scope => scope.id === executor.tasks);
            const subtitle = [
              showAgent && agentLabel(executor.agent, catalog),
              executor.off ? 'Выключен' : null,
              tasks?.badge,
            ].filter(Boolean).join(' · ');

            return (
              <li
                key={executor.id}
                className={`mv-account-item${dropTarget === executor.id ? ' mv-account-drop' : ''}`}
                data-testid={`model-account-${executor.id}`}
                draggable={plural}
                onDragStart={event => {
                  dragged.current = executor.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', executor.id);
                }}
                onDragEnd={clearDrag}
                onDragOver={event => {
                  if (dragged.current === null) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget(executor.id);
                }}
                onDragLeave={event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    setDropTarget(null);
                  }
                }}
                onDrop={event => dropAt(event, index)}
              >
                {plural && <GripVertical className="mv-grip" size={16} aria-hidden="true" />}
                <button
                  type="button"
                  className="mv-account-source"
                  onClick={() => source ? onNavigate('sources', source.id) : onEdit('executor', executor.id)}
                >
                  <span><strong title={name}>{name}</strong>{subtitle && <small>{subtitle}</small>}</span>
                  {source ? <AccountBalance source={source} status={status} nowMs={nowMs} modelId={model} /> : <small>Источник недоступен</small>}
                </button>
                <button
                  className="icon-btn mv-account-action"
                  type="button"
                  aria-label={`Настроить исполнителя через ${name}`}
                  title="Настроить исполнителя"
                  onClick={() => onEdit('executor', executor.id)}
                ><Settings2 size={15} /></button>
                {plural && (
                  <>
                    <button className="icon-btn mv-account-action" type="button"
                      data-testid={`model-account-up-${executor.id}`}
                      aria-label={`Поднять ${name}`} disabled={index === 0}
                      onClick={() => onMove(model, index, index - 1)}><ArrowUp size={16} /></button>
                    <button className="icon-btn mv-account-action" type="button"
                      data-testid={`model-account-down-${executor.id}`}
                      aria-label={`Опустить ${name}`} disabled={index === executors.length - 1}
                      onClick={() => onMove(model, index, index + 1)}><ArrowDown size={16} /></button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : <p className="mv-empty">У модели пока нет исполнителей на схеме.</p>}
      {plural && <p className="mv-help">Если источник недоступен, приложение пробует следующий для той же модели.</p>}
    </section>
  );
}

function ModelRouting({ profile, scheme, catalog, status, nowMs, onNavigate, onEdit, onAdd, onMove, onUpdate, runs }) {
  const { model, executors } = profile;
  const agentIds = distinct(executors.map(executor => executor.agent));
  const effortValues = distinct(executors.map(executor => executor.effort || ''));
  const scopeValues = distinct(executors.map(executor => executor.tasks || 'all'));
  const sharedAgent = agentIds.length === 1 ? agentIds[0] : null;
  const effortOptions = sharedAgent ? distinct([
    ...modelEfforts(model, sharedAgent, catalog),
    ...effortValues.filter(Boolean),
  ]) : [];
  const mixed = agentIds.length > 1 || effortValues.length > 1 || scopeValues.length > 1;
  const recent = runs.filter(run => run.model === model).sort((a, b) => {
    return (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0);
  }).slice(0, 5);

  return (
    <aside className="ap-side mv-routing" aria-label="Настройки запуска модели">
      <div className="ap-side-title"><SquareTerminal size={20} aria-hidden="true" /><h2>Запуск</h2></div>
      <div className="ap-side-body">
        <section className="ap-section">
          <h3>{agentIds.length > 1 ? 'Агенты' : 'Агент'}</h3>
          {agentIds.length > 0 ? agentIds.map(agent => (
            <button key={agent} type="button" className="mv-agent-link ap-row" onClick={() => onNavigate('agents', agent)}>
              <AgentGlyph agentId={agent} size={23} />
              <strong>{agentLabel(agent, catalog)}</strong>
              <ArrowUpRight size={16} aria-hidden="true" />
            </button>
          )) : <p className="mv-empty">Назначьте агента при добавлении модели на схему.</p>}
          {effortOptions.length > 0 && effortValues.length === 1 && (
            <RoutingSelect label="Уровень рассуждения" labelId="model-effort" value={effortValues[0]}
              options={[[ '', 'По умолчанию' ], ...effortOptions.map(value => [value, value])]}
              onChange={effort => onUpdate('Изменён уровень рассуждения', executor => {
                if (effort) executor.effort = effort;
                else delete executor.effort;
              })} />
          )}
          {scopeValues.length === 1 && (
            <RoutingSelect label="Работа с файлами" labelId="model-scope" value={scopeValues[0]}
              options={TASK_SCOPES.map(scope => [scope.id, scopeLabel[scope.id]])}
              onChange={tasks => onUpdate('Изменены разрешённые задачи', executor => {
                if (tasks === 'all') delete executor.tasks;
                else executor.tasks = tasks;
              })} />
          )}
          {scheme.subagents?.sandbox === 'read-only' && executors.length > 0 && (
            <p className="mv-help">В этой схеме для всех субагентов действует доступ только для чтения.</p>
          )}
          {mixed && <p className="mv-help">У связок разные настройки. Их можно открыть в списке ниже.</p>}
        </section>
        <AccountOrder profile={profile} scheme={scheme} catalog={catalog} status={status} nowMs={nowMs}
          showAgent={agentIds.length > 1} onNavigate={onNavigate} onEdit={onEdit} onMove={onMove} onAdd={onAdd} />
        <section className="ap-section">
          <h3>Последние запуски</h3>
          {recent.length > 0 ? (
            <ul className="mv-run-list">
              {recent.map(run => (
                <li key={run.id}>
                  <button type="button" className="mv-run-link" data-testid={`model-run-${run.id}`}
                    onClick={() => onNavigate('runs', run.id)}>
                    <span title={run.task || 'Субагент'}>{run.task || 'Субагент'}</span>
                    <time title={formatShortDateTime(run.startedAt)} dateTime={run.startedAt || undefined}>{formatTimeHM(run.startedAt)}</time>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="mv-empty">Пока нет запусков.</p>}
        </section>
      </div>
      <footer className="mv-routing-footer">
        <button type="button" className="ap-button" onClick={() => onNavigate('graph')}>
          <Workflow size={18} aria-hidden="true" /> К схеме
        </button>
      </footer>
    </aside>
  );
}

export function ModelsView({
  scheme, catalog, status, nowMs, runs = [], modelId, onNavigate, onEdit, onMutate, onAddModel,
  onAuto, profiles = [], onUpdateProfile, onMoveAccount,
}) {
  const rows = modelRows(profiles, catalog, modelId);
  const profile = rows.find(row => row.model === modelId) || rows.find(row => row.enabled) || rows[0];
  if (!profile) {
    return <main className="ap-main mv-empty ap-models" data-testid="models-view">
      <h2>Модели</h2>
      <p>Каталог пока пуст.</p>
      <button type="button" className="ap-button" onClick={() => onAddModel()}><Plus size={18} /> Добавить модель</button>
    </main>;
  }

  const id = profile.model;
  const modelName = modelLabel(id, catalog);
  const provider = VENDOR_NAMES[inferModelVendor(id, catalog)];
  const [displayAgent] = agentsForModel(profile, catalog);
  const keys = new Set(profile.tags.map(searchKey));
  const suggestions = [];
  for (const tag of [...suggestedTags(id), ...profiles.flatMap(item => item.tags)]) {
    const key = searchKey(tag);
    if (keys.has(key)) continue;
    suggestions.push(tag);
    keys.add(key);
    if (suggestions.length === 3) break;
  }
  const notesActive = scheme.rules?.selection?.mode === 'lead' || scheme.rules?.selection?.mode === 'local';
  const useNotes = notesActive && scheme.rules.selection.useNotes !== false;
  const noteHelp = useNotes ? 'Автовыбор учитывает заметки вместе с тегами.'
    : 'Чтобы учитывать эти заметки при выборе, включите их в настройках автовыбора.';
  const updateProfile = patch => onUpdateProfile(id, patch);

  function updateExecutors(message, change) {
    const selectedIds = new Set(profile.executors.map(executor => executor.id));
    onMutate(message, draft => {
      for (const level of draft.subagents?.levels || []) {
        for (const executor of level.executors || []) {
          if (selectedIds.has(executor.id) && executor.model === id) change(executor);
        }
      }
    });
  }

  function switchModel() {
    if (!profile.executors.length) {
      onAddModel(id);
      return;
    }
    if (modelId !== id) onNavigate('models', id);
    // Persist which bindings this switch paused, including across a restart.
    const paused = profile.executors.some((e) => e.off && e.pausedByModel === id);
    updateExecutors(profile.enabled ? `Модель ${modelName} выключена` : `Модель ${modelName} включена`, executor => {
      if (profile.enabled) {
        if (!executor.off) executor.pausedByModel = id;
        executor.off = true;
      } else if (!paused || executor.pausedByModel === id) {
        delete executor.off;
        delete executor.pausedByModel;
      }
    });
  }

  return (
    <div className="ap-page ap-models" data-testid="models-view">
      <ModelCatalog rows={rows} currentId={id} catalog={catalog} onPick={next => onNavigate('models', next)}
        onAdd={onAddModel} onAuto={onAuto} />
      <article className="mv-editor">
        <div className="mv-editable">
          <header className="mv-model-title">
            <ModelGlyph modelId={id} agentId={displayAgent} size={52} catalog={catalog} />
            <div className="mv-model-title-text"><h1>{modelName}</h1>{provider && <p>{provider}</p>}</div>
            <div className="mv-on-scheme ap-row">
              <span>На схеме</span>
              <button type="button" className="switch" role="switch" aria-label="Показывать на схеме"
                aria-checked={Boolean(profile.enabled)} data-testid="model-on-scheme" onClick={switchModel} />
            </div>
          </header>
          <TagEditor key={id} activates={!scheme.rules?.selection && profile.enabled} tags={profile.tags} suggestions={suggestions} onChange={tags => updateProfile({ tags })} onAuto={onAuto} />
          <section className="mv-editor-section">
            <h2>Заметки о модели</h2>
            <p className="mv-help">{noteHelp}</p>
            <NoteField key={`${id}:strong`} field="strong" label="Сильные стороны" icon={Plus} value={profile.strong}
              placeholder="Какие задачи вы предпочитаете поручать этой модели?" onSave={strong => updateProfile({ strong })} />
            <NoteField key={`${id}:avoid`} field="avoid" label="Ограничения" icon={Minus} value={profile.avoid}
              placeholder="Когда стоит выбрать другую модель?" onSave={avoid => updateProfile({ avoid })} />
          </section>
        </div>
      </article>
      <ModelRouting key={id} profile={profile} scheme={scheme} catalog={catalog} status={status} nowMs={nowMs}
        runs={runs} onNavigate={onNavigate} onEdit={onEdit} onAdd={onAddModel} onMove={onMoveAccount} onUpdate={updateExecutors} />
    </div>
  );
}
