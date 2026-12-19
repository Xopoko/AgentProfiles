import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Check, CornerDownLeft, Search } from 'lucide-react';
import {
  VENDOR_GROUPS, agentLabel, inferModelVendor, modelLabel, sameModel,
} from '../domain/catalog.js';
import { createRetargetPlanner } from '../domain/selection.js';
import { isRTL, locale, t } from '../i18n/index.js';
import { ModelGlyph } from './nodes/AgentGlyph.jsx';
import './ModelPicker.css';

const WIDTH = 392;
const GAP = 6;
const EDGE = 10;
const OPTION_HEIGHT = 52;
const HEADING_HEIGHT = 32;
const WINDOW_PX = 512; // More than the tallest picker, with a window on either side.

function place(anchor) {
  const box = anchor.getBoundingClientRect();
  const left = Math.max(EDGE, Math.min(isRTL() ? box.right + 8 - WIDTH : box.left - 8, window.innerWidth - WIDTH - EDGE));
  const below = window.innerHeight - box.bottom - GAP - EDGE;
  const above = box.top - GAP - EDGE;
  if (below < 300 && above > below) {
    return { left, bottom: window.innerHeight - box.top + GAP, maxHeight: Math.min(480, above) };
  }
  return { left, top: box.bottom + GAP, maxHeight: Math.min(480, below) };
}

const squash = (text) => String(text || '').toLowerCase().replace(/[\s._-]+/g, '');

/** Every model a card can switch to, and which agent and account would run it. */
export function modelChoices(scheme, executor, catalog) {
  const sources = new Map((scheme.sources || []).map((source) => [source.id, source]));
  const plan = createRetargetPlanner(scheme, executor.id, catalog);
  const agentNames = new Map();
  const labelForAgent = (id) => {
    if (!agentNames.has(id)) agentNames.set(id, agentLabel(id, catalog));
    return agentNames.get(id);
  };
  const list = (catalog?.models || []).filter((model) => model?.id && !model.hidden);
  if (executor.model && !list.some((model) => sameModel(model.id, executor.model))) list.unshift({ id: executor.model });
  return list.map((model) => {
    const base = { id: model.id, label: modelLabel(model.id, catalog), vendor: inferModelVendor(model.id, catalog) };
    if (sameModel(model.id, executor.model)) return { ...base, current: true, agent: executor.agent };
    const result = plan(model.id);
    if (!result.ok) return { ...base, disabled: true };
    if (!result.switched) return { ...base, agent: result.agent };
    const target = sources.get(result.source);
    const name = target?.name || result.source;
    const account = target?.off ? t('editor.nameOff', { name }) : name;
    return { ...base, agent: result.agent, via: `${labelForAgent(result.agent)} · ${account}` };
  });
}

const ModelOption = memo(function ModelOption({ choice, catalog, onPick, onClose, top }) {
  return (
    <button
      type="button"
      className="mp-option"
      data-choice=""
      data-model={choice.id}
      style={top === undefined ? undefined : { position: 'absolute', top, insetInlineStart: 0, height: OPTION_HEIGHT }}
      aria-current={choice.current ? 'true' : undefined}
      disabled={choice.disabled}
      title={choice.disabled ? t('editor.noAgentRuns') : choice.id}
      onClick={() => (choice.current ? onClose(true) : onPick(choice.id))}
    >
      <ModelGlyph modelId={choice.id} agentId={choice.agent} size={24} catalog={catalog} />
      <span className="mp-name">
        <strong>{choice.label}</strong>
        <small>{choice.via ? t('editor.runsVia', { via: choice.via }) : choice.disabled ? t('editor.noAgent') : choice.id}</small>
      </span>
      {choice.current && <Check size={16} className="mp-check" aria-label={t('editor.current')} />}
    </button>
  );
});

