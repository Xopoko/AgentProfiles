import { t } from '../i18n/index.js';
import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';

const SHOW_MS = 4200;
const ERROR_SHOW_MS = 10000;

// The words reach screen readers through the announcer, so the toast itself is not
// a live region. It waits while the pointer or focus is on it.
function ToastCard({ toast, onUndo, onDismiss }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;

  useEffect(() => {
    if (paused) return undefined;
    const timer = setTimeout(onDismiss, toast.tone === 'error' ? ERROR_SHOW_MS : SHOW_MS);
    return () => clearTimeout(timer);
  }, [paused, toast, onDismiss]);

  return (
    <div
      className={`toast ${toast.tone ? `is-${toast.tone}` : ''}`}
      data-testid="toast"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <span className="toast-text">{toast.message}</span>
      {toast.canUndo && (
        <button type="button" className="toast-action" onClick={onUndo}>
          {t('app.undo')}
        </button>
      )}
      <button type="button" className="icon-btn xs toast-close" onClick={onDismiss} aria-label={t('app.close')}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export function Toast({ toast, onUndo, onDismiss }) {
  if (!toast) return null;
  return <ToastCard key={toast.id} toast={toast} onUndo={onUndo} onDismiss={onDismiss} />;
}
