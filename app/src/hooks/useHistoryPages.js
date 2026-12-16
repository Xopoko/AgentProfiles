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
export async function readHistoryRange(api, days, previous, background) {
  const end = background ? previous.findLastIndex((run) => run.status === 'running') + 1 : previous.length;
  const target = Math.max(HISTORY_PAGE, end);
  let runs = [];
  let first;
  let limit = Math.min(500, target);
  let offset = 0;
  let restarts = 0;
  do {
    const raw = await api.history(!offset && limit === HISTORY_PAGE ? days : { days, offset, limit });
    if (!offset) first = normalizeHistory(raw, days);
    const page = Array.isArray(raw?.recentRuns) ? raw.recentRuns : [];
    const next = appendRuns(runs, page);
    // A shifted page can miss both new arrivals and the old end of the range.
    if (offset && (raw?.total !== first.total || next.length < runs.length + page.length)) {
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
    // The overlap must reach at least the last run we need to refresh.
    const overlap = previous.findIndex((run) => run.id === runs.at(-1).id);
    if (overlap >= 0 && overlap >= end - 1) break;
    const remaining = overlap < 0 ? target - runs.length : end - overlap - 1;
    limit = Math.min(500, remaining > 0 ? remaining : HISTORY_PAGE);
  } while (true);
  return { ...first, recentRuns: runs };
}

// Keep the untouched tail: runs new ones pushed past the read and pages loaded while it was in flight.
export function joinHistory(current, fresh) {
  const runs = fresh.recentRuns;
  if (current.days !== fresh.days || !runs.length || runs.length >= fresh.total) return fresh;
  const last = current.recentRuns.findIndex((run) => run.id === runs.at(-1).id);
  if (last < 0 || last === current.recentRuns.length - 1) return fresh;
  return { ...fresh, recentRuns: appendRuns(runs, current.recentRuns.slice(last + 1)).slice(0, fresh.total) };
}

export function useHistoryPages(api, days) {
  const [history, setHistory] = useState(() => normalizeHistory(null, days));
  const latest = useRef(history);
  useEffect(() => { latest.current = history; }, [history]);
  // A newly picked period starts from its first page, even when rows of it are still on hand
  // because the period picked in between has not answered yet.
  const restart = useRef(days);
  useEffect(() => { restart.current = days; }, [days]);

  const read = useCallback(async (period, background) => {
    const current = latest.current;
    const fromStart = restart.current === period;
    if (fromStart) restart.current = null;
    return readHistoryRange(api, period, !fromStart && current.days === period ? current.recentRuns : [], background);
  }, [api]);

  const loadMore = useCallback(async (offset, signal) => {
    if (!api?.history) return;
    const raw = await api.history({ days, offset, limit: HISTORY_PAGE });
    if (signal?.aborted) return;
    const page = Array.isArray(raw?.recentRuns) ? raw.recentRuns : [];
    setHistory((current) => current.days === days
      ? { ...current, recentRuns: appendRuns(current.recentRuns, page) } : current);
  }, [api, days]);

  return { history, read, setHistory, loadMore };
}
