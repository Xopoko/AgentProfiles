import React from 'react';
import { ChevronDown } from 'lucide-react';
import { agentLabel, effortLabel, modelLabel } from '../domain/catalog.js';
import { formatClock } from '../domain/format.js';
import { t } from '../i18n/index.js';

const CRITERIA = ['correct', 'useful', 'noRework'];

function Fraction({ score }) {
  const total = Number(score?.total) || 0;
  if (total <= 0) return '—';
  return <bdi dir="ltr">{Number(score.n) || 0}/{total}</bdi>;
}

export function FeedbackHistory({ feedback, days, catalog }) {
  const rows = Array.isArray(feedback?.rows) ? feedback.rows : [];
  const requested = Number(feedback?.requested) || 0;
  if (!requested && !rows.length) return null;
  const reviewed = Number(feedback?.reviewed) || 0;

  return (
    <details className="hv-card hv-feedback" data-testid="feedback-history">
      <summary>
        <strong>{t('feedback.title')}</strong>
        <span className="hv-count">{t('history.periodDays', { count: days })}</span>
        <span className="hv-count">{t('feedback.progress', { reviewed, requested })}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {rows.length > 0 && (
        <div className="hv-feedback-scroll">
          <table className="hv-table">
            <thead>
              <tr>
                <th scope="col">{t('history.colModel')}</th>
                {CRITERIA.map((key) => <th key={key} scope="col" className="num">{t(`feedback.${key}`)}</th>)}
                <th scope="col" className="num">{t('feedback.time')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const name = row.model ? modelLabel(row.model, catalog) : t('history.defaultModel');
                const cli = row.cli && agentLabel(row.cli, catalog);
                const effort = row.effort ? effortLabel(row.effort) : '';
                return (
                  <tr key={JSON.stringify([row.model, row.cli, row.effort])}>
                    <td>
                      <strong title={name}>{name}</strong>
                      <small className="hv-hint">
                        {[cli, effort, t('feedback.progress', { reviewed: row.reviewed || 0, requested: row.requested || 0 })].filter(Boolean).join(' · ')}
                      </small>
                    </td>
                    {CRITERIA.map((key) => <td key={key} className="num"><Fraction score={row[key]} /></td>)}
                    <td className="num">{row.medianSec == null ? '—' : formatClock(row.medianSec * 1000)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="hv-feedback-scope">{t('feedback.scope')}</p>
    </details>
  );
}
