import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, FolderOpen, KeyRound, LoaderCircle, Server, X } from 'lucide-react';
import { envProblem, folderProblem, urlProblem } from './SourceInspector.jsx';
import { VendorGlyph } from './nodes/AgentGlyph.jsx';

const PROVIDERS = [
  { id: 'openai', label: 'OpenAI', service: 'ChatGPT', app: 'Codex' },
  { id: 'anthropic', label: 'Anthropic', service: 'Claude', app: 'Claude Code' },
  { id: 'google', label: 'Google', service: 'Google', app: 'Antigravity' },
  { id: 'github', label: 'GitHub', service: 'GitHub', app: 'Copilot' },
];

const API_VENDORS = [
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY' },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY' },
  { id: 'anthropic', label: 'Anthropic', env: 'ANTHROPIC_API_KEY' },
  { id: 'google', label: 'Google', env: 'GEMINI_API_KEY' },
];

const LOCAL_VENDORS = [
  { id: 'ollama', label: 'Ollama', url: 'http://127.0.0.1:11434' },
  { id: 'strata', label: 'Strata', url: 'http://127.0.0.1:8081' },
];

const MANUAL = {
  local: { title: 'Локальный сервер', vendors: LOCAL_VENDORS, field: 'Адрес сервера', check: urlProblem },
  codex: { title: 'Импорт профиля Codex', field: 'Папка CODEX_HOME', check: folderProblem },
  api: { title: 'Ключ API', vendors: API_VENDORS, field: 'Переменная окружения с ключом', check: envProblem },
};

function accountName(sources, base) {
  const names = new Set(sources.map((source) => String(source.name || source.id).trim().toLowerCase()));
  let n = 1;
  if (base === 'ChatGPT') n += sources.filter((s) => s.vendor === 'openai' && s.kind === 'subscription').length;
  while (names.has((n === 1 ? base : base + ' ' + n).toLowerCase())) n++;
  return n === 1 ? base : base + ' ' + n;
}

function ManualConnection({ kind, sources, onAdd }) {
  const { vendors, field, check } = MANUAL[kind];
  const [vendor, setVendor] = useState(vendors?.[0]);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const fieldRef = useRef(null);
  const placeholder = vendor?.env || vendor?.url || '';
  const entry = value.trim() || placeholder;
  const suggested = accountName(sources, vendor?.label || 'ChatGPT');

  function changeValue(next) {
    setValue(next);
    setError('');
  }

  async function pickFolder() {
    try {
      const folder = await window.api.accounts.folder();
      if (folder) changeValue(folder);
    } catch {
      setError('Не удалось открыть выбор папки. Укажите путь вручную.');
    }
  }

  function submit(event) {
    event.preventDefault();
    if (!entry) return;
    const problem = check(entry);
    if (problem) {
      setError(problem);
      fieldRef.current.focus();
      return;
    }
    const label = name.trim() || suggested;
    if (kind === 'codex') {
      const key = (home) => window.api.platform === 'win32'
        ? home.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() : home.replace(/\/+$/, '');
      if (sources.some((s) => typeof s.home === 'string' && key(s.home) === key(entry))) {
        setError('Эта папка уже подключена.');
        fieldRef.current.focus();
        return;
      }
      onAdd({ kind: 'subscription', vendor: 'openai', name: label, home: entry });
    } else if (kind === 'api') {
      onAdd({ kind, vendor: vendor.id, name: label, keyEnv: entry });
    } else {
      onAdd({ kind, vendor: vendor.id, name: label, url: entry });
    }
  }

  return (
    <form onSubmit={submit}>
      {kind === 'api' && <p>Укажите имя переменной, в которой хранится ключ. Запуск субагентов по ключу пока недоступен.</p>}
      {kind === 'codex' && <p>Выберите папку, в которой вы уже вошли в Codex.</p>}
      {vendors && (
        <label className="field"><span>{kind === 'api' ? 'Провайдер' : 'Сервер'}</span>
          <select value={vendor.id} onChange={(event) => {
            setVendor(vendors.find((v) => v.id === event.target.value));
            changeValue('');
          }}>
            {vendors.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
      )}
      <div className="field">
        <label htmlFor="source-entry">{field}</label>
        <div className="ap-row">
          <input id="source-entry" ref={fieldRef} data-focus="" value={value} onChange={(event) => changeValue(event.target.value)}
            placeholder={placeholder} spellCheck={false} autoComplete="off" aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'source-entry-error' : undefined} />
          {kind === 'codex' && (
            <button type="button" className="ap-button" onClick={pickFolder} aria-label="Выбрать папку"><FolderOpen size={18} /></button>
          )}
        </div>
        {error && <small id="source-entry-error" data-tone="danger" role="alert">{error}</small>}
      </div>
      <label className="field"><span>Название</span>
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} placeholder={suggested} />
      </label>
      <button type="submit" className="ap-button primary" disabled={!entry}>Добавить</button>
    </form>
  );
}

