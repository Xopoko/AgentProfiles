import React from 'react';
import { ViewportPortal } from '@xyflow/react';
import { Workflow } from 'lucide-react';
import { COLUMNS } from '../domain/layout.js';

// All executors in a level share one fallback. A single junction avoids
// implying that each executor has its own exclusive destination.
function Junction({ from, to, top, bottom, primary }) {
  if (!from.length || !to.length) return null;
  const mid = (top + bottom) / 2;
  const radius = Math.min(16, (bottom - top) / 4);
  const left = Math.min(...from, ...to);
  const right = Math.max(...from, ...to);
  const bendSize = Math.min(radius, (right - left) / 2);
  const port = (x, y) => {
    const dy = y < mid ? -radius : radius;
    const dx = bendSize;
    const stem = `M${x} ${y} V${mid + dy}`;
    if (!dx) return `${stem} V${mid}`;
    const bend = (d) => ` Q${x} ${mid} ${x + d} ${mid}`;
    if (x === left) return stem + bend(dx);
    if (x === right) return stem + bend(-dx);
    return stem + bend(dx) + stem + bend(-dx);
  };
  return (
    <g className={primary ? 'junction primary' : 'junction'}>
      {from.length === 1 && from[0] > left && from[0] < right ? (
        <path d={`M${left + bendSize} ${mid} H${from[0] - bendSize} M${from[0] + bendSize} ${mid} H${right - bendSize}`} />
      ) : <path d={`M${left + bendSize} ${mid} H${right - bendSize}`} />}
      {from.map((x) => (
        <g key={x}>
          <path d={port(x, top)} />
          <circle cx={x} cy={top} r={primary ? 5.5 : 4.5} />
        </g>
      ))}
      {to.map((x) => (
        <g key={x}>
          <path d={port(x, primary ? bottom : bottom - 8)} />
          {!primary && <path d={`M${x - 4} ${bottom - 12} l4 4 4 -4`} />}
          <circle cx={x} cy={bottom} r={primary ? 5.5 : 4.5} />
        </g>
      ))}
    </g>
  );
}

export function Routes({ meta, dragging }) {
  const { grid, levelRects, outputs, hasOrchestrators } = meta;
  const { width, gap, rail, orchHeight } = grid;
  const centers = Array.from({ length: COLUMNS }, (_, i) => rail + width / 2 + i * (width + gap));
  const head = orchHeight / 2;
  return (
    <ViewportPortal>
      <svg className="route-lines" width={meta.width} height={meta.height} aria-hidden="true">
        {levelRects.map((level, index) => {
          const prev = levelRects[index - 1];
          const from = prev ? centers.slice(0, prev.count === 0 ? 1 : prev.count % COLUMNS || COLUMNS) : outputs;
          const to = centers.slice(0, level.count || 1);
          const start = prev ? prev.y + prev.h / 2 : head;
          const end = level.y + level.h / 2;
          return (
            <g key={level.id}>
              {(prev || hasOrchestrators) && (
                <path className={level.primary ? 'rail primary' : 'rail'}
                  d={`M42 ${start + (prev ? 12 : 17)} V${end - 12}`} />
              )}
              {!dragging && <Junction from={from} to={to} primary={level.primary}
                top={prev ? prev.y + prev.h : orchHeight} bottom={level.y} />}
            </g>
          );
        })}
      </svg>
      {hasOrchestrators && (
        <div className="orch-caption" style={{ height: orchHeight }}>
          <span><Workflow size={18} /></span>Оркестраторы
        </div>
      )}
    </ViewportPortal>
  );
}
