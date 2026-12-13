import React from 'react';
import { Lock, Trash2, X } from 'lucide-react';
import { SOURCE_KINDS, getMainLockState, isMainSource } from '../domain/catalog.js';
import { formatCountdown, getSourceUsage, quotaPercent, windowLabel } from '../domain/format.js';

const sourcePercent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

function formatWindowUsage(window) {
  if (window.unlimited) return 'Без лимита';
  const percent = quotaPercent(window);
  if (percent === null) return 'Нет данных';
  const display = percent === 100 || window.usedPercent >= 100 ? percent : Math.min(window.usedPercent, 99.99);
  return `${sourcePercent.format(display)}%`;
}

export function SourceInspector({ source, sourceStatus, scheme, onClose, onMutate, onDelete, nowMs }) {
  const mainLock = getMainLockState(source, sourceStatus);
  const isOff = Boolean(source.off);
  const usage = getSourceUsage(source, sourceStatus, nowMs);

  const usedCount =
    (scheme.orchestrators || []).filter((o) => o.source === source.id).length +
    (scheme.subagents?.levels || []).reduce(
      (n, l) => n + (l.executors || []).filter((e) => e.source === source.id).length,
      0
    );

  const updateSource = (label, patchFn) => {
    onMutate(label, (draft) => {
      const idx = draft.sources.findIndex((s) => s.id === source.id);
      if (idx < 0) return;
      const next = { ...draft.sources[idx] };
      patchFn(next);
      if (isMainSource(next) || mainLock.locked) delete next.resets;
      draft.sources[idx] = next;
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <h2>{source.name || source.id}</h2>
        <span className="insp-id">{SOURCE_KINDS[source.kind]?.label || source.kind}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div>
              <div className="row-label">Аккаунт включён</div>
              <div className="row-hint">
                {isOff ? 'Карточки этого аккаунта пропускаются' : 'Карточки этого аккаунта берут задачи'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Аккаунт включён"
              onClick={() =>
                updateSource(isOff ? `${source.name} включён` : `${source.name} выключен`, (s) => {
                  if (isOff) delete s.off;
                  else s.off = true;
                })
              }
            />
          </div>
        </div>

        <div className="insp-section insp-fields">
          <label className="field">
            <span>Название</span>
            <input
              type="text"
              value={source.name || ''}
              onChange={(e) =>
                updateSource('Название аккаунта изменено', (s) => {
                  s.name = e.target.value;
                })
              }
            />
          </label>

          {source.kind === 'subscription' && (source.vendor === 'openai' || source.home !== undefined) && (
            <label className="field">
              <span>Папка CODEX_HOME</span>
              <input
                type="text"
                value={source.home || ''}
                placeholder="C:\Users\…\.codex"
                onChange={(e) =>
                  updateSource('Папка аккаунта изменена', (s) => {
                    if (e.target.value) s.home = e.target.value;
                    else delete s.home;
                  })
                }
              />
            </label>
          )}

          {source.kind === 'local' && (
            <label className="field">
              <span>URL сервера</span>
              <input
                type="text"
                value={source.url || ''}
                placeholder="http://127.0.0.1:8081"
                onChange={(e) =>
                  updateSource('Адрес сервера изменён', (s) => {
                    s.url = e.target.value;
                  })
                }
              />
            </label>
          )}

          {source.kind === 'api' && (
            <label className="field">
              <span>Переменная окружения с ключом</span>
              <input
                type="text"
                value={source.keyEnv || ''}
                placeholder="OPENROUTER_API_KEY"
                onChange={(e) =>
                  updateSource('Переменная ключа изменена', (s) => {
                    s.keyEnv = e.target.value;
                  })
                }
              />
              <small className="row-hint">Сам ключ в настройках не хранится — указывается только имя переменной.</small>
            </label>
          )}

          {source.kind === 'subscription' && (
            <div className={`switch-row compact ${mainLock.locked ? 'is-locked-row' : ''}`}>
              <div>
                <div className="row-label">
                  {mainLock.locked && <Lock size={12} className="inline-lock" aria-hidden="true" />}
                  Автосброс лимита
                </div>
                <div className="row-hint" data-testid="source-resets-hint">
                  {mainLock.locked
                    ? mainLock.hint
                    : 'Тратить кредит сброса, когда у карточек этого аккаунта кончился лимит'}
                </div>
              </div>
              <button
                type="button"
                className="switch sm"
                role="switch"
                data-testid="source-resets-switch"
                disabled={mainLock.locked && !source.resets}
                aria-disabled={mainLock.locked && !source.resets}
                aria-checked={Boolean(source.resets)}
                aria-label="Автосброс лимита"
                onClick={() => {
                  if (mainLock.locked && !source.resets) return;
                  updateSource(
                    source.resets ? `${source.name}: автосброс выключен` : `${source.name}: автосброс включён`,
                    (s) => {
                      if (s.resets) delete s.resets;
                      else s.resets = true;
                    }
                  );
                }}
              />
            </div>
          )}
        </div>

        <div className="insp-section">
          <div className="sec-label">Текущее состояние</div>
          {sourceStatus && sourceStatus.ok !== false ? (
            <div className="insp-status-box">
              {sourceStatus.plan && (
                <div className="insp-stat-line">
                  <span>Тариф</span>
                  <strong>{sourceStatus.plan}</strong>
                </div>
              )}
              {sourceStatus.model && (
                <div className="insp-stat-line">
                  <span>Загруженная модель</span>
                  <strong>{sourceStatus.model}</strong>
                </div>
              )}
              {usage.windows.map((w, i) => (
                <div className="insp-stat-line" key={`${w.name}-${w.group || ''}-${i}`}>
                  <span>Окно {windowLabel(w.name, w.group)}</span>
                  <strong>
                    {formatWindowUsage(w)}
                    {w.resetsAt && !w.unlimited ? ` · ${formatCountdown(w.resetsAt, nowMs)}` : ''}
                  </strong>
                </div>
              ))}
              {sourceStatus.resetCredits != null && (
                <div className="insp-stat-line">
                  <span>Кредиты сброса</span>
                  <strong>{sourceStatus.resetCredits}</strong>
                </div>
              )}
              {usage.exhausted && (
                <div className="insp-stat-line is-danger">
                  <span>Исчерпан</span>
                  <strong>{formatCountdown(usage.exhaustedUntil, nowMs)}</strong>
                </div>
              )}
            </div>
          ) : (
            <div className="row-hint">{sourceStatus?.error || 'Нет данных о состоянии'}</div>
          )}
        </div>
      </div>

      <div className="insp-foot">
        <button
          type="button"
          className="btn btn-sm btn-danger-ghost"
          disabled={usedCount > 0}
          title={
            usedCount > 0
              ? `Аккаунт используют карточки (${usedCount}) — сначала переключите их`
              : 'Удалить аккаунт'
          }
          onClick={onDelete}
        >
          <Trash2 size={13} />
          Удалить аккаунт
        </button>
      </div>
    </div>
  );
}
