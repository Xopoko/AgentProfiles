import React from 'react';
import { resetAt } from '../domain/limits.js';
import './LimitBars.css';

const QUIET_TONES = {
  local: 'plain', unlimited: 'plain', off: 'muted', none: 'danger', unknown: 'muted', exhausted: 'danger', offline: 'danger',
};

function quietText(quota) {
  if (quota.kind !== 'exhausted' || !quota.reset) return quota.label;
  // A guessed reset is only when the limit is checked again.
  return quota.estimated ? `${quota.label} · проверю ${resetAt(quota.reset)}` : `${quota.label} · до ${quota.reset}`;
}

function quietTitle(quota) {
  if (quota.kind === 'exhausted' && quota.estimated) {
    return quota.reset ? `Время сброса неизвестно, проверю ${resetAt(quota.reset)}` : 'Время сброса неизвестно';
  }
  return quota.title || (quota.resetTitle ? `Сброс ${quota.resetTitle}` : undefined);
}

/** What is left of every quota window of a card's account, from quotaView. */
export function LimitBars({ quota, size = 'compact', className = '' }) {
  if (!quota) return null;
  if (quota.kind === 'pending') {
    return (
      <span className={`lb-skeleton ${className}`.trim()} role="img" aria-label="Проверяю лимит">
        <span />
        <span />
      </span>
    );
  }
  const rows = quota.rows || [];
  if (!rows.length) {
    return (
      <span
        className={`lb-text ${className}`.trim()}
        data-tone={quota.tone || QUIET_TONES[quota.kind] || 'muted'}
        title={quietTitle(quota)}
      >
        {quota.kind === 'unknown' && <span className="lb-dash" aria-hidden="true" />}
        {(quota.kind === 'local' || quota.kind === 'unlimited') && <span className="lb-mark" aria-hidden="true">∞</span>}
        {quietText(quota)}
      </span>
    );
  }
  const reserve = quota.reservePercent > 0 ? quota.reservePercent : 0;
  return (
    <div className={`lb lb-${size} ${className}`.trim()} data-kind={quota.kind}>
      {rows.map((row) => {
        const value = row.unlimited ? 'без лимита' : `${row.left}%`;
        const label = `${row.label}: осталось ${value}${row.resetTitle ? `, сброс ${row.resetTitle}` : ''}`;
        return (
          <div className="lb-row" key={row.key} data-tone={row.tone}>
            <span className="lb-label" title={label}>{row.label}</span>
            <span
              className="lb-bar"
              role="meter"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={row.unlimited ? 100 : row.left}
            >
              <span className="lb-fill" style={{ width: row.unlimited ? '100%' : row.left > 0 ? `max(3px, ${row.left}%)` : 0 }} />
              {reserve > 0 && !row.unlimited && <span className="lb-reserve" style={{ width: `${reserve}%` }} />}
            </span>
            <span className="lb-value" title={label}>{row.unlimited ? '∞' : `${row.left}%`}</span>
            <span className="lb-reset" title={label}>{row.reset}</span>
          </div>
        );
      })}
      {quota.note && <span className="lb-note" data-tone={quota.noteTone || 'muted'} title={quota.title}>{quota.note}</span>}
    </div>
  );
}
