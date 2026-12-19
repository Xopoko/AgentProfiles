import { useCallback, useEffect, useRef, useState } from 'react';
import { normalizeHistory } from '../domain/normalize.js';
import { t } from '../i18n/index.js';

export const HISTORY_PAGE = 100;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Runs of later pages follow the first one; a run already listed is not repeated.
export function appendRuns(list, extra) {
  const seen = new Set(list.map((run) => run?.id));
  return [...list, ...extra.filter((run) => isObject(run) && !seen.has(run.id) && seen.add(run.id))];
}

// Read through the last unfinished run on a poll, or the whole loaded range on refresh.
// New arrivals can shift the old end of that range into the next batch.
export async function readHistoryRange(api, days, previous, background, previousSnapshot) {
  const end = background ? previous.findLastIndex((run) => run.status === 'running') + 1 : previous.length;
  const target = Math.max(HISTORY_PAGE, end);
  const through = previousSnapshot && previous.at(-1)?.id;
  let runs = [];
  let first;
  let limit = Math.min(500, target);
  let offset = 0;
  let restarts = 0;
  do {
    const snapshot = offset && first?.snapshot;
    const raw = await api.history(!offset && !through && limit === HISTORY_PAGE ? days : {
      days, offset, limit, ...(snapshot && { snapshot }),
      ...(!offset && through && { through, ...(background && { reuse: previousSnapshot }) }),
    });
    if (!offset) first = { ...normalizeHistory(raw, days), refreshThrough: raw?.refreshThrough };
    const page = Array.isArray(raw?.recentRuns) ? raw.recentRuns : [];
    const next = appendRuns(runs, page);
    // A shifted page can miss both new arrivals and the old end of the range.
    if (offset && (raw?.snapshot !== first.snapshot || raw?.total !== first.total || next.length < runs.length + page.length)) {
      if (++restarts > 2) throw new Error(t('history.changedTooFast'));
      offset = 0;
      runs = [];
      limit = Math.min(500, target);
      continue;
    }
    runs = next;
    offset += page.length;
    if (!runs.length || page.length < limit || offset >= first.total) break;
    if (!previous.length) break;
    if (first.refreshThrough != null) {
      // If the anchor was deleted, replace just the previously loaded range.
      const remaining = (first.refreshThrough || previous.length) - offset;
      if (remaining <= 0) break;
      limit = Math.min(500, remaining);
      continue;
    }
    // Older bridges have no snapshot. Read until the two pages overlap.
    const overlap = previous.findIndex((run) => run.id === runs.at(-1).id);
    if (overlap >= 0 && overlap >= end - 1) break;
    const remaining = overlap < 0 ? target - runs.length : end - overlap - 1;
    limit = Math.min(500, remaining > 0 ? remaining : HISTORY_PAGE);
  } while (true);
  return { ...first, recentRuns: runs };
}

// Keep the unchanged tail, including runs new arrivals pushed past the first page.
export function joinHistory(current, fresh) {
  const runs = fresh.recentRuns;
  if (current.days !== fresh.days || fresh.refreshThrough === 0 || !runs.length || runs.length >= fresh.total) return fresh;
  const last = current.recentRuns.findIndex((run) => run.id === runs.at(-1).id);
  if (last < 0 || last === current.recentRuns.length - 1) return fresh;
  return { ...fresh, recentRuns: appendRuns(runs, current.recentRuns.slice(last + 1)).slice(0, fresh.total) };
}

export function useHistoryPages(api, days) {
  const [history, setHistory] = useState(() => normalizeHistory(null, days));
  const latest = useRef(history);
  const refreshing = useRef(null);
  const publish = useCallback(next => {
    latest.current = next;
    setHistory(next);
  }, []);
  // A newly picked period starts from its first page, even when rows of it are still on hand
  // because the period picked in between has not answered yet.
  const restart = useRef(days);
  useEffect(() => { restart.current = days; }, [days]);

  const read = useCallback(async (period, background) => {
    const current = latest.current;
    const fromStart = restart.current === period;
    if (fromStart) restart.current = null;
    const previous = !fromStart && current.days === period ? current.recentRuns : [];
    const request = readHistoryRange(api, period, previous, background, current.snapshot);
    refreshing.current = request;
    try {
      const fresh = await request;
      if (refreshing.current === request) publish(fromStart ? fresh : joinHistory(current, fresh));
    } finally {
      if (refreshing.current === request) refreshing.current = null;
    }
  }, [api, publish]);

  const loadMore = useCallback(async (signal) => {
    if (!api?.history) return;
    // Never append to an order being replaced. The poll validates only the
    // rows that were loaded when it started, not a page fetched in parallel.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (refreshing.current) await refreshing.current.catch(() => {});
      const current = latest.current;
      if (signal?.aborted || current.days !== days) return;
      if (refreshing.current) continue;
      const { snapshot, recentRuns } = current;
      if (recentRuns.length >= current.total) return;
      const raw = await api.history({ days, offset: recentRuns.length, limit: HISTORY_PAGE, ...(snapshot && { snapshot }) });
      if (signal?.aborted) return;
      if (refreshing.current || latest.current !== current) continue;
      if (snapshot && raw?.snapshot !== snapshot) {
        await read(days, false);
        continue;
      }
      const page = Array.isArray(raw?.recentRuns) ? raw.recentRuns : [];
      publish({ ...current, recentRuns: appendRuns(recentRuns, page) });
      return;
    }
    throw new Error(t('history.changedTooFast'));
  }, [api, days, publish, read]);

  return { history, read, loadMore };
}
