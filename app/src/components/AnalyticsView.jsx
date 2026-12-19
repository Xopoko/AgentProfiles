import React, { useEffect, useState } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { locale, t } from '../i18n/index.js';
import { effortLabel, modelLabel } from '../domain/catalog.js';
import { formatDurationMs as duration } from '../domain/format.js';
import { formatTokens, fullTokenCount as number, phaseLabel } from './usageText.js';
import './AnalyticsView.css';

const sections = ['turns', 'sessions', 'cost', 'routing', 'verification'];
const validation = (key, args) => t('validation.' + key, args);
const sectionLabel = key => key === 'verification' ? validation(key) : label(key);
const label = (key, args) => t('analytics.' + key, args);
const ratio = (value, total) => total ? number(value) + ' / ' + number(total) : '—';
const coverage = (value, total) => label('scopeProgress', { count: number(value), total: number(total) });
const percent = (value, total) => total
  ? (value / total).toLocaleString(locale(), { style: 'percent', maximumFractionDigits: 1 }) : '—';

function modelNames(data, catalog) {
  const ids = new Set([...data.resources, ...data.work].map(row => row.model).filter(Boolean));
  const groups = Map.groupBy(ids, id => modelLabel(id, catalog));
  return id => {
    const text = modelLabel(id, catalog);
    return groups.get(text)?.length > 1 ? text + ' · ' + id : text;
  };
}

function Stat({ title, value, note }) {
  return <div><span>{title}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>;
}

function Summary({ totals, work }) {
  const all = work[0];
  return (
    <div className="pa-stats hv-card">
      <Stat title={label('sessions')} value={number(totals.sessions)}
        note={label('sessionOnly', { count: number(totals.sessionOnly) })} />
      <Stat title={label('recorded')} value={number(totals.recorded)}
        note={label('measured', { count: number(all?.turns ?? 0), total: number(totals.recorded) })} />
      <Stat title={label('active')} value={duration(all?.timed ? all.activeMs : null)}
        note={label('timed', { count: number(all?.timed ?? 0) })} />
      <Stat title={label('active') + ' · ' + label('long')} value={percent(all?.longMs, all?.activeMs)}
        note={all?.timed ? label('longCount', { count: number(all.long), time: duration(all.longMs) }) : '—'} />
    </div>
  );
}

