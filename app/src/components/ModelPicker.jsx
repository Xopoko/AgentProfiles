import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CornerDownLeft, Search } from 'lucide-react';
import {
  VENDOR_GROUPS, agentLabel, checkModelCompatibility, inferModelVendor, modelLabel, sameModel,
} from '../domain/catalog.js';
import { isRoutablePair, retargetExecutor } from '../domain/selection.js';
import { isRTL, locale, t } from '../i18n/index.js';
import { ModelGlyph } from './nodes/AgentGlyph.jsx';
import './ModelPicker.css';

const WIDTH = 392;
const GAP = 6;
const EDGE = 10;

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
  const source = sources.get(executor.source) || null;
  const routable = isRoutablePair(executor.agent, source, catalog);
  const list = (catalog?.models || []).filter((model) => model?.id && !model.hidden);
  if (executor.model && !list.some((model) => sameModel(model.id, executor.model))) list.unshift({ id: executor.model });
  return list.map((model) => {
    const base = { id: model.id, label: modelLabel(model.id, catalog), vendor: inferModelVendor(model.id, catalog) };
    if (sameModel(model.id, executor.model)) return { ...base, current: true, agent: executor.agent };
    if (routable && checkModelCompatibility(executor.agent, model.id, source, catalog).ok) {
      return { ...base, agent: executor.agent };
    }
    const result = retargetExecutor(structuredClone(scheme), executor.id, model.id, catalog);
    if (!result.ok) return { ...base, disabled: true };
    const target = sources.get(result.source);
    const name = target?.name || result.source;
    const account = target?.off ? t('editor.nameOff', { name }) : name;
    return { ...base, agent: result.agent, via: `${agentLabel(result.agent, catalog)} · ${account}` };
  });
}

/** A searchable list of models anchored to a card's model name. */
export function ModelPicker({ anchor, scheme, executor, catalog, error = '', onPick, onClose }) {
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState(() => place(anchor));
  const panelRef = useRef(null);
  const inputRef = useRef(null);
  const language = locale();
  // The choices hold translated text, so a language switch rebuilds them.
  const choices = useMemo(() => modelChoices(scheme, executor, catalog), [scheme, executor, catalog, language]);

  const needle = squash(query);
  const shown = needle ? choices.filter((choice) => squash(choice.label).includes(needle) || squash(choice.id).includes(needle)) : choices;
  const groups = VENDOR_GROUPS
    .map((group) => ({ ...group, items: shown.filter((choice) => choice.vendor === group.id) }))
    .filter((group) => group.items.length);
  const typed = query.trim();
  const custom = typed && !/\s/.test(typed) && !choices.some((choice) => choice.id.toLowerCase() === typed.toLowerCase());
  const moves = choices.some((choice) => choice.via);

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const away = (event) => {
      if (!panelRef.current?.contains(event.target) && !anchor.contains(event.target)) onClose(false);
    };
    const reflow = () => setPosition(place(anchor));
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
    const items = [...panelRef.current.querySelectorAll('[data-choice]:not(:disabled)')];
    if (!items.length) return;
    const at = items.indexOf(from);
    const next = at < 0 ? (step > 0 ? 0 : items.length - 1) : at + step;
    if (next < 0) inputRef.current?.focus();
    else items[Math.min(next, items.length - 1)].focus();
  }

  function keyDown(event) {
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
          placeholder={t('editor.findModelOrId')}
          aria-label={t('editor.findModel')}
          onChange={(event) => setQuery(event.target.value)}
        />
      </form>
      {error && <p className="mp-error" role="alert">{error}</p>}
      <div className="mp-list">
        {groups.map((group) => (
          <section key={group.id} aria-label={group.label}>
            <h3 className="mp-group">{group.label}</h3>
            {group.items.map((choice) => (
              <button
                key={choice.id}
                type="button"
                className="mp-option"
                data-choice=""
                data-model={choice.id}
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
            ))}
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
