import React, { useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Pause, Play, Radio, ScrollText } from 'lucide-react';
import { t } from '../../i18n/index.js';
import { IconButton, color } from './elements.jsx';
import { Trajectory } from './Trajectory.jsx';
import { StepDetails, Steps } from './StepDetails.jsx';
import { useSessionLog } from './useSessionLog.js';

function Scrubber({ events, index, select }) {
  const gradient = useMemo(() => {
    const stops = [];
    for (let i = 0; i < events.length;) {
      const start = i;
      const { kind } = events[i];
      while (i < events.length && events[i].kind === kind) i++;
      stops.push(`${color(kind)} ${100 * start / events.length}% ${100 * i / events.length}%`);
    }
    return `linear-gradient(to right, ${stops.join(', ')})`;
  }, [events]);
  const label = t('sessions.step', { n: index + 1, total: events.length });
  return (
    <>
      <input type="range" dir="ltr" min={0} max={events.length - 1} value={index} aria-label={t('sessions.steps')}
        aria-valuetext={label} onChange={event => select(event.target.valueAsNumber)}
        style={{ '--strip': gradient }} />
      <span>{label}</span>
    </>
  );
}

export function SessionPlayer({ ref, session, visible, live, heading }) {
  const [following, setFollowing] = useState(Boolean(live));
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(2);
  const [highlight, setHighlight] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const { events, progress, partial, error, refresh } = useSessionLog(session.id, visible, following);
  useImperativeHandle(ref, () => ({ refresh }), [refresh]);
  const last = events.length - 1;
  const index = selectedId === null ? last : Math.max(0, events.findIndex(item => item.id === selectedId));
  const event = events[index];
  const loaded = progress === 1;
  function select(step) {
    setPlaying(false);
    setFollowing(false);
    setSelectedId(events[Math.max(0, Math.min(step, last))].id);
  }
  function togglePlay() {
    if (playing) return setPlaying(false);
    setFollowing(false);
    setSelectedId(events[index === last ? 0 : index].id);
    setPlaying(true);
  }
  function toggleFollow() {
    setPlaying(false);
    setSelectedId(following ? event?.id ?? null : null);
    setFollowing(!following);
  }
  useEffect(() => {
    if (!playing || !visible || !loaded) return;
    if (index >= last) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => setSelectedId(events[index + 1].id), 1000 / speed);
    return () => clearTimeout(timer);
  }, [playing, index, last, visible, loaded, speed, events]);

  useEffect(() => {
    if (!visible || !loaded || !event) return;
    const onKey = e => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey ||
        e.target.closest('input, select, textarea, [role="tab"]') ||
        document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
      if (e.key === ' ' && !e.target.closest('button')) togglePlay();
      else if (e.key === 'ArrowLeft') select(index - 1);
      else if (e.key === 'ArrowRight') select(index + 1);
      else if (e.key === 'Escape' && expanded) setExpanded(false);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <>
      <header className="sv-title">
        {heading}
        {partial && <span className="sv-truncated" title={t('sessions.partial')}>
          <AlertTriangle size={15} />{t('sessions.truncated')}
        </span>}
        {!session.archived && <button className="ap-button sv-follow" title={t('sessions.followHint')}
          aria-pressed={following} onClick={toggleFollow}>
          <Radio size={17} />{t(following ? 'sessions.following' : 'sessions.follow')}
        </button>}
      </header>
      {error && <p className="sv-warning" role="alert">{t('sessions.missing')}
        <button className="ap-link" onClick={refresh}>{t('app.retry')}</button>
      </p>}
      {!loaded && !error ? (
        <div className="sv-empty" role="status">
          <p>{t('runs.loading')} {Math.floor(progress * 100)}%</p>
          <progress value={progress} />
        </div>
      ) : !event ? !error && (
        <div className="sv-empty" role="status"><ScrollText size={28} />{t('sessions.noSteps')}</div>
      ) : (
        <>
          <div className="sv-stage" data-expanded={expanded}>
            <Trajectory {...{ events, index, select, highlight, setHighlight }} />
            <StepDetails event={event} expanded={expanded} toggle={() => setExpanded(!expanded)} />
            <Steps {...{ events, index, select, highlight }} />
          </div>
          <footer className="sv-transport sv-panel">
            <div className="sv-playback" dir="ltr">
              <IconButton name="previous" icon={ChevronLeft} disabled={!index} onClick={() => select(index - 1)} />
              <IconButton name={playing ? 'pause' : 'play'} icon={playing ? Pause : Play} className="icon-btn sv-play"
                disabled={!last} onClick={togglePlay} />
              <IconButton name="next" icon={ChevronRight} disabled={index === last} onClick={() => select(index + 1)} />
            </div>
            <select aria-label={t('sessions.speed')} title={t('sessions.speed')} value={speed}
              onChange={e => setSpeed(Number(e.target.value))}>
              {[1, 2, 5, 10, 25].map(n => <option value={n} key={n}>{n}×</option>)}
            </select>
            <Scrubber {...{ events, index, select }} />
          </footer>
        </>
      )}
    </>
  );
}
