import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CircleHelp, Focus, Minus, Plus } from 'lucide-react';
import { t } from '../../i18n/index.js';
import { nearestStep, trajectory } from '../../domain/sessions.js';
import { kindLabel, color, IconButton } from './elements.jsx';

const home = { x: 0, y: 0, zoom: 1 };

export function Trajectory({ events, index, select, highlight, setHighlight }) {
  const box = useRef(null);
  const drag = useRef(null);
  const [offset, setOffset] = useState(home);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const route = useMemo(() => trajectory(events), [events]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize(entry.contentRect));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const step = Math.min(size.width / Math.max(4, route.width), size.height / Math.max(4, route.height)) * .8 * offset.zoom;
  const x = size.width / 2 - (route.left + route.width / 2) * step + offset.x;
  const y = size.height / 2 - (route.top + route.height / 2) * step + offset.y;
  const weight = Math.max(2, Math.min(7, step * .26));
  const point = route.points[index + 1];
  const paths = useMemo(() => {
    const groups = [];
    // One path for each straight run. Preserve paint order at crossings.
    for (let i = 0; i < events.length;) {
      const start = i;
      const { kind } = events[i];
      while (i < events.length && events[i].kind === kind && (i <= index) === (start <= index)) i++;
      const a = route.points[start], b = route.points[i];
      groups.push(
        <path key={start} d={`M${a.x} ${a.y}L${b.x} ${b.y}`} stroke={color(kind)} vectorEffect="non-scaling-stroke"
          opacity={highlight && highlight !== kind ? .1 : start > index ? .18 : 1} />
      );
    }
    return groups;
  }, [events, route, highlight, index]);

  function zoom(factor) {
    const scale = Math.max(1, Math.min(8, offset.zoom * factor));
    setOffset(scale === 1 ? home : { x: offset.x * factor, y: offset.y * factor, zoom: scale });
  }
  function pointerDown(event) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { px: event.clientX, py: event.clientY, offset };
  }
  function pointerMove(event) {
    const start = drag.current;
    if (!start || offset.zoom === 1) return;
    const dx = event.clientX - start.px, dy = event.clientY - start.py;
    if (Math.hypot(dx, dy) > 3) start.moved = true;
    if (start.moved) setOffset({ ...start.offset, x: start.offset.x + dx, y: start.offset.y + dy });
  }
  function pointerUp(event) {
    const start = drag.current;
    drag.current = null;
    if (!start || start.moved || !step) return;
    const bounds = box.current.getBoundingClientRect();
    const hit = nearestStep(route.points, (event.clientX - bounds.left - x) / step,
      (event.clientY - bounds.top - y) / step, 11 / step, index);
    if (hit !== undefined) select(hit);
  }

  return (
    <section className="sv-panel sv-map">
      <header className="sv-bar">
        <h3>{t('sessions.map')}</h3>
        <span tabIndex={0} role="img" aria-label={t('sessions.mapHint')} title={t('sessions.mapHint')}>
          <CircleHelp size={15} />
        </span>
        <span className="ap-grow" />
        <IconButton name="zoomOut" icon={Minus} disabled={offset.zoom === 1} onClick={() => zoom(.5)} />
        <IconButton name="reset" icon={Focus} onClick={() => setOffset(home)} />
        <IconButton name="zoomIn" icon={Plus} disabled={offset.zoom === 8} onClick={() => zoom(2)} />
      </header>
      <div className="sv-plot" ref={box} data-zoomed={offset.zoom > 1}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={() => { drag.current = null; }}>
        <svg width="100%" height="100%" role="img" aria-label={t('sessions.mapHint')}>
          <g transform={`translate(${x} ${y}) scale(${step})`} strokeWidth={weight} strokeLinecap="round" fill="none">
            {paths}
          </g>
          <circle cx={x} cy={y} r={weight * .8 + 1} stroke="var(--text)" strokeWidth="2" fill="var(--surface)" />
          <g transform={`translate(${x + point.x * step} ${y + point.y * step})`} fill={color(events[index].kind)}>
            <circle r="13" opacity=".19" />
            <rect x="-6" y="-6" width="12" height="12" rx="3" stroke="var(--surface)" strokeWidth="2" />
          </g>
        </svg>
      </div>
      <div className="sv-legend">
        {route.counts.map(([kind, count]) => (
          <button key={kind} aria-pressed={kind === highlight} onClick={() => setHighlight(kind === highlight ? null : kind)}
            style={{ '--kind': color(kind) }}>
            <i />{kindLabel(kind)} <b>{count}</b>
          </button>
        ))}
      </div>
    </section>
  );
}
