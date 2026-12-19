import { useEffect, useState } from 'react';

// False while the window is minimized or hidden: timers that only refresh the screen wait.
export function usePageVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    let shown = true;
    const update = () => setVisible(shown && document.visibilityState !== 'hidden');
    const off = window.api?.onVisibilityChanged?.(value => { shown = value; update(); });
    document.addEventListener('visibilitychange', update);
    return () => {
      off?.();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return visible;
}

// Live counters tick in their own section. An idle queue has no one-second timer.
export function useElapsedClock(nowMs, active) {
  const visible = usePageVisible();
  const [clock, setClock] = useState(nowMs);
  useEffect(() => {
    if (!visible || !active) return;
    const tick = () => setClock(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [visible, active]);
  return Math.max(nowMs, clock);
}
