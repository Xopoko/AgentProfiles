import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronRight, LoaderCircle, Plus, RotateCw, X } from 'lucide-react';
import { agentLabel, sameModel, TASK_SCOPES } from '../domain/catalog.js';
import { buildProfiles } from '../domain/selection.js';
import { t } from '../i18n/index.js';
import { sourceCaption, sourceName } from './SourcesView.jsx';
import { AgentGlyph, SourceGlyph } from './nodes/AgentGlyph.jsx';

function AccountName({ source, reading }) {
  return <>
    <SourceGlyph source={source} size={26} />
    <span className="add-identity">
      <strong>{sourceName(source)}</strong>
      <small>{sourceCaption(source, reading)}</small>
    </span>
  </>;
}

function ConfigureAgent({ source, scheme, catalog, loadModels, onCancel, onAdd }) {
  const [result, setResult] = useState(null);
  const [revision, setRevision] = useState(0);
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const [tasks, setTasks] = useState('all');
  const [input, setInput] = useState('');
  useEffect(() => {
    let active = true;
    async function read() {
      try {
        const next = await loadModels(source.id);
        if (active) setResult(next);
      } catch {
        if (active) setResult({ failed: true });
      }
    }
    // StrictMode can immediately unmount this step. Never probe a discarded selection.
    queueMicrotask(() => { if (active) read(); });
    return () => { active = false; };
  }, [source.id, loadModels, revision]);

  const programs = result?.programs || [];
  const program = programs.find((p) => p.agent === agent) || programs[0];
  const choices = program?.models || [];
  const profiles = buildProfiles(scheme);
  const profileFor = (m) => profiles.find((p) => sameModel(p.model, m.id));
  const used = (m) => profileFor(m)?.executors.some((ex) => ex.source === source.id && ex.agent === program.agent);
  const choice = choices.find((m) => m.id === model) || choices.find((m) => !used(m)) || choices[0];
  const tags = choice ? profileFor(choice)?.tags || [] : [];
  const tag = input.trim().replace(/^#+/, '').trim();
  const duplicate = tags.some((t) => t.toLowerCase() === tag.toLowerCase());
  const refresh = () => {
    setInput('');
    setResult(null);
    setRevision((n) => n + 1);
  };

  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!choice || source.off || (tag && (duplicate || tags.length >= 32))) return;
      onAdd(choice.id, program, source.id, tasks, tag ? [...tags, tag] : null);
    }}>
      {!result ? (
        <p role="status" className="add-loading"><LoaderCircle size={17} className="accounts-spin" /> {t('editor.loadingModels')}</p>
      ) : !choice ? (
        <div className="add-problem" role="alert">
          <p>{result.failed ? t('editor.loadFailed') : result.error || t('editor.noAccountModels')}</p>
          {!source.off && source.kind !== 'api' && (
            <button type="button" className="ap-link" onClick={refresh}><RotateCw size={15} /> {t('editor.retry')}</button>
          )}
        </div>
      ) : <>
        <div className="field">
          <span>{t('editor.runVia')}</span>
          <div className="add-programs" role="group" aria-label={t('editor.runVia')}>
            {programs.map((p) => {
              const label = <><AgentGlyph agentId={p.agent} size={18} />{agentLabel(p.agent, catalog)}</>;
              return programs.length === 1 ? <div key={p.agent}>{label}</div> : (
                <button key={p.agent} type="button" aria-pressed={p === program}
                  onClick={() => {
                    if (p !== program) { setAgent(p.agent); setModel(''); setInput(''); }
                  }}>{label}</button>
              );
            })}
          </div>
        </div>
        <div className="field">
          <div className="ap-row">
            <label htmlFor="add-model">{t('editor.model')}</label>
            <div className="ap-grow" />
            <button className="ap-link" type="button" onClick={refresh} aria-label={t('editor.refreshModels')} title={t('editor.refreshModels')}>
              <RotateCw size={14} /> {t('editor.refresh')}
            </button>
          </div>
          {choices.length === 1 ? (
            <output id="add-model" className="add-single" data-testid="single-model">
              <Check size={17} /> {choice.name || choice.id}
              {choice.name && choice.name.toLowerCase() !== choice.id.toLowerCase() && <small>{choice.wireModel || choice.id}</small>}
            </output>
          ) : (
            <select value={choice.id} id="add-model" onChange={(e) => { setModel(e.target.value); setInput(''); }}>
              {choices.map((m) => (
                <option key={m.id} value={m.id}>{m.name || m.id}{m.name && m.name !== m.id && ' · ' + m.id}</option>
              ))}
            </select>
          )}
          {used(choice) && <small>{t('editor.pairExists')}</small>}
        </div>
        <label className="field"><span>{t('editor.tasks')}</span>
          <select value={tasks} onChange={(e) => setTasks(e.target.value)}>
            {TASK_SCOPES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label className="field"><span>{t('editor.modelTag')} <small>{t('editor.optional')}</small></span>
          <input value={input} onChange={(e) => setInput(e.target.value)} maxLength={64}
            disabled={tags.length >= 32} placeholder={t('editor.tagExample')} />
          {duplicate ? <small>{t('editor.tagExists')}</small> : tags.length >= 32 ? <small>{t('editor.tagsFull')}</small>
            : tag && !scheme.rules?.selection ? <small>{t('editor.tagEnablesSelection')}</small>
              : tags.length > 0 && <small>{tags.join(' · ')}</small>}
        </label>
      </>}
      <div className="ap-row"><div className="ap-grow" />
        <button type="button" className="ap-button" onClick={onCancel}>{t('editor.cancel')}</button>
        <button type="submit" className="ap-button primary" disabled={!choice || source.off || duplicate}>{t('editor.addSubagent')}</button>
      </div>
    </form>
  );
}