function Table({ headings, children }) {
  return (
    <div className="pa-scroll">
      <table className="pa-table">
        <thead><tr>{headings.map((heading, i) => <th key={i} scope="col">{heading}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Select({ title, value, options, onChange }) {
  return (
    <label>{title}
      <select value={value || ''} onChange={(e) => onChange(e.target.value || null)}>
        {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  );
}

function Turns({ work, displayModel }) {
  const [group, setGroup] = useState('model');
  const [model, setModel] = useState(null);
  const [phase, setPhase] = useState(null);
  if (!work.length) return <p>{label('noTurns')}</p>;

  const titles = { model: t('history.colModel'), phase: label('phase'), efforts: t('history.colEffort'), reuse: label('reuse') };
  const names = { model: displayModel, phase: phaseLabel, efforts: effortLabel, reuse: label };
  const name = (key, id) => id === 'unknown' ? label('unknown') : names[key](id);
  const scope = work.find(r => r.phase === phase && r.model === model) || work[0];
  const models = work.filter(r => r.model && r.phase === scope.phase);
  const phases = work.filter(r => r.phase && r.model === scope.model);
  const rows = group === 'model' ? models : group === 'phase' ? phases : scope[group];
  return (
    <>
      <div className="pa-controls">
        <Select title={label('group')} value={group} options={Object.entries(titles)} onChange={next => {
          if (next === 'model') setModel(null);
          if (next === 'phase') setPhase(null);
          setGroup(next);
        }} />
        {group !== 'model' && <Select title={titles.model} value={scope.model} onChange={setModel}
          options={[['', label('allModels')], ...models.map(r => [r.model, name('model', r.model)])]} />}
        {group !== 'phase' && <Select title={titles.phase} value={scope.phase} onChange={setPhase}
          options={[['', label('allPhases')], ...phases.map(r => [r.phase, name('phase', r.phase)])]} />}
      </div>
      <Table headings={[titles[group], label('turns'), t('runs.completed'), label('timing'), t('history.colMedian'),
        'P90', label('active'), label('long'), validation('scoped')]}>
        {[...rows].sort((a, b) => b.turns - a.turns).map(row => {
          const key = row.key ?? row[group];
          return (
            <tr key={key}>
              <th scope="row">{name(group, key)}</th>
              <td>{number(row.turns)}</td>
              <td>{number(row.completed)}</td>
              <td>{number(row.timed)}</td>
              <td>{duration(row.medianMs)}</td>
              <td>{duration(row.p90Ms)}</td>
              <td>{row.timed ? <div className="pa-time">{duration(row.activeMs)}
                <meter min={0} max={scope.activeMs || 1} value={row.activeMs} aria-label={label('active')} />
              </div> : '—'}</td>
              <td>{row.timed ? number(row.long) : '—'}</td>
              <td>{ratio(row.passed, row.checked)}</td>
            </tr>
          );
        })}
      </Table>
      {scope.checked > 0 && <p className="pa-checks">{label('failedChecks')} · <b>{number(scope.failedChecks)}</b></p>}
      <p className="pa-note">{label('timeNote')} {label('checksNote')}</p>
    </>
  );
}

function Sessions({ data: { sessions, totals, switches }, displayModel }) {
  const errors = sessions.filter(r => r.errors.length);
  return (
    <>
      <Table headings={[t('history.colModel'), label('sessions'), t('runs.completed'), t('runs.blocked'),
        t('runs.failed'), t('history.others'), label('followUps'), label('fixes')]}>
        {sessions.map(row => (
          <tr key={row.model}>
            <th scope="row">{displayModel(row.model)}</th>
            <td>{number(row.sessions)}</td><td>{number(row.completed)}</td>
            <td>{number(row.blocked)}</td><td>{number(row.failed)}</td>
            <td>{number(row.sessions - row.completed - row.blocked - row.failed)}</td>
            <td>{row.recorded ? number(row.followUps) : '—'}</td>
            <td>{row.recorded ? number(row.fixes) : '—'}</td>
          </tr>
        ))}
      </Table>
      <p className="pa-note">{label('sessionNote')}</p>
      {totals.paired > 0 && <div className="pa-paired">
        <span>{label('paired', { count: number(totals.paired) })}</span>
        <Stat title={label('wall')} value={duration(totals.spanMs)} />
        <Stat title={label('busy')} value={duration(totals.activeMs)} />
      </div>}
      {errors.length > 0 && <div className="pa-details">
        <h3>{label('exceptions')}</h3>
        {errors.map(r => <p key={r.model}>{displayModel(r.model)} · {r.errors.map(e =>
          e.code + ' × ' + number(e.count)).join(' · ')}</p>)}
      </div>}
      {switches.length ? (
        <Table headings={[label('moves'), label('switches'), label('recovered')]}>
          {switches.map(r => <tr key={JSON.stringify([r.from, r.to])}>
            <th scope="row">{displayModel(r.from)} → {displayModel(r.to)}</th>
            <td>{number(r.count)}</td><td>{number(r.completed)}</td>
          </tr>)}
        </Table>
      ) : <p className="pa-note">{label('switches')} · 0</p>}
    </>
  );
}

function Resources({ resources, displayModel }) {
  return (
    <>
      <Table headings={[t('history.colModel'), label('coverage'), t('history.colFreshInput'), t('history.colCached'),
        t('history.colOutput'), label('accessCoverage'), label('access'), label('withDenials')]}>
        {resources.map(r => <tr key={r.model}>
          <th scope="row">{displayModel(r.model)}</th>
          <td>{coverage(r.measured, r.sessions)}</td>
          {[r.fresh, r.cached, r.output].map((n, i) => <td key={i} title={n == null ? undefined : number(n)}>
            {n != null && (r.partial || r.measured < r.sessions) && '≈ '}{formatTokens(n)}
          </td>)}
          <td>{coverage(r.permissionLogs, r.sessions)}</td>
          <td>{r.permissionLogs ? number(r.denials) : '—'}</td>
          <td>{r.permissionLogs ? number(r.affected) : '—'}</td>
        </tr>)}
      </Table>
      <p className="pa-note">{label('tokenNote')}</p>
    </>
  );
}

function Verification({ rows = [], displayModel }) {
  const recovered = rows.reduce((total, row) => total + row.recovered, 0);
  const observedModels = rows.filter(r => r.observed);
  const duplicates = rows.filter(row => row.duplicates);
  return (
    <>
      {observedModels.length ? (
        <div className="pa-heading">
          <strong>{validation('observed')}</strong>
          {observedModels.map(r => <span key={r.model}>{displayModel(r.model)} · {number(r.observed)}</span>)}
        </div>
      ) : <p>{validation('empty')}</p>}
      {['build', 'test'].map(kind => {
        const observed = rows.filter(row => Object.keys(row[kind]).length);
        if (!observed.length) return null;
        return (
          <div className="pa-details" key={kind}>
            <h3>{validation(kind === 'build' ? 'builds' : 'tests')}</h3>
            <Table headings={[t('history.colModel'), validation('passed'), validation('failed'), validation('unknown')]}>
              {observed.map(row => (
                <tr key={row.model}>
                  <th scope="row">{displayModel(row.model)}</th>
                  {['passed', 'failed', 'unknown'].map(key => <td key={key}>{number(row[kind][key] || 0)}</td>)}
                </tr>
              ))}
            </Table>
          </div>
        );
      })}
      <p className="pa-note">{validation('note')}</p>
      {recovered > 0 && <p className="pa-note">{validation('historical', { count: number(recovered) })}</p>}
      <div className="pa-details">
        <h3>{validation('duplicate')} · {number(duplicates.reduce((n, r) => n + r.duplicates, 0))}</h3>
        {duplicates.map(r => <p key={r.model}>{displayModel(r.model)} · {number(r.duplicates)}</p>)}
        <p className="pa-note">{validation('duplicateNote')}</p>
      </div>
    </>
  );
}

function Predictions({ predictions }) {
  if (!predictions.length) return <p>{label('noPredictions')}</p>;
  const methods = {
    comparison: t('runs.compareTitle') + ' v1', comparisonV2: t('runs.compareTitle') + ' v2',
    decisions: 'OpenAI Decisions', baseline: label('baseline'),
  };
  return (
    <>
      <Table headings={[label('method'), label('agree'), label('nonDefault'), label('skipped')]}>
        {predictions.map(r => <tr key={r.method}>
          <th scope="row">{methods[r.method]}</th>
          <td>{ratio(r.matched, r.total)} · <b>{percent(r.matched, r.total)}</b></td>
          <td>{ratio(r.otherMatched, r.nonDefault)}</td>
          <td>{number(r.skipped)}</td>
        </tr>)}
      </Table>
      <p className="pa-note">{label('decisionNote')}</p>
    </>
  );
}

export function AnalyticsView({ catalog, snapshot, onBack }) {
  const [section, setSection] = useState('turns');
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  // Reading older local logs is optional and can be expensive on first use.
  const includeLogs = section === 'verification';
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    window.api.analytics(includeLogs).then(result => {
      if (current) setData(result);
    }).catch(err => {
      if (current) setError(err.message || String(err));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [revision, snapshot, includeLogs]);

  const dateRange = data?.from && new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' })
    .formatRange(new Date(data.from), new Date(data.to));
  const displayModel = data && modelNames(data, catalog);

  return (
    <div className="ap-page ap-runs is-wide" data-testid="analytics-view">
      <div className="ap-main ap-run-list pa-page">
        <header className="ap-run-page-head">
          <div className="pa-heading">
            <button type="button" className="ap-button" onClick={onBack}>
              <ArrowLeft size={16} aria-hidden="true" />{t('history.title')}
            </button>
            <h1>{label('title')}</h1>
          </div>
          <div className="ap-run-actions">
            <span>{label('allTime')}{dateRange && ' · ' + dateRange}</span>
            <button type="button" className={'ap-button hv-refresh' + (loading ? ' is-loading' : '')}
              disabled={loading} onClick={() => setRevision(n => n + 1)}>
              <RefreshCw size={16} aria-hidden="true" />{t('history.refresh')}
            </button>
          </div>
        </header>
        {error && <p className="hv-error" role="alert">{t('history.loadFailed', { error })}</p>}
        {!data && loading && <p role="status">{t('history.loading')}</p>}
        {data && (data.totals.sessions ? (
          <>
            <Summary totals={data.totals} work={data.work} />
            <div className="pa-heading">
              <div role="group" aria-label={label('title')} className="ap-run-filters">
                {sections.map(id => <button key={id} type="button" aria-pressed={section === id}
                  onClick={() => setSection(id)}>{sectionLabel(id)}</button>)}
              </div>
              <p className="pa-note">{label('scope')}</p>
            </div>
            <section className="pa-content hv-card" aria-label={sectionLabel(section)} aria-busy={loading}>
              {section === 'turns' && <Turns work={data.work} displayModel={displayModel} />}
              {section === 'sessions' && <Sessions data={data} displayModel={displayModel} />}
              {section === 'cost' && <Resources resources={data.resources} displayModel={displayModel} />}
              {section === 'routing' && <Predictions predictions={data.predictions} />}
              {includeLogs && (loading && !data.validation?.length ? <p role="status">{t('history.loading')}</p>
                : <Verification rows={data.validation} displayModel={displayModel} />)}
            </section>
          </>
        ) : <p>{label('empty')}</p>)}
      </div>
    </div>
  );
}
