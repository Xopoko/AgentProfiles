import React, { useEffect } from 'react';
import { Search, X } from 'lucide-react';
import { t } from '../i18n/index.js';

export const findShortcut = () => window.api?.platform === 'darwin' ? '⌘F' : 'Ctrl F';

export function useFindShortcut(find) {
  useEffect(() => {
    if (!find) return;
    function keyDown(event) {
      const shortcut = window.api?.platform === 'darwin' ? event.metaKey : event.ctrlKey || event.metaKey;
      if (!shortcut || event.isComposing || event.altKey || event.shiftKey || event.code !== 'KeyF'
        || event.defaultPrevented || document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      if (event.target.matches?.('input[type="search"]')) event.target.select();
      else find();
    }
    window.addEventListener('keydown', keyDown);
    return () => window.removeEventListener('keydown', keyDown);
  }, [find]);
}

export function SearchField({ inputRef, label, placeholder, value, onChange, onKeyDown, hint, children }) {
  return (
    <div className="ap-search" onKeyDown={onKeyDown}>
      <Search size={16} aria-hidden="true" />
      <input ref={inputRef} type="search" autoComplete="off" spellCheck={false}
        maxLength={256} aria-label={label} placeholder={placeholder} value={value}
        onChange={event => onChange(event.target.value)} />
      {value ? (
        <button type="button" className="icon-btn" aria-label={t('search.clear')} title={t('search.clear')}
          onClick={() => { onChange(''); inputRef.current?.focus(); }}>
          <X size={15} aria-hidden="true" />
        </button>
      ) : hint && <kbd aria-hidden="true">{hint}</kbd>}
      {children}
    </div>
  );
}
