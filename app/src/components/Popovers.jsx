import React, { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import {
  agentLabel,
  compatibleModelsFor,
  compatibleSourcesFor,
  defaultEffortFor,
  defaultModelFor,
  defaultSourceForAgent,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';

function clampPosition(rect, width = 244, height = 300) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.max(10, Math.min(rect.left, vw - width - 10));
  const below = rect.bottom + 6;
  const top = below + height > vh - 10 ? Math.max(52, rect.top - height - 6) : below;
  return { left, top };
}

export function PickerPopover({ popover, scheme, catalog, onPick, onClose }) {
  const ref = useRef(null);
  const [customVal, setCustomVal] = useState('');

  useEffect(() => {
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);

  if (!popover) return null;

  const { kind, executor, anchorRect } = popover;
  const src = (scheme?.sources || []).find((s) => s.id === executor.source) || null;
  const pos = clampPosition(anchorRect, 240, 280);

  if (kind === 'model') {
    const models = compatibleModelsFor(executor.agent, src, catalog);
    const hasCurrent = models.some((m) => m.id === executor.model);
    const list = hasCurrent
      ? models
      : [{ id: executor.model, label: modelLabel(executor.model, catalog) }, ...models];

    return (
      <div
        ref={ref}
        className="popover"
        style={{ left: pos.left, top: pos.top }}
        role="listbox"
        aria-label="Выбор модели"
      >
        <div className="popover-title">Модель по умолчанию</div>
        <div className="popover-list">
          {list.map((m) => {
            const active = m.id === executor.model;
            return (
              <button
                key={m.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`popover-opt ${active ? 'is-active' : ''}`}
                onClick={() => onPick(m.id)}
              >
                <span className="popover-check">{active ? <Check size={13} /> : null}</span>
                <span className="popover-label">{modelLabel(m.id, catalog)}</span>
                <span className="popover-code">{m.id}</span>
              </button>
            );
          })}
        </div>
        <form
          className="popover-custom"
          onSubmit={(e) => {
            e.preventDefault();
            if (customVal.trim()) onPick(customVal.trim());
          }}
        >
          <input
            type="text"
            value={customVal}
            onChange={(e) => setCustomVal(e.target.value)}
            placeholder="Другая модель — Enter"
            aria-label="Другая модель"
          />
        </form>
      </div>
    );
  }

  if (kind === 'effort') {
    const supported = modelEfforts(executor.model, executor.agent, catalog);
    const allEfforts = supported.length ? supported : ['low', 'medium', 'high', 'xhigh'];
    const options = [
      { id: '', label: 'По умолчанию' },
      ...allEfforts.map((eff) => ({ id: eff, label: eff })),
    ];

    return (
      <div
        ref={ref}
        className="popover"
        style={{ left: pos.left, top: pos.top, minWidth: 184 }}
        role="listbox"
        aria-label="Выбор effort"
      >
        <div className="popover-title">Effort</div>
        <div className="popover-list">
          {options.map((opt) => {
            const active = (executor.effort || '') === opt.id;
            return (
              <button
                key={opt.id || 'default'}
                type="button"
                role="option"
                aria-selected={active}
                className={`popover-opt ${active ? 'is-active' : ''}`}
                onClick={() => onPick(opt.id || undefined)}
              >
                <span className="popover-check">{active ? <Check size={13} /> : null}</span>
                <span className="popover-label">{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return null;
}

export function DropAgentPopover({ draft, scheme, catalog, onConfirm, onClose }) {
  const ref = useRef(null);
  const sources = scheme?.sources || [];
  const compatSources = compatibleSourcesFor(draft.agentId, sources, catalog);
  const initialSource = defaultSourceForAgent(draft.agentId, sources, catalog);
  const [sourceId, setSourceId] = useState(initialSource?.id || '');
  const selectedSource = sources.find((s) => s.id === sourceId) || null;

  const compatModels = compatibleModelsFor(draft.agentId, selectedSource, catalog);
  const [modelId, setModelId] = useState(() => defaultModelFor(draft.agentId, selectedSource, catalog));
  const efforts = modelEfforts(modelId, draft.agentId, catalog);
  const [effort, setEffort] = useState(() => defaultEffortFor(modelId, draft.agentId, catalog) || '');

  useEffect(() => {
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);

  const handleSourceChange = (nextId) => {
    setSourceId(nextId);
    const nextSrc = sources.find((s) => s.id === nextId) || null;
    const nextModel = defaultModelFor(draft.agentId, nextSrc, catalog);
    setModelId(nextModel);
    setEffort(defaultEffortFor(nextModel, draft.agentId, catalog) || '');
  };

  const handleModelChange = (nextModel) => {
    setModelId(nextModel);
    const nextEfforts = modelEfforts(nextModel, draft.agentId, catalog);
    if (effort && !nextEfforts.includes(effort)) {
      setEffort(nextEfforts[nextEfforts.length - 1] || '');
    }
  };

  const pos = clampPosition(
    { left: draft.clientX, top: draft.clientY, bottom: draft.clientY + 4 },
    280,
    260
  );

  const sourceList = compatSources.length ? compatSources : sources;

  return (
    <div
      ref={ref}
      className="popover popover-form"
      style={{ left: pos.left, top: pos.top, width: 280 }}
      role="dialog"
      aria-label="Новый исполнитель"
    >
      <div className="popover-title">
        Новый исполнитель: {agentLabel(draft.agentId, catalog)}
      </div>
      <form
        className="popover-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (!sourceId || !modelId) return;
          onConfirm({
            agent: draft.agentId,
            source: sourceId,
            model: modelId,
            effort: effort || undefined,
            targetLevelId: draft.targetLevelId,
          });
        }}
      >
        <label className="field">
          <span>Источник</span>
          <select value={sourceId} onChange={(e) => handleSourceChange(e.target.value)}>
            {sourceList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.off ? ' (выкл)' : ''}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Модель по умолчанию</span>
          <select value={modelId} onChange={(e) => handleModelChange(e.target.value)}>
            {!compatModels.some((m) => m.id === modelId) && (
              <option value={modelId}>{modelLabel(modelId, catalog)}</option>
            )}
            {compatModels.map((m) => (
              <option key={m.id} value={m.id}>
                {modelLabel(m.id, catalog)}
              </option>
            ))}
          </select>
        </label>

        {efforts.length > 0 && (
          <label className="field">
            <span>Effort</span>
            <select value={effort} onChange={(e) => setEffort(e.target.value)}>
              <option value="">По умолчанию</option>
              {efforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="popover-actions">
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={!sourceId || !modelId}>
            Добавить
          </button>
        </div>
      </form>
    </div>
  );
}
