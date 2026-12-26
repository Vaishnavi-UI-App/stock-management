import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        // A stale worker from an older deploy (e.g. a previous buggy fetch
        // handler) can otherwise sit active for a long time on a mobile PWA —
        // browsers only check for an update on navigation, and an in-app
        // refresh doesn't always trigger that check. Force one immediately
        // and poll periodically so an already-open session self-heals
        // instead of needing the user to manually clear site data.
        reg.update().catch(() => {});
        setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
      });
    });
    // Once a new worker takes over (sw.js already calls skipWaiting +
    // clients.claim on activate), reload once so the page's JS bundle
    // matches it — otherwise the tab keeps running old code under a new
    // worker until the user manually refreshes.
    let reloadedForNewWorker = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadedForNewWorker) return;
      reloadedForNewWorker = true;
      window.location.reload();
    });
  } else {
    // Dev: a service worker registered by an earlier production build (or a
    // previous run of this app) can intercept Vite's module requests and hang
    // them indefinitely, showing a blank "Loading…" screen forever. Clear it.
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((r) => r.unregister());
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