export default function ModelDialog({ sourceId, scheme, catalog, status, loadModels, onCancel, onAdd, onConnect }) {
  const ref = useRef(null);
  const [selected, setSelected] = useState(sourceId);
  const source = scheme.sources.find((s) => s.id === selected);
  const back = () => setSelected(null);
  useEffect(() => {
    const modal = ref.current;
    const opener = document.activeElement;
    modal.showModal();
    return () => {
      modal.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    ref.current.querySelector('[data-focus]:enabled')?.focus({ preventScroll: true });
  }, [source?.id]);
  return (
    <dialog ref={ref} className="profile-dialog add-agent" aria-label={t('editor.addSubagent')} onCancel={onCancel}>
      <div className="ap-row">
        {source && <button type="button" className="icon-btn" aria-label={t('editor.back')} onClick={back}><ArrowLeft size={18} /></button>}
        <h2>{t('editor.addSubagent')}</h2>
        <div className="ap-grow" />
        <small>{t('editor.step', { step: source ? 2 : 1 })}</small>
        <button type="button" className="icon-btn" aria-label={t('editor.close')} onClick={onCancel}><X size={18} /></button>
      </div>
      {source ? <>
        <div className="add-selected">
          <AccountName source={source} reading={status.sources?.[source.id]} />
          <button type="button" className="ap-link" onClick={back} data-focus="">{t('editor.change')}</button>
        </div>
        <ConfigureAgent key={JSON.stringify([source.id, source.kind, source.vendor, source.home, source.url, source.off])}
          {...{ source, scheme, catalog, loadModels, onAdd, onCancel }} />
      </> : <>
        <p>{scheme.sources.length ? t('editor.chooseAccount') : t('editor.connectFirst')}</p>
        {scheme.sources.length > 0 && (
          <div className="add-list">
            {scheme.sources.map((s) => {
              const unavailable = s.off || s.kind === 'api';
              return (
                <button className="add-account" key={s.id} data-focus="" data-testid={'account-' + s.id}
                  type="button" disabled={unavailable} onClick={() => setSelected(s.id)}>
                  <AccountName source={s} reading={status.sources?.[s.id]} />
                  {unavailable ? <small>{s.off ? t('editor.stateOff') : t('editor.cannotRun')}</small> : <ChevronRight size={17} />}
                </button>
              );
            })}
          </div>
        )}
        <button type="button" className="add-connect" onClick={onConnect} data-focus="">
          <Plus size={19} /> {t('editor.connectAccount')}
        </button>
      </>}
    </dialog>
  );
}
