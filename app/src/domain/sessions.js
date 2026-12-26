export function sessionForRun(run, parent = false) {
  const agent = parent ? run.orchestrator : run.agent;
  const threadId = parent ? run.parentThreadId : run.threadId;
  const provider = agent === 'codex' ? 'codex' : ['claude', 'claude-code'].includes(agent) ? 'claude' : null;
  if (!provider || !threadId) return null;
  return { threadId, provider, live: run.status === 'running' };
}

// Work in unit steps. A change of category turns the path clockwise in screen coordinates.
export function trajectory(events) {
  const points = [{ x: 0, y: 0 }];
  let x = 0, y = 0, dx = 1, dy = 0;
  let left = 0, right = 0, top = 0, bottom = 0;
  const counts = new Map();
  for (const [i, event] of events.entries()) {
    if (i && events[i - 1].kind !== event.kind) [dx, dy] = [-dy, dx];
    x += dx;
    y += dy;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    points.push({ x, y });
    counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
  }
  return { points, left, top, width: right - left, height: bottom - top, counts: [...counts].sort((a, b) => b[1] - a[1]) };
}

// Repeated clicks cycle backwards through overlapping passes.
export function nearestStep(points, x, y, radius, selected) {
  let best = radius;
  const hits = [];
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i], b = points[i + 1];
    const distance = Math.hypot(
      Math.max(0, Math.min(a.x, b.x) - x, x - Math.max(a.x, b.x)),
      Math.max(0, Math.min(a.y, b.y) - y, y - Math.max(a.y, b.y)),
    );
    if (distance > best) continue;
    if (distance < best) hits.length = 0;
    best = distance;
    hits.push(i);
  }
  return hits[hits.indexOf(selected) + 1] ?? hits[0];
}
