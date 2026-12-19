import { useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, Check, ChevronDown, Copy, Search } from 'lucide-react';
import { benchmarkProfile } from '../../../launcher/core/benchmark-profile.mjs';
import { t } from '../i18n/index.js';
import './BenchmarkPanel.css';

function Result({ row }) {
  const [status, setStatus] = useState('copy');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(row.url);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };
  const note = row.rank == null ? t('bench.reference') : t('bench.peers', { count: row.compared });
  return (
    <li>
      <span>
        <bdi>{row.test}</bdi>
        <small><bdi>{row.publisher}{row.effort && ' · ' + row.effort}</bdi> · <span>{note}</span></small>
      </span>
      <bdi className="bp-score">{row.score}{row.unit === '%' ? '%' : ' ' + row.unit}</bdi>
      <button type="button" className="bp-copy" onClick={copy} onBlur={() => setStatus('copy')}
        aria-label={t('bench.' + status) + ' · ' + row.publisher}
        title={[t('bench.' + status), row.url, row.file, row.date, row.attribution].filter(Boolean).join('\n')}>
        {status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {status === 'failed' && <small role="alert">{t('bench.failed')} · {row.url}</small>}
    </li>
  );
}

function Area({ group, query }) {
  const [expanded, setExpanded] = useState(false);
  const { area, rank, families, rows, signal } = group;
  const title = t('bench.' + area);
  const matches = rows.filter(r => [title, r.test, r.publisher, r.family].some(v => v.toLowerCase().includes(query)));
  if (!matches.length) return null;
  const open = expanded || !!query;
  return (
    <div className="bp-area">
      {query ? <strong>{title} · {matches.length}</strong> : (
        <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}>
          <span>
            {signal && <bdi className="bp-signal" title={t('queue.modeSmart') + ' · ' +
              t(signal === '+' ? 'editor.strengths' : 'editor.limitations')}>{signal}</bdi>}
            {title}
            <small>{rank == null ? t('bench.reference') : t('bench.studies', { count: families })}</small>
          </span>
          {rank != null && <>
            <span className="bp-meter"><span style={{ width: rank + '%' }} /></span>
            <bdi>{rank}%</bdi>
          </>}
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      )}
      {open && <ul>{matches.map(r => <Result key={[r.publisher, r.test, r.effort].join('/')} row={r} />)}</ul>}
    </div>
  );
}

function Results({ profile }) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  return (
    <>
      <p className="bp-coverage">{t('bench.coverage', { tests: profile.families, sources: profile.sources })}</p>
      <p>{t('bench.scope')}</p>
      <p>{t('bench.method')}</p>
      <label className="bp-search">
        <Search size={16} aria-hidden="true" />
        <input type="search" value={search} placeholder={t('bench.find')} aria-label={t('bench.find')}
          onChange={event => setSearch(event.target.value)} />
      </label>
      <div className="bp-results">
        {profile.areas.map(group => <Area group={group} key={group.area} query={query} />)}
        <p role="status">{t('editor.nothingFound')}</p>
      </div>
    </>
  );
}

export default function BenchmarkPanel({ model }) {
  const [open, setOpen] = useState(false);
  const panel = useRef(null);
  const profile = benchmarkProfile(model);
  useLayoutEffect(() => {
    if (open) panel.current?.scrollIntoView({ block: 'start' });
  }, [open]);
  if (!profile) return null;
  return (
    <details ref={panel} className="ms bp" data-testid="public-benchmarks" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <BookOpen size={17} aria-hidden="true" />
        <span>{t('bench.title')} <time>{profile.asOf}</time></span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {open && <Results profile={profile} />}
    </details>
  );
}
