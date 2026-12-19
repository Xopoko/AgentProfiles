import { useEffect, useMemo, useState } from 'react';
import { isIssue, runMatcher } from '../../../launcher/core/run-search.mjs';
import { mergeRuns } from '../domain/selection.js';
import { locale, t } from '../i18n/index.js';
import { HISTORY_PAGE, appendRuns } from './useHistoryPages.js';

// Read enough matching rows for the part of the list the user has revealed.
// Reuse a prefix only within one snapshot. Polls replace the whole visible
// range together, so an open inspector on a later page keeps its selection.
async function readMatches(request, target, previous, signal) {
  let page = previous;
  do {
    const offset = page?.recentRuns.length || 0;
    const next = await window.api.history({ ...request, offset, limit: Math.min(500, target - offset) });
    if (signal.aborted) return;
    if (next.snapshot !== request.snapshot) throw Object.assign(new Error(t('history.changedTooFast')), { expired: true });
    page = offset ? { ...page, recentRuns: appendRuns(page.recentRuns, next.recentRuns) } : next;
    if (page.recentRuns.length <= offset && offset < page.total) throw new Error(t('runs.readError'));
  } while (page.recentRuns.length < Math.min(page.total, target));
  return page;
}

function useReportMatches(request, limit) {
  const [results, setResults] = useState(null);
  const [failure, setFailure] = useState(null);
  const target = Math.ceil(limit / HISTORY_PAGE) * HISTORY_PAGE;
  const sameFilter = Boolean(request && results && request.days === results.request.days
    && request.filter.query === results.request.filter.query && request.filter.issues === results.request.filter.issues);
  const page = sameFilter ? results.page : null;
  const sameRequest = results?.request === request;
  const error = failure?.request === request ? failure.error : null;
  const pending = Boolean(request && !error && (!sameRequest || (results.target < target && page.recentRuns.length < page.total)));

  useEffect(() => {
    if (!request) { setResults(null); setFailure(null); return; }
    if (!pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const next = await readMatches(request, target, sameRequest ? page : null, signal);
        if (!signal.aborted) setResults({ request, target, page: next });
      } catch (error) {
        if (!signal.aborted) setFailure({ request, error });
      }
    }, !sameFilter && request.filter.query ? 120 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request, pending, target, sameFilter, sameRequest, page]);

  return { page, pending, error, retry: () => setFailure(null) };
}

// Live work belongs at the top even if the corresponding report is on a later
// page. Search only the stored rows on the server, without affecting the charts.
export function useRunSearch({ query, scope, limit, runs, history, scheme, catalog, total, onLoadMore, onRefresh }) {
  const text = query.trim();
  const issues = scope === 'issues';
  const activeOnly = scope === 'running';
  const live = useMemo(() => runs.filter(run => run.status === 'running'), [runs]);
  const liveKey = JSON.stringify(live.map(run => run.id).sort());
  const language = locale();
  const labels = useMemo(() => ({
    sources: Object.fromEntries(scheme.sources.map(s => [s.id, s.name])),
    models: Object.fromEntries(catalog.models.map(m => [m.id, m.label])),
  }), [scheme.sources, catalog.models, language]);
  const match = useMemo(() => runMatcher({ query: text, ...labels }), [text, labels]);
  const running = useMemo(() => live.filter(match), [live, match]);
  const incomplete = history?.snapshot && history.recentRuns.length < history.total;
  const remote = Boolean(incomplete && (text || issues));
  const request = useMemo(() => remote ? {
    days: history.days, snapshot: history.snapshot,
    filter: { query: text, issues, liveIds: JSON.parse(liveKey), ...labels },
  } : null, [remote, history?.days, history?.snapshot, text, issues, liveKey, labels]);

  const { page, pending, error, retry } = useReportMatches(request, issues ? limit : Math.max(1, limit - running.length));
  const filtered = useMemo(() => {
    if (page) return mergeRuns({ running }, page.recentRuns, scheme);
    return text ? runs.filter(match) : runs;
  }, [page, scheme, text, runs, match, running]);
  const problems = useMemo(() => filtered.filter(isIssue), [filtered]);
  const visible = activeOnly ? running : issues ? problems : filtered;
  const issueCount = page?.counts.issues ?? (!text && history?.issueCount != null ? history.issueCount : problems.length);
  const allCount = page ? page.counts.all + running.length : text ? filtered.length : Math.max(runs.length, total || 0);
  const unknown = request && !page;
  const placeholder = pending ? '…' : '—';

  return {
    visible,
    count: activeOnly || unknown ? visible.length : issues ? issueCount : allCount,
    counts: {
      all: unknown && text ? placeholder : allCount,
      running: running.length,
      issues: unknown && text ? placeholder : issueCount,
    },
    pending: pending && !activeOnly,
    error: activeOnly ? null : error,
    retry: error?.expired ? onRefresh : retry,
    remoteMore: !activeOnly && page && page.recentRuns.length < page.total,
    loadMore: activeOnly || issues || text ? null : onLoadMore,
  };
}
