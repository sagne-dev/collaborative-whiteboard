/* Install CollabSpace as an app.
 * - Chrome, Edge, Samsung Internet: the button appears once the browser says the
 *   app can be installed, and one tap opens its "Install CollabSpace?" box.
 * - iPhone / iPad: no browser there can install from a button, so the button
 *   shows how to use "Add to Home Screen".
 * - Everywhere else (Safari on Mac, Firefox) and inside the installed app: no button. */
(function () {
  'use strict';

  // Register right away (not on 'load', which can wait on slow images and
  // videos): Chrome needs it in place before it offers a proper app install.
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[app] Offline support unavailable:', err));
  }

  const isStandalone = () =>
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIOSSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);

  // The browser's install offer, often caught by the early listener in <head>
  // before this script loads.
  let deferredPrompt = window.__installPrompt || null;

  function buttons() {
    return document.querySelectorAll('[data-install-app]');
  }

  function refreshButtons() {
    const canInstall = !isStandalone() && (!!deferredPrompt || isIOS);
    buttons().forEach((b) => { b.hidden = !canInstall; });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // we show our own button instead of the mini bar
    deferredPrompt = e;
    window.__installPrompt = e;
    refreshButtons();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    window.__installPrompt = null;
    refreshButtons();
    closeSheet();
    window.csTrack && window.csTrack('app-installed');
  });

  // ── iPhone instructions ───────────────────────────────────────────────────
  let sheet = null;
  let lastFocus = null;

  const SHARE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Share icon"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/></svg>';

  // iPhone / iPad steps (the only place the button shows instructions)
  function installGuide() {
    if (isIOSSafari) return {
      title: 'Add CollabSpace to your Home Screen',
      steps: [
        'Tap the <strong>Share</strong> button ' + SHARE_ICON + ' in Safari\'s toolbar.',
        'Scroll down and tap <strong>Add to Home Screen</strong>.',
        'Tap <strong>Add</strong>. CollabSpace opens full screen from its icon.',
      ],
    };
    return {
      title: 'Add CollabSpace to your Home Screen',
      steps: [
        'Tap the <strong>Share</strong> button ' + SHARE_ICON + ' (in the address bar or the menu).',
        'Tap <strong>Add to Home Screen</strong>.',
        'If you don\'t see it, open this page in <strong>Safari</strong> and do the same there.',
      ],
    };
  }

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
          <h2 id="pwa-sheet-title"></h2>
          <ol class="pwa-sheet-steps"></ol>
          <button type="button" class="pwa-sheet-close">Got it</button>
        </div>`;
      sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
      sheet.querySelector('.pwa-sheet-close').addEventListener('click', closeSheet);
      sheet.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
      document.body.appendChild(sheet);
    }
    const guide = installGuide();
    sheet.querySelector('#pwa-sheet-title').textContent = guide.title;
    sheet.querySelector('.pwa-sheet-steps').innerHTML = guide.steps.map((t) => '<li>' + t + '</li>').join('');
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
      deferredPrompt = null; // each offer can be used once
      window.__installPrompt = null;
      prompt.prompt();
      try {
        const choice = await prompt.userChoice;
        window.csTrack && window.csTrack(choice && choice.outcome === 'accepted' ? 'install-accepted' : 'install-dismissed');
      } catch {}
      refreshButtons();
      return;
    }
    if (!isIOS) { refreshButtons(); return; } // offer no longer available: hide the button
    window.csTrack && window.csTrack('install-steps-shown');
    openSheet();
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-install-app]');
    if (!btn) return;
    e.preventDefault();
    document.getElementById('ws-menu')?.classList.add('hidden');
    window.csTrack && window.csTrack('install-clicked');
    install();
  });

  document.addEventListener('DOMContentLoaded', refreshButtons);
  refreshButtons();
  window.CollabApp = { install, canInstall: () => !isStandalone() && (!!deferredPrompt || isIOS) };
})();
