import React, { useMemo } from 'react';
import {
  RefreshCw,
  CreditCard,
  KeyRound,
  Server,
  Lock,
  Zap,
  ArrowUpRight,
  Activity,
  AlertTriangle,
  RotateCcw,
  ArrowRightLeft,
} from 'lucide-react';
import {
  agentLabel,
  executorDisplayTitle,
  getMainLockState,
  modelLabel,
  SOURCE_KINDS,
} from '../domain/catalog.js';
import {
  formatCountdown,
  formatElapsed,
  formatShortDateTime,
  formatTimeHM,
  getSourceUsage,
  shortFolderName,
  windowLabel,
} from '../domain/format.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';

const KIND_ICON = {
  subscription: CreditCard,
  api: KeyRound,
  local: Server,
};

const COUNTER_LABELS = {
  requests: 'запросов',
  routed: 'перенаправлено',
  fallbacks: 'переездов',
  blocked: 'ограничено',
  errors: 'ошибок',
  active: 'активно',
  local: 'локально',
};

export function MonitoringView({
  scheme,
  status,
  statusUpdatedAt,
  statusLoading,
  statusError,
  recentEvents,
  catalog,
  onRefreshStatus,
  onSelectSourceOnScheme,
  nowMs,
}) {
  const sources = scheme?.sources || [];
  const running = status?.running || [];
  const services = status?.services || {};

  const executorMap = useMemo(() => {
    const map = new Map();
    for (const lvl of scheme?.subagents?.levels || []) {
      for (const ex of lvl.executors || []) {
        map.set(ex.id, ex);
      }
    }
    return map;
  }, [scheme]);

  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);

  const secondsAgo = statusUpdatedAt ? Math.max(0, Math.floor((nowMs - statusUpdatedAt) / 1000)) : null;

  // Services strip entries: gateway, strata, ollama (+ any extra keys)
  const serviceList = useMemo(() => {
    const items = [];
    const gw = services.gateway || { up: false };
    const gwCounters = [];
    if (gw.requests && typeof gw.requests === 'object') {
      const r = gw.requests;
      if (typeof r.anthropic === 'number') gwCounters.push(`Anthropic: ${r.anthropic}`);
      if (typeof r.moved === 'number' && r.moved > 0) gwCounters.push(`переездов: ${r.moved}`);
      if (typeof r.local === 'number' && r.local > 0) gwCounters.push(`локально: ${r.local}`);
    } else {
      for (const [k, v] of Object.entries(gw)) {
        if (k !== 'up' && k !== 'error' && k !== 'model' && typeof v === 'number') {
          gwCounters.push(`${COUNTER_LABELS[k] || k}: ${v}`);
        }
      }
    }

    items.push({
      id: 'gateway',
      name: 'Шлюз лимитов',
      up: Boolean(gw.up),
      meta: gwCounters.length ? gwCounters.join(' · ') : gw.up ? 'работает' : 'остановлен',
    });

    const strata = services.strata || { up: Boolean(status?.sources?.strata?.ok) };
    const strataModel = strata.model || status?.sources?.strata?.model || null;
    items.push({
      id: 'strata',
      name: 'Strata',
      up: Boolean(strata.up),
      meta: strata.up ? strataModel || 'работает' : 'остановлена',
    });

    const ollama = services.ollama || { up: Boolean(status?.sources?.ollama?.ok) };
    const ollamaModel = ollama.model || status?.sources?.ollama?.model || null;
    items.push({
      id: 'ollama',
      name: 'Ollama',
      up: Boolean(ollama.up),
      meta: ollama.up ? ollamaModel || 'работает' : 'не запущена',
    });

    for (const [key, val] of Object.entries(services)) {
      if (['gateway', 'strata', 'ollama'].includes(key)) continue;
      items.push({
        id: key,
        name: key,
        up: Boolean(val?.up),
        meta: val?.model || (val?.up ? 'работает' : 'остановлен'),
      });
    }
    return items;
  }, [services, status]);

  // Combine 24h history events + any active exhausted/reset info
  const events24h = useMemo(() => {
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    const list = (recentEvents || []).filter((e) => {
      if (!e.at) return true;
      const t = new Date(e.at).getTime();
      return Number.isNaN(t) || t >= cutoff;
    });
    return list.slice(0, 30);
  }, [recentEvents, nowMs]);

  return (
    <div className="page-scroll" data-testid="monitoring-view">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h1>Мониторинг</h1>
            <p className="page-sub">Состояние источников, сервисов и работающих агентов</p>
          </div>
          <div className="page-actions">
            <span className="freshness">
              {secondsAgo !== null ? `обновлено ${secondsAgo} с назад` : 'загрузка…'}
            </span>
            <button
              type="button"
              className={`btn btn-sm ${statusLoading ? 'is-spinning' : ''}`}
              disabled={statusLoading}
              onClick={onRefreshStatus}
            >
              <RefreshCw size={13} />
              Обновить
            </button>
          </div>
        </div>

        {statusError && (
          <div className="notice notice-error">
            <AlertTriangle size={15} />
            <span>Не удалось обновить состояние: {statusError}</span>
          </div>
        )}

        {/* Services strip */}
        <section className="mon-section" aria-label="Сервисы">
          <div className="services-strip">
            {serviceList.map((svc) => (
              <div key={svc.id} className={`service-pill ${svc.up ? 'is-up' : 'is-down'}`}>
                <span className="svc-dot" aria-hidden="true" />
                <strong className="svc-name">{svc.name}</strong>
                <span className="svc-meta">{svc.meta}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Source cards grid */}
        <section className="mon-section" aria-label="Источники">
          <div className="sec-header">
            <h2>Источники</h2>
            <span className="sec-count">{sources.length}</span>
          </div>

          {sources.length === 0 ? (
            <div className="empty-panel">В схеме пока нет источников.</div>
          ) : (
            <div className="sources-grid">
              {sources.map((src) => {
                const st = status?.sources?.[src.id] || null;
                const usage = getSourceUsage(src, st, nowMs);
                const Icon = KIND_ICON[src.kind] || CreditCard;
                const mainLock = getMainLockState(src, st);
                const windows = st?.ok !== false && Array.isArray(st?.windows) ? st.windows : [];
                const plan = st?.plan || SOURCE_KINDS[src.kind]?.label || src.kind;

                return (
                  <article
                    key={src.id}
                    className={[
                      'mon-source-card',
                      src.off && 'is-off',
                      usage.exhausted && !src.off && 'is-exhausted',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    data-testid={`mon-source-${src.id}`}
                  >
                    <div className="mon-src-head">
                      <span className="source-kind-icon">
                        <Icon size={15} strokeWidth={1.8} />
                      </span>
                      <div className="mon-src-title">
                        <strong>{src.name}</strong>
                        <span>{plan}</span>
                      </div>
                      <button
                        type="button"
                        className="icon-btn xs"
                        title="Показать на схеме"
                        aria-label={`Показать ${src.name} на схеме`}
                        onClick={() => onSelectSourceOnScheme(src.id)}
                      >
                        <ArrowUpRight size={14} />
                      </button>
                    </div>

                    <div className="mon-src-body">
                      {src.kind === 'local' ? (
                        <div className="mon-local-info">
                          <span className={`foot-dot tone-${st?.ok ? 'ok' : 'unknown'}`} />
                          <span>
                            {st?.ok
                              ? `${st.model || 'работает'}${st.family ? ` · ${st.family}` : ''}`
                              : st?.error || 'сервер не отвечает'}
                          </span>
                        </div>
                      ) : windows.length > 0 ? (
                        <div className="mon-meters">
                          {windows.map((w, idx) => {
                            const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent ?? 0)));
                            const tone = pct >= 100 || usage.exhausted ? 'danger' : pct >= 80 ? 'warn' : 'ok';
                            return (
                              <div className="mon-meter" key={`${w.name}-${idx}`}>
                                <div className="mon-meter-top">
                                  <span>{windowLabel(w.name, w.group)}</span>
                                  <strong className={`tone-${tone}`}>{pct}%</strong>
                                </div>
                                <div className="meter-bar">
                                  <span
                                    className={`meter-bar-fill tone-${tone}`}
                                    style={{ width: `${Math.max(2, pct)}%` }}
                                  />
                                </div>
                                {w.resetsAt && (
                                  <div className="mon-meter-reset">
                                    Сброс {formatCountdown(w.resetsAt, nowMs)}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="mon-unknown">
                          {src.kind === 'api' && src.keyEnv
                            ? `Переменная: ${src.keyEnv}`
                            : st?.error || 'Нет данных'}
                        </div>
                      )}

                      {usage.exhausted && (
                        <div className="mon-exhausted">
                          Исчерпан · освободится {formatCountdown(usage.exhaustedUntil, nowMs)}
                        </div>
                      )}
                    </div>

                    <div className="mon-src-foot">
                      {st?.resetCredits != null && (
                        <span className="mon-credits">Кредиты ресета: {st.resetCredits}</span>
                      )}
                      {src.kind === 'subscription' && (
                        <span
                          className={`source-resets ${mainLock.locked ? 'is-locked' : src.resets ? 'is-auto' : ''}`}
                          title={mainLock.locked ? mainLock.hint : undefined}
                        >
                          {mainLock.locked ? <Lock size={11} /> : <Zap size={11} />}
                          <span>
                            {mainLock.locked
                              ? mainLock.label
                              : src.resets
                                ? 'ресеты: авто'
                                : 'ресеты: вручную'}
                          </span>
                        </span>
                      )}
                      {src.off && <span className="source-off-tag">выкл</span>}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Running agents */}
        <section className="mon-section" aria-label="Сейчас работают">
          <div className="sec-header">
            <h2>Сейчас работают</h2>
            <span className="sec-count">{running.length}</span>
          </div>

          <div className="panel-card">
            {running.length === 0 ? (
              <div className="empty-inline">
                <Activity size={16} />
                <span>Сейчас субагенты не запущены</span>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table" data-testid="running-table">
                  <thead>
                    <tr>
                      <th>Исполнитель</th>
                      <th>Задача</th>
                      <th>Проект</th>
                      <th>Модель</th>
                      <th className="num">Время</th>
                      <th>Оркестратор</th>
                    </tr>
                  </thead>
                  <tbody>
                    {running.map((run) => {
                      const ex = executorMap.get(run.executor);
                      const src = ex ? sourceMap.get(ex.source) : null;
                      const execTitle = ex
                        ? executorDisplayTitle(ex, src, catalog)
                        : run.executor || agentLabel(run.agent, catalog);
                      return (
                        <tr key={run.id} data-testid={`running-row-${run.id}`}>
                          <td>
                            <div className="cell-agent">
                              <AgentGlyph agentId={run.agent || ex?.agent} size={13} />
                              <span>{execTitle}</span>
                            </div>
                          </td>
                          <td className="cell-task" title={run.task || ''}>
                            {run.task || '—'}
                          </td>
                          <td className="cell-folder" title={run.cwd || ''}>
                            {shortFolderName(run.cwd)}
                          </td>
                          <td>
                            <span className="tag">{modelLabel(run.model, catalog)}</span>
                          </td>
                          <td className="num mono-num">{formatElapsed(run.startedAt, nowMs)}</td>
                          <td className="cell-muted">
                            {run.orchestrator === 'claude'
                              ? 'Claude Code'
                              : run.orchestrator === 'codex'
                                ? 'Codex'
                                : run.orchestrator || '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* Recent events (24h) */}
        <section className="mon-section" aria-label="События за 24 часа">
          <div className="sec-header">
            <h2>События</h2>
            <span className="sec-sub">последние 24 часа</span>
          </div>

          <div className="panel-card">
            {events24h.length === 0 ? (
              <div className="empty-inline">
                <span>За последние 24 часа ограничений, ресетов и переездов не было</span>
              </div>
            ) : (
              <ul className="events-list" data-testid="events-list">
                {events24h.map((ev) => {
                  const EvIcon =
                    ev.type === 'reset'
                      ? RotateCcw
                      : ev.type === 'limit'
                        ? AlertTriangle
                        : ArrowRightLeft;
                  const typeLabel =
                    ev.type === 'reset'
                      ? 'Ресет'
                      : ev.type === 'limit'
                        ? 'Лимит'
                        : 'Переезд';
                  const srcName = ev.source ? sourceMap.get(ev.source)?.name || ev.source : null;
                  return (
                    <li key={ev.id} className="event-row">
                      <span className={`event-badge is-${ev.type}`}>
                        <EvIcon size={12} />
                        {typeLabel}
                      </span>
                      <span className="event-main">
                        {ev.from && ev.to ? (
                          <strong>
                            {ev.from} → {ev.to}
                          </strong>
                        ) : srcName ? (
                          <strong>{srcName}</strong>
                        ) : ev.executor ? (
                          <strong>{ev.executor}</strong>
                        ) : null}
                        {ev.detail && <span className="event-detail">{ev.detail}</span>}
                      </span>
                      <span className="event-time" title={formatShortDateTime(ev.at)}>
                        {formatTimeHM(ev.at)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
