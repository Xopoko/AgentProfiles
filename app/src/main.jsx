import { t, initializeLanguage } from './i18n/index.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AlertCircle, RefreshCw } from 'lucide-react';
import './styles.css';
import App from './App.jsx';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';

// The last resort when the window itself fails to render: say so instead of staying blank.
function Crash({ error }) {
  return (
    <div className="state-center app-crash">
      <div className="error-box" role="alert">
        <AlertCircle size={22} aria-hidden="true" />
        <h1>{t('app.windowError')}</h1>
        <p>{t('app.error', { error: error?.message || String(error) })}</p>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          <RefreshCw size={14} aria-hidden="true" />
          {t('app.reopen')}
        </button>
      </div>
    </div>
  );
}

await initializeLanguage();

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary fallback={({ error }) => <Crash error={error} />}>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
