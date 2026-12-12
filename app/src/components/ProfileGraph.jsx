import React, { useLayoutEffect, useRef, useState } from 'react';
import { Activity, ChevronRight, Ellipsis, Layers, Minus, Network, Plus, Server, Settings2, UserRound, WandSparkles, Workflow } from 'lucide-react';
import { agentLabel, modelLabel } from '../domain/catalog.js';
import { LEADERS } from '../domain/selection.js';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import { RunInspector } from './RunsView.jsx';
import { SelectionPanel } from './SelectionPanel.jsx';
import { AccountBalance } from './AccountBalance.jsx';
import './ProfileGraph.css';

function connection(x, y, tx, ty, mid, bend = 16) {
  const d = Math.sign(tx - x);
  const r = Math.min(Math.abs(tx - x) / 2, bend, Math.abs(mid - y) / 2, Math.abs(ty - mid) / 2);
  if (!r) return `M${x} ${y}V${ty}`;
  return `M${x} ${y}V${mid - r}Q${x} ${mid} ${x + d * r} ${mid}H${tx - d * r}Q${tx} ${mid} ${tx} ${mid + r}V${ty}`;
}

// Measure just the graph itself. The connectors follow wrapped tags, different account counts and zoom.
function Wires({ signature }) {
  const svg = useRef(null);
  const [lines, setLines] = useState([]);
  useLayoutEffect(() => {
    const root = svg.current.parentElement;
    const hub = root.querySelector('.pg-hub');
    const hosts = [...root.querySelectorAll('.pg-host')];
    const cards = [...root.querySelectorAll('.pg-model')];
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const anchor = (el, bottom) => {
        const box = el.getBoundingClientRect();
        return [
          ((box.left + box.right) / 2 - bounds.left) * root.offsetWidth / bounds.width,
          ((bottom ? box.bottom : box.top) - bounds.top) * root.offsetHeight / bounds.height,
        ];
      };
      const [topX, topY] = anchor(hub, false);
      const [cx, cy] = anchor(hub, true);
      const next = [];
      function add(x, y, tx, ty, d, node) {
        next.push({ x, y, tx, ty, d, active: node.classList.contains('lit') });
      }
      for (const host of hosts) {
        const [x, y] = anchor(host, true);
        add(x, y, topX, topY, connection(x, y, topX, topY, (y + topY) / 2), host);
      }
      const firstY = cards.length && anchor(cards[0], false)[1];
      const mid = (cy + firstY) / 2;
      for (const card of cards) {
        const [x, y] = anchor(card, false);
        let path = connection(cx, cy, x, y, mid);
        if (y > firstY + 2) {
          const rail = 12;
          path = connection(cx, cy, rail, y - 36, mid)
            + connection(rail, y - 36, x, y, y - 20, 10);
        }
        add(cx, cy, x, y, path, card);
      }
      setLines(next.sort((a, b) => Number(a.active) - Number(b.active)));
    };
    const observer = new ResizeObserver(measure);
    for (const item of [root, hub, ...hosts, ...cards]) observer.observe(item);
    measure();
    return () => observer.disconnect();
  }, [signature]);

  return <svg ref={svg} className="pg-wires" aria-hidden="true">
    {lines.map(({ x, y, tx, ty, d, active }, idx) => (
      <g key={idx} className={active ? 'lit' : ''}>
        <path d={d} />
        <circle cx={x} cy={y} r={active ? 4.5 : 3.5} />
        <path d={`M${tx - 4.5} ${ty - 7}l4.5 5 4.5 -5`} />
      </g>
    ))}
  </svg>;
}

function matchesRun(executor, run) {
  if (!run || (run.agent && run.agent !== executor.agent) || (run.source && run.source !== executor.source)) return false;
  return run.executor ? run.executor === executor.id : Boolean(run.source);
}

