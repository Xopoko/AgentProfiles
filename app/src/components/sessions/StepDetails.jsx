import React, { useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Clock3, Maximize2, Minimize2 } from 'lucide-react';
import { locale, t } from '../../i18n/index.js';
import { IconButton, KindIcon, color, kindLabel, time } from './elements.jsx';

function Source({ lines }) {
  const view = useRef(null);
  const [range, setRange] = useState([0, 1]);
  useLayoutEffect(() => {
    const node = view.current;
    const update = () => setRange([node.scrollTop / node.scrollHeight, node.clientHeight / node.scrollHeight]);
    const resize = new ResizeObserver(update);
    resize.observe(node);
    node.addEventListener('scroll', update);
    return () => { resize.disconnect(); node.removeEventListener('scroll', update); };
  }, [lines]);
  return (
    <div className="sv-source">
      <pre ref={view} tabIndex={0}>
        {lines.map(({ number, text }, i) => <span className="sv-line" key={i}>
          <b>{number}</b><span>{text}</span>
        </span>)}
      </pre>
      {range[1] < 1 && (
        <div className="sv-minimap" aria-hidden="true" onPointerDown={event => {
          const box = event.currentTarget.getBoundingClientRect();
          view.current.scrollTop = ((event.clientY - box.top) / box.height - range[1] / 2) * view.current.scrollHeight;
        }}>
          <svg width="100%" height="100%" viewBox={`0 0 80 ${lines.length}`} preserveAspectRatio="none">
            {lines.map(({ text }, i) => <rect key={i} x={text.length - text.trimStart().length} y={i}
              width={text.trim().length} height=".65" fill="currentColor" />)}
          </svg>
          <i style={{ top: range[0] * 100 + '%', height: range[1] * 100 + '%' }} />
        </div>
      )}
    </div>
  );
}

function Output({ event }) {
  if (event.lines?.length) return <Source lines={event.lines} />;
  if (!event.output) return (
    <p className="sv-no-output" dir="auto">{t(event.pending ? 'sessions.pending' : 'sessions.noOutput')}</p>
  );
  if (event.kind !== 'edit') return <pre tabIndex={0}>{event.output}</pre>;
  return (
    <pre tabIndex={0}>{event.output.split('\n').map((line, i) => (
      <span className="sv-line" key={i} data-change={line[0]}>{line}{'\n'}</span>
    ))}</pre>
  );
}

export function StepDetails({ event, expanded, toggle }) {
  const { kind, at, title, path, failed, pending, durationMs, truncated, exitCode, command } = event;
  const Status = pending ? Clock3 : failed ? AlertCircle : Check;
  const status = t(pending ? 'sessions.pending' : failed ? 'runs.failed' : 'runs.completed');
  const duration = Number.isFinite(durationMs) && new Intl.NumberFormat(locale(), {
    style: 'unit', unit: durationMs >= 1000 ? 'second' : 'millisecond', maximumFractionDigits: 2,
  }).format(durationMs >= 1000 ? durationMs / 1000 : durationMs);

  return (
    <section className="sv-panel sv-detail" style={{ '--kind': color(kind) }}>
      <header className="sv-bar">
        <KindIcon kind={kind} size={18} />
        <h3>{kindLabel(kind)}</h3>
        <time>{time(at)}</time>
        {duration && <span>{duration}</span>}
        <span className="ap-grow" />
        {truncated && <span className="sv-truncated">{t('sessions.truncated')}</span>}
        <span className="sv-result" data-state={failed ? 'failed' : pending ? 'pending' : 'done'} title={status}>
          <Status size={15} aria-label={status} />
          {exitCode != null && exitCode !== 0 ? t('sessions.exit', { code: exitCode }) : status}
        </span>
        <IconButton name={expanded ? 'collapse' : 'expand'} icon={expanded ? Minimize2 : Maximize2} onClick={toggle} />
      </header>
      <div className="sv-evidence" key={event.id} dir="ltr">
        {(path || title !== command) && <strong title={path || title}>{path || title}</strong>}
        {command && <pre className="sv-command" tabIndex={0}>{command}</pre>}
        <Output event={event} />
      </div>
    </section>
  );
}

const ROW = 36;
export function Steps({ events, index, select, highlight }) {
  const view = useRef(null);
  const [first, setFirst] = useState(0);
  useLayoutEffect(() => {
    const node = view.current;
    const reveal = () => {
      const top = index * ROW;
      if (top < node.scrollTop || top + ROW > node.scrollTop + node.clientHeight) {
        node.scrollTop = Math.max(0, top - Math.floor(node.clientHeight / ROW / 2) * ROW);
      }
      setFirst(Math.floor(node.scrollTop / ROW));
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(node);
    reveal();
    return () => observer.disconnect();
  }, [index, events]);
  const start = Math.max(0, first - 8);
  return (
    <section className="sv-panel sv-steps">
      <header className="sv-bar">
        <h3>{t('sessions.steps')}</h3>
        <span>{events.length}</span>
      </header>
      <div className="sv-scroll" ref={view} onScroll={e => setFirst(Math.floor(e.currentTarget.scrollTop / ROW))}>
        <div style={{ height: events.length * ROW, paddingTop: start * ROW }}>
          {events.slice(start, start + 64).map((event, row) => {
            const i = start + row;
            return (
              <button type="button" className="sv-row" key={event.id} style={{ height: ROW }}
                aria-current={index === i} data-muted={Boolean(highlight && highlight !== event.kind)}
                onClick={() => select(i)} title={event.path || event.title}>
                <span>{i + 1}</span>
                <KindIcon kind={event.kind} />
                <b>{kindLabel(event.kind)}</b>
                <bdi>{event.title}</bdi>
                {event.failed && <AlertCircle size={14} color="var(--danger)" aria-label={t('runs.failed')} />}
                {event.pending && <Clock3 size={14} aria-label={t('sessions.pending')} />}
                <time>{time(event.at)}</time>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
