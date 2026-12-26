import { installErrorLogging, recordIssue } from './lib/errorLog';
import { claimClientId } from './lib/clientId';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { initPwa } from './lib/pwa';

installErrorLogging();

initPwa();
void claimClientId();

createRoot(document.getElementById('root')!, {
  onRecoverableError: error => { void recordIssue('logRuntime', error, 'warning'); },
}).render(<App />);

const splash = document.getElementById('app-splash');
if (splash) {
  // Module load can fire even if a dependency threw before reaching this point.
  splash.dataset.started = 'true';
  window.requestAnimationFrame(() => {
    splash.classList.add('is-hidden');
    window.setTimeout(() => splash.remove(), 240);
  });
}
