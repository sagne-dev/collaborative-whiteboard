/* Install CollabSpace as an app.
 * - Android / desktop Chrome and Edge: shows the browser's own install prompt.
 * - iPhone / iPad Safari: there's no prompt, so we show how to use "Add to Home Screen".
 * "Install app" buttons stay hidden when the app is already installed or can't be. */
(function () {
  'use strict';

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[app] Offline support unavailable:', err));
    });
  }

  const isStandalone = () =>
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIOSSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);

  let deferredPrompt = null;

  function buttons() {
    return document.querySelectorAll('[data-install-app]');
  }

  function refreshButtons() {
    const canInstall = !isStandalone() && (deferredPrompt || isIOSSafari);
    buttons().forEach((b) => { b.hidden = !canInstall; });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // we show our own button instead of the mini bar
    deferredPrompt = e;
    refreshButtons();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    refreshButtons();
    closeSheet();
  });

  // ── iPhone instructions ───────────────────────────────────────────────────
  let sheet = null;
  let lastFocus = null;

  function openSheet() {
    if (!sheet) {
      sheet = document.createElement('div');
      sheet.className = 'pwa-sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-labelledby', 'pwa-sheet-title');
      sheet.innerHTML = `
        <div class="pwa-sheet-card">
          <img class="pwa-sheet-icon" src="/icons/icon-192.png" alt="" width="56" height="56" />
          <h2 id="pwa-sheet-title">Add CollabSpace to your Home Screen</h2>
          <ol class="pwa-sheet-steps">
            <li>Tap the <strong>Share</strong> button
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Share icon"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/></svg>
              in Safari's toolbar.</li>
            <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
            <li>Tap <strong>Add</strong>. CollabSpace opens full screen from its icon.</li>
          </ol>
          <button type="button" class="pwa-sheet-close">Got it</button>
        </div>`;
      sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
      sheet.querySelector('.pwa-sheet-close').addEventListener('click', closeSheet);
      sheet.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
      document.body.appendChild(sheet);
    }
    lastFocus = document.activeElement;
    sheet.hidden = false;
    sheet.querySelector('.pwa-sheet-close').focus();
  }

  function closeSheet() {
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  async function install() {
    if (deferredPrompt) {
      const prompt = deferredPrompt;
      deferredPrompt = null;
      prompt.prompt();
      try { await prompt.userChoice; } catch {}
      refreshButtons();
      return;
    }
    if (isIOSSafari) openSheet();
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-install-app]');
    if (!btn) return;
    e.preventDefault();
    document.getElementById('ws-menu')?.classList.add('hidden');
    install();
  });

  document.addEventListener('DOMContentLoaded', refreshButtons);
  refreshButtons();
  window.CollabApp = { install, canInstall: () => !isStandalone() && !!(deferredPrompt || isIOSSafari) };
})();
