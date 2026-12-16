import React, { useState } from 'react';
import { modelLabel } from '../domain/catalog.js';
import { formatShortDateTime } from '../domain/format.js';
import { counted, denialsOf, formatTokens, isUnlinkedTeam, isWholeUsage, newTokens, phaseLabel } from './usageText.js';
import './TeamUsage.css';

const FIRST_TEAMS = 3;
const LEAD_COLOR = 'var(--chart-4)';
const WORKER_COLORS = ['var(--chart-1)', 'var(--chart-6)', 'var(--chart-5)'];
const REST_COLOR = 'var(--edge-strong)';

const nameOf = (model, catalog) => (model && model !== 'unknown' ? modelLabel(model, catalog) : 'Модель не указана');

// How much of a model's agents the figure covers. Empty for a complete one.
function coverageNote({ usage, count, measured, incompleteUsage }) {
  if (!usage) return '';
  const coverage = measured === null || count === null ? 'охват неизвестен'
    : measured < count ? `по ${measured} из ${count}` : '';
  return [coverage, incompleteUsage && 'часть обращений'].filter(Boolean).join(', ');
}

function teamParts(team, catalog) {
  const lead = {
    key: 'lead', name: nameOf(team.model, catalog), role: 'Primary Agent', color: LEAD_COLOR,
    usage: team.usage, note: '',
  };
  const workers = team.workers.map((worker, i) => ({
    key: `worker-${i}`, name: nameOf(worker.model, catalog), role: worker.count === null ? null : `×${worker.count}`,
    color: WORKER_COLORS[i] || REST_COLOR, usage: worker.usage, note: coverageNote(worker),
    estimated: worker.usageEstimated,
  }));
  return [lead, ...workers].map((part) => ({ ...part, value: newTokens(part.usage) }));
}

