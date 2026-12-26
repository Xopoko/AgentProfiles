import { useCallback, useEffect, useRef, useState } from 'react';

// Bound the renderer as well as the file reader. A completion replaces its pending
// call in place so the filmstrip and the selected step keep the same order.
const MAX_EVENTS = 2500;
const POLL = 1500;

export function useSessionLog(id, visible, follow) {
  const [snapshot, setSnapshot] = useState({ events: [], progress: 0 });
  const reader = useRef({ events: new Map() });
  const refresh = useCallback(() => {
    const state = reader.current;
    if (state.pending) return state.pending;
    const load = async () => {
      try {
        do {
          const batch = await window.api.sessions.read(id, state.cursor);
          if (!batch) throw new Error();
          if (batch.reset) {
            state.events.clear();
            state.partial = false;
          }
          for (const event of batch.events) state.events.set(event.id, event);
          const previousPartial = state.partial;
          state.partial ||= batch.partial || state.events.size > MAX_EVENTS;
          while (state.events.size > MAX_EVENTS) state.events.delete(state.events.keys().next().value);
          state.cursor = batch.cursor;
          state.progress = batch.progress;
          if (!state.visible) return true;
          if (state.progress < 1) {
            state.loading = true;
            setSnapshot({ events: [], progress: state.progress });
          } else if (batch.reset || batch.events.length || state.loading || state.error || state.partial !== previousPartial) {
            state.loading = false;
            state.error = false;
            setSnapshot({ events: [...state.events.values()], progress: state.progress, partial: state.partial });
          }
        } while (state.progress < 1);
        return true;
      } catch {
        state.error = true;
        if (state.visible) setSnapshot(old => ({ ...old, error: true }));
        return false;
      } finally {
        state.pending = null;
      }
    };
    state.pending = load();
    return state.pending;
  }, [id]);

  useEffect(() => {
    if (!visible) return;
    const state = reader.current;
    state.visible = true;
    state.loading = true;
    refresh();
    return () => { state.visible = false; };
  }, [visible, refresh]);
  useEffect(() => {
    if (!visible || !follow) return;
    refresh();
    const timer = setInterval(refresh, POLL);
    return () => clearInterval(timer);
  }, [refresh, follow, visible]);
  return { ...snapshot, refresh };
}
