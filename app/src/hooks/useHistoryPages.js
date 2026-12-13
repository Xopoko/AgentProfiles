import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const HISTORY_PAGE = 100;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Runs of later pages follow the first one; a run already listed is not repeated.
export function appendRuns(list, extra) {
  const seen = new Set(list.map((run) => run?.id));
  return [...list, ...extra.filter((run) => isObject(run) && !seen.has(run.id) && seen.add(run.id))];
}

// New runs push older ones off the first page. Those stay ahead of the pages loaded after it,
// so the list has no gap and its length stays the offset of the next page.
export function carryPushedOff(more, previous, next) {
  if (!more.runs.length || more.days !== next.days || previous?.days !== next.days) return more;
  const kept = new Set(next.recentRuns.map((run) => run?.id));
  const pushed = previous.recentRuns.filter((run) => isObject(run) && !kept.has(run.id));
  return pushed.length ? { days: more.days, runs: appendRuns(pushed, more.runs) } : more;
}

// History shows the first page of runs for its period and the pages «Показать ещё» asked for.
// `first` is the normalized first page; it may belong to another period while that one loads.
export function useHistoryPages(api, days, first) {
  const [more, setMore] = useState({ days, runs: [] });
  const shownFirst = useRef(null);

  useEffect(() => {
    setMore((current) => (current.days === days && !current.runs.length ? current : { days, runs: [] }));
  }, [days]);

  useEffect(() => {
    if (first.days !== days) return;
    const previous = shownFirst.current;
    shownFirst.current = first;
    setMore((current) => carryPushedOff(current, previous, first));
  }, [first, days]);

  const loadMore = useCallback(async (offset, signal) => {
    if (!api?.history) return;
    const raw = await api.history({ days, offset: Math.max(0, Number(offset) || 0), limit: HISTORY_PAGE });
    if (signal?.aborted) return;
    const page = Array.isArray(raw?.recentRuns) ? raw.recentRuns : [];
    setMore((current) => ({ days, runs: appendRuns(current.days === days ? current.runs : [], page) }));
  }, [api, days]);

  const runs = useMemo(() => {
    const extra = more.days === days && first.days === days ? more.runs : [];
    return extra.length ? appendRuns(first.recentRuns, extra) : first.recentRuns;
  }, [first, more, days]);
  const history = useMemo(() => (runs === first.recentRuns ? first : { ...first, recentRuns: runs }), [first, runs]);

  return { runs, history, loadMore };
}
