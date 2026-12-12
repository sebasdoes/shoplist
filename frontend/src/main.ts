import { mount } from 'svelte';
import { logBreadcrumb } from './lib/log';
import './app.css';
import App from './App.svelte';

// TEMPORARY probe (tick-sync verification): surface every uncaught error +
// unhandled rejection into the server log so on-device failures are readable
// from docker logs. Remove after verification.
window.addEventListener('error', (e) => {
  void logBreadcrumb(
    `window-error ${e.message} @ ${e.filename ?? '?'}:${e.lineno ?? '?'}:${e.colno ?? '?'}`,
  );
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = (e as PromiseRejectionEvent).reason;
  void logBreadcrumb(
    `unhandledrejection ${String(reason && reason.message ? reason.message : reason).slice(0, 300)} ${reason && reason.stack ? String(reason.stack).slice(0, 400) : ''}`,
  );
});
import { SW_UPDATE_CHECK_MS } from './lib/timings';

// FR-013: precached app shell, updated in the background WITHOUT reloading
// the live page. The default virtual:pwa-register hard-reloads on
// controllerchange — which interrupted any in-flight UI action (e.g. the
// hamburger menu) whenever a new bundle had been deployed. Instead:
//   - a new service worker activates (skipWaiting + clientsClaim in the
//     generated sw.js) and serves the NEXT full navigation,
//   - the currently-running page continues on its loaded bundle
//     (server sync contract is stable across versions),
//   - we nudge for updates periodically.
if ('serviceWorker' in navigator) {
  const register = navigator.serviceWorker
    .register('/sw.js')
    .then((reg) => {
      reg.addEventListener('updatefound', () => {
        const incoming = reg.installing;
        incoming?.addEventListener('statechange', () => {
          if (incoming.state === 'installed' && navigator.serviceWorker.controller) {
            incoming.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });
      window.setInterval(() => void reg.update().catch(() => {}), SW_UPDATE_CHECK_MS);
      return reg;
    })
    .catch(() => null);
  void register;
}

const app = mount(App, {
  target: document.getElementById('app')!,
});

export default app;
