import { t } from '../i18n/index.js';
import React, { useEffect, useRef } from 'react';
import { InspectorPanel } from './InspectorPanel.jsx';
import './SettingsDrawer.css';

const noop = () => {};
const FOCUSABLE = 'button, input, select, textarea';

// A selector that finds the same control again after its view re-renders.
function findAgain(element, panel) {
  if (!(element instanceof HTMLElement) || !panel?.contains(element)) return null;
  if (element.dataset.testid) return `[data-testid="${CSS.escape(element.dataset.testid)}"]`;
  const label = element.getAttribute('aria-label');
  return label ? `[aria-label="${CSS.escape(label)}"]` : null;
}

// Settings open over the current section and keep it visible, while the section
// itself is inert (App sets it). Escape, the gear, the close button or a click
// outside hides them, and focus goes back to where it was.
export function SettingsDrawer({ scheme, catalog, status, problems, selected, nowMs, onSelect, onMutate, onDeleteSource, onClose }) {
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const openerRef = useRef(null);
  const view = selected ? `${selected.type}:${selected.id ?? ''}` : '';
  const shownView = useRef(view);

  useEffect(() => {
    const opener = document.activeElement;
    panelRef.current?.querySelector(FOCUSABLE)?.focus({ preventScroll: true });
    const keyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      closeRef.current();
    };
    const pointerDown = (event) => {
      const target = event.target;
      if (!(target instanceof Element) || panelRef.current?.contains(target)) return;
      if (target.closest('.titlebar, .toast, dialog, [data-testid="model-picker"]')) return;
      closeRef.current();
    };
    window.addEventListener('keydown', keyDown);
    document.addEventListener('pointerdown', pointerDown, true);
    return () => {
      window.removeEventListener('keydown', keyDown);
      document.removeEventListener('pointerdown', pointerDown, true);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // Moving between the list and one of its parts replaces the focused control:
  // a part starts at its heading, the list again at the control that opened the part.
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    const panel = panelRef.current;
    if (!panel || panel.contains(document.activeElement)) return;
    if (view) {
      const heading = panel.querySelector('.panel-head h2');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        return;
      }
    }
    const back = openerRef.current && panel.querySelector(openerRef.current);
    (back || panel.querySelector(FOCUSABLE))?.focus({ preventScroll: true });
  }, [view]);

  const select = (entity) => {
    if (entity) openerRef.current = findAgain(document.activeElement, panelRef.current);
    onSelect(entity);
  };

  return (
    <div className="settings-drawer" role="dialog" aria-modal="false" aria-label={t('app.settings')} ref={panelRef} data-testid="settings-drawer">
      <InspectorPanel
        scheme={scheme}
        selected={selected}
        catalog={catalog}
        status={status}
        problems={problems}
        onClearSelection={() => select(null)}
        onSelect={select}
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