function ModelCard({ profile, run, sources, catalog, status, nowMs, onNavigate, onTag, onEdit }) {
  const { model, tags, executors } = profile;
  const agents = [...new Set(executors.map((ex) => ex.agent))];
  const efforts = new Set(executors.map((ex) => ex.effort));
  const effort = efforts.size === 1 && executors[0]?.effort;
  const allLocal = executors.every((ex) => sources.get(ex.source)?.kind === 'local');
  const matched = new Set(run?.selection?.tags || []);
  const name = modelLabel(model, catalog);
  const open = () => onNavigate('models', model);
  return (
    <section className={`pg-model${run ? ' lit' : ''}${!profile.enabled ? ' inactive' : ''}`} data-testid={`profile-${model}`}>
      <div className="ap-row">
        <button type="button" className="pg-model-name" onClick={open} title={model}>
          <ModelGlyph modelId={model} catalog={catalog} agentId={agents[0]} size={31} />
          <span><strong>{name}</strong><small>{agents.map((a) => agentLabel(a, catalog)).join(' · ')}{effort && ` · ${effort}`}</small></span>
        </button>
        <button type="button" className="icon-btn" onClick={open} aria-label={`Настроить ${name}`}><Ellipsis size={19} /></button>
      </div>
      <div className="pg-tags">
        {tags.map((tag, index) => (
          <button type="button" className={`ap-tag${matched.has(tag) ? ' match' : ''}`} key={index} onClick={open} title={tag}>
            <span>{tag}</span>
          </button>
        ))}
        <button type="button" className="ap-tag pg-tag-add" onClick={() => onTag(model)} aria-label={`Добавить тег для ${name}`}>
          <Plus size={14} />{!tags.length && 'Тег'}
        </button>
      </div>
      <div className="pg-accounts">
        <div className="ap-row"><span>{allLocal ? 'Сервер' : executors.length > 1 ? 'Источники' : 'Источник'}</span><span>{!allLocal && 'Осталось'}</span></div>
        {executors.map((ex) => {
          const source = sources.get(ex.source);
          const selected = matchesRun(ex, run);
          const Icon = source?.kind === 'local' ? Server : UserRound;
          const sourceName = source?.name || ex.source;
          return (
            <button type="button" key={ex.id} className={`pg-account${selected ? ' actual' : ''}`}
              title={`${agentLabel(ex.agent, catalog)} · ${sourceName}`}
              onClick={() => source ? onNavigate('sources', source.id) : onEdit('executor', ex.id)}>
              <Icon size={16} /><span>{agents.length > 1 && `${agentLabel(ex.agent, catalog)} · `}{sourceName}</span>
              {ex.off ? <small>Выкл.</small> : <AccountBalance {...{ source, status, nowMs, modelId: model }} />}
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function ProfileGraph(props) {
  const { scheme, profiles, runs, runId, catalog, panel, onPanel, onAddModel, onNavigate, onEdit, problems } = props;
  const scroller = useRef(null);
  const map = useRef(null);
  const [manualZoom, setZoom] = useState(null);
  const [fit, setFit] = useState(1);
  const zoom = manualZoom ?? fit;
  useLayoutEffect(() => {
    const viewport = scroller.current;
    const graph = map.current;
    let frame;
    function resize() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const ratio = viewport.clientHeight / Math.max(1, graph.offsetHeight);
        setFit(Math.max(0.8, Math.min(1, Math.floor(ratio * 100) / 100)));
      });
    }
    const observer = new ResizeObserver(resize);
    observer.observe(viewport);
    observer.observe(graph);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);
  const run = panel === 'run' ? runs.find((r) => r.id === runId) || runs[0] : null;
  const sources = new Map((scheme.sources || []).map((s) => [s.id, s]));
  const hosts = (scheme.orchestrators || []).filter((o) => LEADERS.has(o.agent));
  const active = profiles.filter((p) => p.enabled && p.executors.length);
  const current = run && active.find((p) => (!run.model || p.model === run.model) &&
    p.executors.some((ex) => matchesRun(ex, run)));
  const showRun = Boolean(run);
  const options = panel === 'auto' || (panel === 'run' && !run);
  const mode = run?.selection?.mode || (run ? 'legacy' : scheme.rules?.selection?.mode);
  const byTags = mode === 'lead' || mode === 'local';
  const hubLabel = byTags ? 'Автовыбор по тегам' : mode === 'explicit' ? 'Явный выбор' : mode === 'priority' ? 'По приоритету' : 'Маршрутизация';
  const hostActive = (host) => run && [host.agent, host.id].includes(run.orchestrator);
  const signature = JSON.stringify([active.map((p) => p.model), hosts.map((o) => o.id), run?.id, run?.executor, run?.model, run?.orchestrator, current?.model, zoom]);
  const settings = () => onPanel('auto');
  const disabled = scheme.subagents?.enabled === false;
  return (
    <div className={`ap-page pg-page${!showRun && !options ? ' expanded' : ''}`} data-testid="profile-graph">
      <section className="pg-board">
        <div className="ap-row pg-toolbar">
          <button type="button" className="ap-link" onClick={() => onNavigate('agents')}><Network size={17} />Кто запускает<ChevronRight size={14} /></button>
          <div className="ap-grow" />
          <button type="button" className="ap-button" onClick={() => onEdit(null)} data-testid="open-levels"><Layers size={16} />Уровни</button>
          <button type="button" className="ap-button" onClick={() => onAddModel()}><Plus size={18} />Модель</button>
        </div>
        {(disabled || problems?.length > 0) && (
          <button type="button" className="pg-notice" onClick={() => onEdit(null)}>
            {disabled ? 'Маршрутизация выключена' : 'В схеме есть ошибки'} · Открыть настройки
          </button>
        )}
        <div ref={scroller} className="pg-scroll">
          <div className="pg-center">
            <div ref={map} className="pg-map" style={{ zoom, '--count': Math.min(4, active.length) || 1 }}>
              <Wires signature={signature} />
              <div className="pg-hosts">
                {hosts.map((host) => {
                  const first = host.models?.find((m) => !m.off);
                  const off = host.off || sources.get(host.source)?.off;
                  return (
                    <button key={host.id} type="button" onClick={() => onEdit('orchestrator', host.id)}
                      className={`pg-host${hostActive(host) ? ' lit' : ''}${off ? ' inactive' : ''}`}>
                      <AgentGlyph agentId={host.agent} size={31} />
                      <span><strong>{agentLabel(host.agent, catalog)}</strong>
                        <small>{off ? 'Отключён' : first ? modelLabel(first.model, catalog) : 'Модель не задана'}</small>
                      </span>
                      <i className="ap-dot" />
                    </button>
                  );
                })}
                {!hosts.length && <button className="ap-link" type="button" onClick={() => onNavigate('agents')}>Нет подключённых ведущих агентов</button>}
              </div>
              <button className={`pg-hub${showRun || options ? ' lit' : ''}`} type="button" onClick={settings} data-testid="open-selection">
                <span className="pg-mark">{byTags ? <WandSparkles size={22} /> : <Workflow size={21} />}</span>
                <span><strong>{hubLabel}</strong>
                  <small>{mode === 'lead' ? 'Ведущий агент' : mode === 'local' ? 'Локальная модель' : mode === 'explicit' ? 'Модель задана' : mode === 'priority' ? 'Порядок моделей' : showRun ? 'Запись запуска' : 'Настроить выбор по тегам'}</small>
                </span>
                <Settings2 size={17} />
              </button>
              <div className={`pg-grid${active.length > 4 ? ' many' : ''}`}>
                {active.map((profile) => <ModelCard key={profile.model} {...props} profile={profile} sources={sources} run={profile === current ? run : null} />)}
                {!active.length && <button className="ap-button" type="button" onClick={() => onNavigate('models')}>Выбрать модели</button>}
              </div>
            </div>
          </div>
        </div>
        <div className="ap-row pg-footer">
          <div className="pg-group">
            <button type="button" onClick={() => onPanel(options ? 'none' : 'auto')} aria-pressed={options}><Workflow size={16} />Настройка</button>
            <button type="button" onClick={() => onNavigate('graph', runs[0]?.id)} aria-pressed={showRun} disabled={!runs.length}>
              <Activity size={17} />{runs[0]?.status === 'running' ? 'В работе' : 'Запуски'}
            </button>
          </div>
          <div className="ap-grow" />
          <div className="pg-group pg-zoom">
            <button type="button" aria-label="Уменьшить" disabled={zoom <= 0.6} onClick={() => setZoom(Math.max(0.6, Math.round(zoom * 100 - 10) / 100))}><Minus size={16} /></button>
            <button type="button" title="Вписать схему в окно" onClick={() => setZoom(null)}>{Math.round(zoom * 100)}%</button>
            <button type="button" aria-label="Увеличить" disabled={zoom >= 1.6} onClick={() => setZoom(Math.min(1.6, Math.round(zoom * 100 + 10) / 100))}><Plus size={16} /></button>
          </div>
        </div>
      </section>
      {showRun && <RunInspector {...props} runId={run.id} onClose={() => onPanel('none')} />}
      {options && <SelectionPanel {...props} onClose={() => onPanel('none')} />}
    </div>
  );
}
