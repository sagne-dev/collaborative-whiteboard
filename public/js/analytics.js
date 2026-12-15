/* Usage counting: visitors, app installs and feature use.
 * Sends each event to Umami (when UMAMI_WEBSITE_ID is set in config.js) and to
 * Google Analytics (already on the page). Nothing personal is sent: no names,
 * room codes, messages or prompts, only the event name.
 * Call window.csTrack('event-name') from anywhere. */
(function () {
  'use strict';

  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const websiteId = (window.UMAMI_WEBSITE_ID || '').trim();
  const debug = /[?&]analytics=debug\b/.test(location.search);

  // Events fired before Umami's script finishes loading wait here.
  const queue = [];
  let umamiDone = false; // Umami's script loaded or failed

  function sendNow(name, data) {
    if (window.umami && typeof window.umami.track === 'function') {
      try { data ? window.umami.track(name, data) : window.umami.track(name); } catch {}
    }
    if (typeof window.gtag === 'function') {
      try { window.gtag('event', name.replace(/-/g, '_'), data || {}); } catch {}
    }
  }

  window.csTrack = function (name, data) {
    if (debug) console.info('[analytics]', name, data || '');
    if (local) return; // keep your own testing out of the numbers (?analytics=debug shows what would be sent)
    if (websiteId && !window.umami && !umamiDone) { queue.push([name, data]); return; }
    sendNow(name, data);
  };

  // Once per page load (reconnects shouldn't count twice).
  const sent = new Set();
  window.csTrackOnce = function (name, data) {
    if (sent.has(name)) return;
    sent.add(name);
    window.csTrack(name, data);
  };

  if (websiteId && !local) {
    const s = document.createElement('script');
    s.defer = true;
    s.src = 'https://cloud.umami.is/script.js';
    s.setAttribute('data-website-id', websiteId);
    s.setAttribute('data-domains', 'collabspaceapp.vercel.app,collaborative-whiteboard-dun.vercel.app');
    // Flush waiting events; if Umami is blocked, they still reach Google Analytics.
    s.onload = s.onerror = () => { umamiDone = true; queue.splice(0).forEach(([n, d]) => sendNow(n, d)); };
    document.head.appendChild(s);
  }

  // Launched from the installed app's icon (works on iPhone too).
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (standalone) {
    try {
      if (!sessionStorage.getItem('cs_app_open_counted')) {
        sessionStorage.setItem('cs_app_open_counted', '1');
        window.csTrack('app-opened');
      }
    } catch { window.csTrack('app-opened'); }
  }
})();
