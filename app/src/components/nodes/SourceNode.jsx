import React from 'react';
import { Handle, Position } from '@xyflow/react';
import { CreditCard, KeyRound, Server, Lock, Zap, AlertCircle } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';
import { getMainLockState, SOURCE_KINDS } from '../../domain/catalog.js';
import { getSourceUsage, windowLabel, formatResetLabel } from '../../domain/format.js';

const KIND_ICON = {
  subscription: CreditCard,
  api: KeyRound,
  local: Server,
};

export function SourceNode({ data }) {
  const actions = useCanvasActions();
  const { source, sourceStatus, isSelected, problems, nowMs } = data;
  const Icon = KIND_ICON[source.kind] || CreditCard;
  const isOff = Boolean(source.off);
  const mainLock = getMainLockState(source, sourceStatus);
  const usage = getSourceUsage(source, sourceStatus, nowMs);
  const allWindows = sourceStatus?.ok !== false && Array.isArray(sourceStatus?.windows) ? sourceStatus.windows : [];
  const primaryWindows = allWindows.filter((w) => !w.group);
  const windows = primaryWindows.length > 0 ? primaryWindows : allWindows;
  const plan = sourceStatus?.plan || (source.kind === 'api' ? 'API' : source.kind === 'local' ? 'Локально' : null);
  const hasProblems = problems && problems.length > 0;

  return (
    <div
      className={[
        'rf-card source-card',
        isOff && 'is-off',
        isSelected && 'is-selected',
        usage.exhausted && !isOff && 'is-exhausted',
        hasProblems && 'has-problem',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={`source-${source.id}`}
      data-source-id={source.id}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onSelect({ type: 'source', id: source.id });
      }}
    >
      <Handle type="target" position={Position.Left} id="left" className="rf-handle-hidden" />

      <div className="source-head">
        <span className="source-kind-icon" title={SOURCE_KINDS[source.kind]?.label || source.kind}>
          <Icon size={14} strokeWidth={1.8} />
        </span>
        <span className="source-name" title={source.name}>
          {source.name}
        </span>
        {plan && <span className="source-plan">{plan}</span>}
        {isOff && <span className="source-off-tag">выкл</span>}
        {hasProblems && (
          <span className="problem-mark" title={problems.join('\n')}>
            <AlertCircle size={13} />
          </span>
        )}
      </div>

      <div className="source-body">
        {source.kind === 'local' ? (
          <div className="source-local-row">
            <span className={`foot-dot tone-${sourceStatus?.ok ? 'ok' : 'unknown'}`} />
            <span className="source-local-model">
              {sourceStatus?.ok ? sourceStatus.model || sourceStatus.family || 'работает' : 'нет данных'}
            </span>
          </div>
        ) : windows.length > 0 ? (
          <div className="source-windows">
            {windows.map((w, idx) => {
              const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent ?? 0)));
              const tone = pct >= 100 || usage.exhausted ? 'danger' : pct >= 80 ? 'warn' : 'ok';
              const reset = formatResetLabel(w.resetsAt, nowMs);
              return (
                <div className="source-win" key={`${w.name}-${idx}`}>
                  <div className="source-win-top">
                    <span>{windowLabel(w.name, w.group)}</span>
                    <span className="source-win-meta">
                      <b className={`tone-${tone}`}>{pct}%</b>
                      {reset ? ` · ${reset}` : ''}
                    </span>
                  </div>
                  <div className="mini-meter">
                    <span className={`mini-meter-fill tone-${tone}`} style={{ width: `${Math.max(2, pct)}%` }} />
                  </div>
                </div>
              );
            })}
            {sourceStatus?.resetCredits != null && (
              <div className="source-credits">Кредиты ресета: {sourceStatus.resetCredits}</div>
            )}
            {usage.exhausted && (
              <div className="source-exhausted-note">
                Исчерпан · {formatResetLabel(usage.exhaustedUntil, nowMs)}
              </div>
            )}
          </div>
        ) : (
          <div className="source-unknown" title={sourceStatus?.error || ''}>
            {source.kind === 'api' && source.keyEnv ? `ключ: ${source.keyEnv}` : 'нет данных'}
          </div>
        )}
      </div>

      {source.kind === 'subscription' && (
        <div className="source-foot">
          {mainLock.locked ? (
            <span className="source-resets is-locked" title={mainLock.hint}>
              <Lock size={11} />
              <span>{mainLock.label}</span>
            </span>
          ) : (
            <span className={`source-resets ${source.resets ? 'is-auto' : ''}`}>
              <Zap size={11} />
              <span>{source.resets ? 'ресеты: авто' : 'ресеты: вручную'}</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
