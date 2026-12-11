import React from 'react';
import { X } from 'lucide-react';

export function Toast({ toast, onUndo, onDismiss }) {
  if (!toast) return null;

  return (
    <div
      className={`toast ${toast.tone ? `is-${toast.tone}` : ''}`}
      role="status"
      aria-live="polite"
      data-testid="toast"
    >
      <span className="toast-text">{toast.message}</span>
      {toast.canUndo && (
        <button type="button" className="toast-action" onClick={onUndo}>
          Отменить
        </button>
      )}
      <button type="button" className="icon-btn xs toast-close" onClick={onDismiss} aria-label="Закрыть">
        <X size={13} />
      </button>
    </div>
  );
}