export function SourceDialog({ sources, reconnect, onBack, onCancel, onAdd, onOpen }) {
  const ref = useRef(null);
  const pending = useRef(false);
  const [page, setPage] = useState(reconnect?.vendor || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [duplicateId, setDuplicateId] = useState(null);
  const provider = PROVIDERS.find((item) => item.id === page);
  const existing = reconnect || (page !== 'openai' && sources.find((s) => s.kind === 'subscription' && s.vendor === page));
  const duplicate = sources.find((s) => s.id === duplicateId);
  const linked = duplicate || existing;

  useEffect(() => {
    const modal = ref.current;
    const opener = document.activeElement;
    modal.showModal();
    return () => {
      if (pending.current) {
        pending.current = false;
        window.api.accounts.cancel().catch(() => {});
      }
      modal.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    ref.current.querySelector('[data-focus]')?.focus({ preventScroll: true });
  }, [page, busy]);

  async function signIn(item) {
    if (pending.current) return;
    pending.current = true;
    setPage(item.id);
    setBusy(true);
    setError('');
    setDuplicateId(null);
    let result;
    try {
      result = await window.api.accounts.login(item.id, reconnect?.vendor === 'openai' ? reconnect.id : undefined);
    } catch {
      result = { error: 'Не удалось начать вход. Попробуйте ещё раз.' };
    }
    if (!pending.current) return;
    pending.current = false;
    setBusy(false);
    if (result?.duplicateId) {
      setDuplicateId(result.duplicateId);
      setError('Этот аккаунт уже добавлен. Выберите другой аккаунт в браузере.');
    } else if (!result?.ok || (item.id === 'openai' && !reconnect && !result.home)) {
      setError(result?.error || 'Вход отменён.');
    } else if (existing) {
      onOpen(existing.id, true);
    } else {
      onAdd({
        kind: 'subscription', vendor: item.id, name: accountName(sources, item.service),
        ...(item.id === 'openai' && { home: result.home }),
      });
    }
  }

  return (
    <dialog ref={ref} className="profile-dialog source-dialog" aria-label={reconnect ? 'Войти в аккаунт' : 'Добавить аккаунт'} onCancel={onCancel}>
      <div className="ap-row">
        {!page && onBack && (
          <button type="button" className="icon-btn" aria-label="Назад" onClick={onBack}><ArrowLeft size={18} /></button>
        )}
        {page && !busy && !reconnect && (
          <button type="button" className="icon-btn" aria-label="Назад" onClick={() => {
            setPage('');
            setError('');
            setDuplicateId(null);
          }}><ArrowLeft size={18} /></button>
        )}
        <h2>{provider ? provider.label : MANUAL[page]?.title || 'Добавить аккаунт'}</h2>
        <div className="ap-grow" />
        <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onCancel}><X size={18} /></button>
      </div>
      {!page ? (
        <>
          <p className="provider-heading">Выберите провайдера</p>
          <div className="provider-list">
            {PROVIDERS.map((item) => (
              <button key={item.id} type="button" className="provider-row" data-focus={item.id === 'openai' ? '' : undefined}
                onClick={() => item.id === 'openai' ? signIn(item) : setPage(item.id)}>
                <VendorGlyph vendor={item.id} size={27} />
                <span><strong>{item.label}</strong><small>{item.app}{item.id === 'openai' && ' · Войти через ChatGPT'}</small></span>
                {item.id === 'openai' ? <ArrowUpRight size={18} /> : <ChevronRight size={17} />}
              </button>
            ))}
            <button type="button" className="provider-row" onClick={() => setPage('api')}>
              <KeyRound size={27} strokeWidth={1.6} />
              <span><strong>Ключ API</strong><small>Хранение ключа в переменной окружения</small></span>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="provider-row" onClick={() => setPage('local')}>
              <Server size={27} strokeWidth={1.6} />
              <span><strong>Локальный сервер</strong><small>Ollama или Strata</small></span>
              <ChevronRight size={17} />
            </button>
          </div>
          <details className="provider-more">
            <summary><ChevronRight size={15} /> Дополнительно</summary>
            <button type="button" className="provider-row" onClick={() => setPage('codex')}>
              <FolderOpen size={18} /> <span>{MANUAL.codex.title}</span> <ChevronRight size={16} />
            </button>
          </details>
        </>
      ) : provider ? (
        <div className="provider-login">
          <VendorGlyph vendor={page} size={38} />
          {busy ? (
            <>
              <strong role="status">Завершите вход в браузере</strong>
              <p>{page === 'openai' && !reconnect ? 'Выберите нужный аккаунт ChatGPT. Остальные профили Codex сохранятся.' : 'После подтверждения вернитесь в AgentProfiles.'}</p>
              <button type="button" data-focus="" className="ap-button" onClick={onCancel}><LoaderCircle size={16} className="accounts-spin" /> Отменить вход</button>
            </>
          ) : (
            <>
              {!error && <strong>{existing ? existing.name || existing.id : provider.app}</strong>}
              {page !== 'openai' && (
                <p>У AgentProfiles и {provider.app} один общий вход. Смена аккаунта затронет обе программы.</p>
              )}
              {page === 'github' && <p>Для проверки лимитов используется отдельный вход в GitHub CLI.</p>}
              {error && <p role="alert">{error}</p>}
              <button type="button" className="ap-button primary" data-focus="" onClick={() => signIn(provider)}>
                {error ? 'Повторить вход' : 'Войти через ' + provider.service} <ArrowUpRight size={17} />
              </button>
              {!reconnect && linked && (
                <button type="button" className="ap-link" onClick={() => onOpen(linked.id)}>
                  Открыть аккаунт «{linked.name || linked.id}»
                </button>
              )}
            </>
          )}
        </div>
      ) : <ManualConnection kind={page} sources={sources} onAdd={onAdd} />}
    </dialog>
  );
}
