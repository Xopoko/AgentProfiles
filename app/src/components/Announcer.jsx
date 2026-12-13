import React, { useEffect, useState } from 'react';

// Live regions that are always in the page: a screen reader only hears text that
// changes inside a region it already knows. Errors go to the assertive one.
export function Announcer({ message }) {
  const [polite, setPolite] = useState('');
  const [alert, setAlert] = useState('');

  useEffect(() => {
    if (!message?.text) return undefined;
    const set = message.tone === 'alert' ? setAlert : setPolite;
    // Clearing first lets the same words be announced again.
    set('');
    const timer = setTimeout(() => set(message.text), 80);
    return () => clearTimeout(timer);
  }, [message]);

  return (
    <div className="sr-only" data-testid="announcer">
      <div role="status" aria-live="polite" aria-atomic="true">{polite}</div>
      <div role="alert" aria-live="assertive" aria-atomic="true">{alert}</div>
    </div>
  );
}
