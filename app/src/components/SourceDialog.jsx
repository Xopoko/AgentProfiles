import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

const KINDS = [
  { id: 'codex', label: 'Аккаунт Codex', hint: 'Ещё одна папка CODEX_HOME со своим входом в ChatGPT.' },
  { id: 'api', label: 'Ключ API', hint: 'Ключ берётся из переменной окружения, в настройках хранится только её имя.' },
  { id: 'local', label: 'Локальный сервер', hint: 'Strata или Ollama на этом компьютере.' },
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

export function SourceDialog({ onCancel, onAdd }) {
  const ref = useRef(null);
  const [kind, setKind] = useState('codex');
  const [vendor, setVendor] = useState('openrouter');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');

  useEffect(() => {
    const modal = ref.current;
    modal.showModal();
    return () => modal.close();
  }, []);

  const apiVendor = API_VENDORS.find((item) => item.id === vendor) || API_VENDORS[0];
  const localVendor = LOCAL_VENDORS.find((item) => item.id === vendor) || LOCAL_VENDORS[0];
  const placeholder = kind === 'codex' ? 'C:\\Users\\…\\.codex-second' : kind === 'api' ? apiVendor.env : localVendor.url;
  const field = kind === 'codex' ? 'Папка CODEX_HOME' : kind === 'api' ? 'Переменная окружения с ключом' : 'Адрес сервера';
  const entry = value.trim() || (kind === 'codex' ? '' : placeholder);

  function choose(next) {
    setKind(next);
    setValue('');
    setVendor(next === 'api' ? 'openrouter' : next === 'local' ? 'ollama' : 'openai');
  }

  function submit(event) {
    event.preventDefault();
    if (!entry) return;
    if (kind === 'codex') {
      onAdd({ kind: 'subscription', vendor: 'openai', name: name.trim() || 'Новый аккаунт', home: entry });
    } else if (kind === 'api') {
      onAdd({ kind: 'api', vendor: apiVendor.id, name: name.trim() || apiVendor.label, keyEnv: entry });
    } else {
      onAdd({ kind: 'local', vendor: localVendor.id, name: name.trim() || localVendor.label, url: entry });
    }
  }

  return (
    <dialog ref={ref} className="profile-dialog" aria-label="Добавить аккаунт" onCancel={onCancel}>
      <form onSubmit={submit}>
        <div className="ap-row">
          <h2>Добавить аккаунт</h2>
          <div className="ap-grow" />
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onCancel}><X size={18} /></button>
        </div>
        <fieldset className="source-kinds">
          <legend>Что подключить</legend>
          {KINDS.map((item) => (
            <label key={item.id} className="source-kind">
              <input type="radio" name="source-kind" value={item.id} checked={kind === item.id} onChange={() => choose(item.id)} />
              <span><strong>{item.label}</strong><small>{item.hint}</small></span>
            </label>
          ))}
        </fieldset>
        {kind !== 'codex' && (
          <label className="field"><span>{kind === 'api' ? 'Провайдер' : 'Сервер'}</span>
            <select value={vendor} onChange={(event) => { setVendor(event.target.value); setValue(''); }}>
              {(kind === 'api' ? API_VENDORS : LOCAL_VENDORS).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
        )}
        <label className="field"><span>{field}</span>
          <input autoFocus value={value} onChange={(event) => setValue(event.target.value)} placeholder={placeholder} spellCheck={false} />
        </label>
        <label className="field"><span>Название</span>
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={60}
            placeholder={kind === 'codex' ? 'Например, Work' : kind === 'api' ? apiVendor.label : localVendor.label} />
        </label>
        <div className="ap-row">
          <div className="ap-grow" />
          <button type="button" className="ap-button" onClick={onCancel}>Отмена</button>
          <button type="submit" className="ap-button primary" disabled={!entry}>Добавить</button>
        </div>
      </form>
    </dialog>
  );
}
