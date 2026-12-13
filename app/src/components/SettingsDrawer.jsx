import React, { useEffect, useRef } from 'react';
import { InspectorPanel } from './InspectorPanel.jsx';
import './SettingsDrawer.css';

const noop = () => {};

// Settings open over the current section and keep it visible: Escape, the gear
// or the close button hides them and focus goes back to where it was.
export function SettingsDrawer({ scheme, catalog, status, problems, selected, nowMs, onSelect, onMutate, onDeleteSource, onClose }) {
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement;
    panelRef.current?.querySelector('button, input, select, textarea')?.focus({ preventScroll: true });
    const keyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', keyDown);
    return () => {
      window.removeEventListener('keydown', keyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className="settings-drawer" role="dialog" aria-modal="false" aria-label="Настройки" ref={panelRef} data-testid="settings-drawer">
      <InspectorPanel
        scheme={scheme}
        selected={selected}
        catalog={catalog}
        status={status}
        problems={problems}
        onClearSelection={() => onSelect(null)}
        onSelect={onSelect}
        onMutate={onMutate}
        onDuplicateExecutor={noop}
        onDeleteExecutor={noop}
        onDeleteSource={onDeleteSource}
        onCollapse={onClose}
        nowMs={nowMs}
      />
    </div>
  );
}