/** A searchable list of models anchored to a card's model name. */
export function ModelPicker({ anchor, scheme, executor, catalog, error = '', onPick, onClose }) {
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState(() => place(anchor));
  const panelRef = useRef(null);
  const listRef = useRef(null);
  const [offset, setOffset] = useState(0);
  const [pinned, setPinned] = useState(null);
  const inputRef = useRef(null);
  const language = locale();
  // The choices hold translated text, so a language switch rebuilds them.
  const choices = useMemo(() => modelChoices(scheme, executor, catalog), [scheme, executor, catalog, language]);
  const searchIndex = useMemo(() => ({
    entries: choices.map((choice) => ({ choice, label: squash(choice.label), id: squash(choice.id) })),
    exactIds: new Set(choices.map((choice) => choice.id.toLowerCase())),
    moves: choices.some((choice) => choice.via),
  }), [choices]);

  const needle = squash(query);
  const { groups, shown } = useMemo(() => {
    const shown = needle
      ? searchIndex.entries.filter(e => e.label.includes(needle) || e.id.includes(needle)).map(e => e.choice)
      : choices;
    const groups = [];
    let top = 0;
    for (const group of VENDOR_GROUPS) {
      const items = shown.filter(choice => choice.vendor === group.id);
      if (!items.length) continue;
      groups.push({ ...group, items, top: top + HEADING_HEIGHT });
      top += HEADING_HEIGHT + OPTION_HEIGHT * items.length;
    }
    return { groups, shown };
  }, [needle, searchIndex, choices]);
  const windowed = shown.length > 50;
  useLayoutEffect(() => {
    listRef.current.scrollTop = 0;
    setOffset(0);
  }, [needle]);
  const typed = query.trim();
  const custom = typed && !/\s/.test(typed) && !searchIndex.exactIds.has(typed.toLowerCase());
  const moves = searchIndex.moves;

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const away = (event) => {
      if (!panelRef.current?.contains(event.target) && !anchor.contains(event.target)) onClose(false);
    };
    const reflow = (event) => {
      if (event.type === 'scroll' && event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      setPosition(place(anchor));
    };
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('resize', reflow);
    window.addEventListener('scroll', reflow, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('resize', reflow);
      window.removeEventListener('scroll', reflow, true);
    };
  }, [anchor, onClose]);

  function focusStep(from, step) {
    // Navigate the whole catalog. Keep the focused option mounted even if
    // the user scrolls away with the pointer, and render it before focusing.
    const ids = groups.flatMap(group => group.items.filter(item => !item.disabled).map(item => item.id));
    if (custom) ids.push(null);
    if (!ids.length) return;
    const at = from ? ids.indexOf(from.dataset.model ?? null) : -1;
    const next = at < 0 ? (step > 0 ? 0 : ids.length - 1) : at + step;
    if (next < 0) { inputRef.current?.focus(); return; }
    const id = ids[Math.min(next, ids.length - 1)];
    if (windowed) flushSync(() => setPinned(id));
    const selector = id === null ? '.mp-custom' : '[data-model="' + CSS.escape(id) + '"]';
    listRef.current?.querySelector(selector)?.focus();
  }

  function keyDown(event) {
    if (event.nativeEvent.isComposing) return;
    // Undo belongs to the search field while the picker is open, including
    // when an arrow key moved focus to a result.
    if ((event.ctrlKey || event.metaKey) && (event.code === 'KeyZ' || event.code === 'KeyY')) {
      event.stopPropagation();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusStep(event.target === inputRef.current ? null : event.target, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Tab') {
      onClose(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    const exact = shown.find((choice) => choice.id.toLowerCase() === typed.toLowerCase())
      || shown.find((choice) => choice.label.toLowerCase() === typed.toLowerCase());
    if (exact) {
      if (exact.current) onClose(true);
      else if (!exact.disabled) onPick(exact.id);
      return;
    }
    const first = shown.find((choice) => !choice.disabled && !choice.current);
    if (custom && !first) onPick(typed);
    else if (first && needle) onPick(first.id);
  }

  const name = modelLabel(executor.model, catalog);
  return createPortal(
    <div
      ref={panelRef}
      className="mp"
      role="dialog"
      aria-label={t('editor.pickerTitle', { model: name })}
      data-testid="model-picker"
      style={{ ...position, width: WIDTH }}
      onKeyDown={keyDown}
    >
      <form className="mp-search" onSubmit={submit}>
        <Search size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          value={query}
          onFocus={() => setPinned(null)}
          placeholder={t('editor.findModelOrId')}
          aria-label={t('editor.findModel')}
          onChange={(event) => setQuery(event.target.value)}
        />
      </form>
      {error && <p className="mp-error" role="alert">{error}</p>}
      <div className="mp-list" ref={listRef}
        onFocus={event => setPinned(event.target.dataset.model ?? null)}
        onScroll={windowed ? event => {
          setOffset(Math.floor(event.currentTarget.scrollTop / WINDOW_PX) * WINDOW_PX);
        } : undefined}>
        {groups.map((group) => (
          <section key={group.id} aria-label={group.label}>
            <h3 className="mp-group" style={{ height: HEADING_HEIGHT }}>{group.label}</h3>
            <div style={windowed ? { position: 'relative', height: group.items.length * OPTION_HEIGHT } : undefined}>
              {group.items.map((choice, index) => {
                const top = index * OPTION_HEIGHT;
                const y = group.top + top;
                if (windowed && choice.id !== pinned && (y < offset - WINDOW_PX || y > offset + 3 * WINDOW_PX)) return null;
                return <ModelOption key={choice.id} top={windowed ? top : undefined} {...{ choice, catalog, onPick, onClose }} />;
              })}
            </div>
          </section>
        ))}
        {custom && (
          <button type="button" className="mp-option mp-custom" data-choice="" onClick={() => onPick(typed)}>
            <CornerDownLeft size={16} aria-hidden="true" />
            <span className="mp-name">
              <strong>{t('editor.useTyped', { model: typed })}</strong>
              <small>{t('editor.unlistedModel')}</small>
            </span>
          </button>
        )}
        {!groups.length && !custom && <p className="mp-empty">{t('editor.nothingFound')}</p>}
      </div>
      {moves && <p className="mp-foot">{t('editor.pickerMoves')}</p>}
    </div>,
    document.body,
  );
}
