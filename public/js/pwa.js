/* Install CollabSpace as an app.
 * - Android / desktop Chrome and Edge: shows the browser's own install prompt.
 * - iPhone / iPad Safari: there's no prompt, so we show how to use "Add to Home Screen".
 * - Every other browser: shows short steps for that browser's own install menu.
 * "Install app" buttons are always shown, except inside the installed app itself. */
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
  const isAndroid = /Android/.test(ua);
  const isSamsung = /SamsungBrowser/.test(ua);
  const isFirefox = /Firefox|FxiOS/.test(ua);
  const isEdge = /Edg\//.test(ua);
  const isMacSafari = !isIOS && /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);

  let deferredPrompt = null;

  function buttons() {
    return document.querySelectorAll('[data-install-app]');
  }

  function refreshButtons() {
    const canInstall = !isStandalone();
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
    window.csTrack && window.csTrack('app-installed');
  });

  // ── iPhone instructions ───────────────────────────────────────────────────
  let sheet = null;
  let lastFocus = null;

  const SHARE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Share icon"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/></svg>';
  const MENU_ICON = '<strong aria-label="menu">&#8942;</strong>';

  // Steps for the browser the visitor is using right now.
  function installGuide() {
    if (isIOS) {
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
    if (isAndroid) {
      if (isFirefox) return {
        title: 'Install CollabSpace',
        steps: ['Tap the menu ' + MENU_ICON + '.', 'Tap <strong>Install</strong> or <strong>Add to Home screen</strong>.', 'Open CollabSpace from its new icon.'],
      };
      if (isSamsung) return {
        title: 'Install CollabSpace',
        steps: ['Tap the menu <strong>&#9776;</strong> at the bottom.', 'Tap <strong>Add page to</strong>, then <strong>Home screen</strong>.', 'Open CollabSpace from its new icon.'],
      };
      return {
        title: 'Install CollabSpace',
        steps: ['Tap the menu ' + MENU_ICON + ' next to the address bar.', 'Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.', 'Tap <strong>Install</strong>. CollabSpace opens from its new icon.'],
      };
    }
    if (isMacSafari) return {
      title: 'Add CollabSpace to your Dock',
      steps: ['In the menu bar, open <strong>File</strong>.', 'Choose <strong>Add to Dock</strong>.', 'Click <strong>Add</strong>. CollabSpace opens in its own window.'],
    };
    if (isFirefox) return {
      title: 'Install CollabSpace',
      steps: ['Firefox on computers can\'t install web apps.', 'Open this page in <strong>Chrome</strong> or <strong>Edge</strong>.', 'Click <strong>Install app</strong> again there.'],
    };
    if (isEdge) return {
      title: 'Install CollabSpace',
      steps: ['Click the menu <strong>&middot;&middot;&middot;</strong> at the top right.', 'Choose <strong>Apps</strong>, then <strong>Install CollabSpace</strong>.', 'CollabSpace opens in its own window and gets a desktop icon.'],
    };
    return {
      title: 'Install CollabSpace',
      steps: [
        'Click the install icon in the address bar, or the menu ' + MENU_ICON + ' at the top right.',
        'Choose <strong>Cast, save and share</strong>, then <strong>Install CollabSpace</strong>.',
        'CollabSpace opens in its own window and gets a desktop icon.',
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
      deferredPrompt = null;
      prompt.prompt();
      try {
        const choice = await prompt.userChoice;
        window.csTrack && window.csTrack(choice && choice.outcome === 'accepted' ? 'install-accepted' : 'install-dismissed');
      } catch {}
      refreshButtons();
      return;
    }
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
  window.CollabApp = { install, canInstall: () => !isStandalone() };
})();