function sumKnown(values) {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

// Agents the report counts but lists under no model.
function unlistedOf(team) {
  if (team.total === null || team.workers.some((worker) => worker.count === null)) return 0;
  return Math.max(0, team.total - team.workers.reduce((sum, worker) => sum + worker.count, 0));
}

function reuseText({ total, reused, followUps }) {
  if (reused === null && followUps === null) return 'повторные обращения не записаны';
  if (!reused && !followUps) return 'без повторных обращений';
  const again = followUps > 0 ? counted(followUps, 'продолжение', 'продолжения', 'продолжений') : null;
  if (!(reused > 0)) return again;
  const sessions = total === null ? counted(reused, 'сессия', 'сессии', 'сессий')
    : `${reused} из ${counted(total, 'сессии', 'сессий', 'сессий')}`;
  return [`повторно ${sessions}`, again].filter(Boolean).join(', ');
}

function TeamFacts({ team }) {
  const denials = denialsOf(team.permissions);
  const phases = team.phases.map(({ phase, count }) => `${phaseLabel(phase) || 'без этапа'} ${count}`).join(', ');
  const silent = !denials && !phases && team.reused === null && team.followUps === null;
  return (
    <p className="tu-facts">
      {team.total !== null && <span>{counted(team.total, 'субагент', 'субагента', 'субагентов')}</span>}
      {silent ? <span>этапы, повторы и отказы не записаны, вероятно, отчёты старые</span> : (
        <>
          <span>{reuseText(team)}</span>
          <span>{phases ? `этапы: ${phases}` : 'этапы не записаны'}</span>
          <span data-tone={denials?.tone}>{denials?.text || 'отказы не записаны'}</span>
        </>
      )}
    </p>
  );
}

function UsageCells({ usage }) {
  return ['fresh', 'cached', 'output'].map((key) => {
    const value = usage?.[key] ?? null;
    return <td className="num" key={key} title={value === null ? 'Нет данных' : value.toLocaleString('ru-RU')}>{formatTokens(value)}</td>;
  });
}

function TeamTable({ team, parts }) {
  const compacted = team.compactions > 0 || (team.compactions === null && team.compactionUsage);
  return (
    <table className="hv-table tu-table">
      <thead>
        <tr>
          <th scope="col">Исполнитель</th><th scope="col" className="num">Новый ввод</th>
          <th scope="col" className="num">Из кэша</th><th scope="col" className="num">Ответ</th>
        </tr>
      </thead>
      <tbody>
        {parts.map((part) => (
          <React.Fragment key={part.key}>
            <tr>
              <td>
                <strong title={part.name}>{part.name}</strong>
                <small className="hv-hint">{[part.role, part.usage ? part.note : 'нет данных', part.estimated && 'оценка'].filter(Boolean).join(' · ')}</small>
              </td>
              <UsageCells usage={part.usage} />
            </tr>
            {part.key === 'lead' && compacted && (
              <tr className="tu-compaction">
                <td>
                  {team.usage ? 'в том числе сжатие контекста' : 'сжатие контекста'}
                  {team.compactions > 0 && ` ×${team.compactions}`}
                </td>
                <UsageCells usage={team.compactionUsage} />
              </tr>
            )}
          </React.Fragment>
        ))}
      </tbody>
    </table>
  );
}

function Team({ team, catalog }) {
  const [open, setOpen] = useState(false);
  const parts = teamParts(team, catalog);
  const unlisted = unlistedOf(team);
  const fresh = sumKnown(parts.map((part) => part.value));
  const cached = sumKnown(parts.map((part) => part.usage?.cached ?? null));
  const gaps = unlisted > 0 || parts.some((part) => !part.usage || part.note);
  const partial = gaps || parts.some((part) => !isWholeUsage(part.usage));
  const cachedPartial = gaps || parts.some((part) => part.usage.cached === null);
  const estimated = parts.some(part => part.estimated);
  const atLeast = (isPartial) => (estimated ? '≈ ' : isPartial ? 'не менее ' : '');
  const title = team.project || 'Проект не указан';
  const started = formatShortDateTime(team.startedAt);
  const bars = parts.filter((part) => part.value > 0);
  const valueOf = (part) => [part.value === null ? 'нет данных' : formatTokens(part.value), part.note, part.estimated && 'оценка'].filter(Boolean).join(', ');

  return (
    <li className="tu-team" data-testid={`team-${team.id}`}>
      <div className="tu-head">
        <h3 title={team.cwd || undefined}>{title}</h3>
        <time dateTime={team.startedAt || undefined}>{started || 'время неизвестно'}</time>
        {isUnlinkedTeam(team) && <span className="tu-unlinked" title="Субагенты одной MCP-сессии, чат в отчётах не указан">без привязки к чату</span>}
        <span className="tu-total" title="Новый ввод и ответы. Повторно прочитанное из кэша показано отдельно">
          {fresh === null ? 'расход неизвестен' : <>{atLeast(partial)}<strong>{formatTokens(fresh)}</strong> новых токенов</>}
          {cached !== null && <small>{atLeast(cachedPartial)}{formatTokens(cached)} из кэша</small>}
        </span>
      </div>
      {fresh !== null && (
        <div className="tu-bar" aria-hidden="true">
          {bars.map((part) => <span key={part.key} style={{ flexGrow: part.value, backgroundColor: part.color }} />)}
          {partial && <span className="is-unknown" title="Часть расхода неизвестна" />}
        </div>
      )}
      <ul className="tu-legend" aria-label="Расход по исполнителям">
        {parts.map((part) => (
          <li key={part.key}>
            <span className="hv-swatch" style={{ backgroundColor: part.color }} />
            <strong>{part.name}</strong>{part.role && <span>{part.role}</span>}
            <span className="tu-value">{valueOf(part)}</span>
          </li>
        ))}
        {unlisted > 0 && <li>ещё {counted(unlisted, 'субагент', 'субагента', 'субагентов')} без данных</li>}
      </ul>
      <div className="tu-foot">
        <TeamFacts team={team} />
        <button type="button" className="ap-link" aria-expanded={open} aria-label={`${open ? 'Свернуть' : 'Подробнее'}: ${title}, ${started}`}
          onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Подробнее'}
        </button>
      </div>
      {open && <TeamTable team={team} parts={parts} />}
    </li>
  );
}

// What each chat spent together with the subagents it started.
export function TeamUsage({ teams = [], catalog }) {
  const [all, setAll] = useState(false);
  if (!teams.length) return null;
  const rest = teams.length - FIRST_TEAMS;
  return (
    <section className="hv-section tu-section" aria-label="Расход команд по чатам" data-testid="team-usage">
      <header className="hv-section-head">
        <h2>Расход команд по чатам</h2>
        <span className="hv-count">{teams.length}</span>
      </header>
      <p className="tu-scope">Primary Agent — за весь чат, включая сжатие контекста. Субагенты — за выбранный период.</p>
      <div className="hv-card">
        <ul>
          {(all ? teams : teams.slice(0, FIRST_TEAMS)).map((team) => <Team key={team.id} team={team} catalog={catalog} />)}
        </ul>
        {rest > 0 && (
          <button type="button" className="ap-link tu-more" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Свернуть список' : `Показать ещё ${counted(rest, 'команду', 'команды', 'команд')}`}
          </button>
        )}
      </div>
    </section>
  );
}
