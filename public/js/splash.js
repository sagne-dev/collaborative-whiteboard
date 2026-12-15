/* Opening wordmark animation.
 * "co" draws in, zooms up, then "llabSpace" swings in at a tilt and the whole
 * word settles flat in the centre. After a short hold the intro lifts away and
 * reveals the page underneath (which has been loading the whole time).
 * Shown once per visit; tap or press any key to skip. */
(function () {
  'use strict';

  const splash = document.getElementById('splash');
  if (!splash) return;

  const done = () => {
    try { sessionStorage.setItem('cs_intro_seen', '1'); } catch (e) {}
    splash.remove();
  };

  // Already seen this visit (the inline head script hid it before first paint)
  if (document.documentElement.classList.contains('splash-skip')) { done(); return; }

  const word = splash.querySelector('.splash-word');
  const lead = splash.querySelector('.splash-lead');
  const rest = splash.querySelector('.splash-rest');
  if (!word || !lead || !rest || typeof word.animate !== 'function') { done(); return; }

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const EASE_IN_OUT = 'cubic-bezier(0.65, 0, 0.35, 1)';
  let exiting = false;
  let running = [];

  function exit(fast) {
    if (exiting) return;
    exiting = true;
    splash.classList.add('is-done');
    const dur = fast ? 260 : 520;
    running.forEach((a) => { try { a.finish(); } catch (e) {} });
    word.animate(
      [{ transform: getComputedStyle(word).transform === 'none' ? 'none' : getComputedStyle(word).transform, opacity: 1 },
       { transform: 'scale(1.06)', opacity: 0 }],
      { duration: dur, easing: EASE_IN_OUT, fill: 'forwards' }
    );
    splash.animate([{ opacity: 1 }, { opacity: 0 }], { duration: dur, delay: fast ? 0 : 120, easing: EASE_IN_OUT, fill: 'forwards' })
      .finished.then(done, done);
  }

  splash.addEventListener('click', () => exit(true));
  window.addEventListener('keydown', function onKey() { window.removeEventListener('keydown', onKey); exit(true); });

  function play() {
    if (reduceMotion) {
      // No movement: show the finished wordmark, then fade
      word.style.opacity = '1';
      setTimeout(() => exit(false), 900);
      return;
    }

    // Measure so "co" can start dead centre and the full word can end dead centre
    const restW = rest.getBoundingClientRect().width;
    const at = (scale, share) => `translateX(${(restW / 2) * scale * share}px) scale(${scale})`;

    word.style.opacity = '1';
    const T = 2150; // build-up length in ms; the hold and exit follow

    // The whole word: small "co" → zoom up → swing across → settle flat
    running.push(word.animate([
      { offset: 0,    transform: `${at(0.62, 1)} rotate(0deg)`,  easing: 'linear' },
      { offset: 0.27, transform: `${at(0.62, 1)} rotate(0deg)`,  easing: EASE_OUT },
      { offset: 0.5,  transform: `${at(1.4, 1)} rotate(0deg)`,   easing: EASE_IN_OUT },
      { offset: 0.74, transform: `${at(1.08, 0.18)} rotate(-7deg)`, easing: EASE_OUT },
      { offset: 1,    transform: `${at(1, 0)} rotate(0deg)` },
    ], { duration: T, fill: 'forwards' }));

    // "co" draws itself in from left to right
    running.push(lead.animate([
      { clipPath: 'inset(-20% 100% -20% 0)', transform: 'translateY(0.08em)', opacity: 0.4 },
      { clipPath: 'inset(-20% 0% -20% 0)',   transform: 'translateY(0)',      opacity: 1 },
    ], { duration: 620, easing: EASE_OUT, fill: 'forwards' }));

    // "llabSpace" swings in like a door opening towards you, then lands
    running.push(rest.animate([
      { offset: 0,    opacity: 0, transform: 'perspective(600px) translateX(0.6em) rotateY(70deg) skewX(-8deg)', clipPath: 'inset(-20% 100% -20% 0)' },
      { offset: 0.5,  opacity: 0, transform: 'perspective(600px) translateX(0.6em) rotateY(70deg) skewX(-8deg)', clipPath: 'inset(-20% 100% -20% 0)', easing: EASE_OUT },
      { offset: 1,    opacity: 1, transform: 'perspective(600px) translateX(0) rotateY(0deg) skewX(0deg)',      clipPath: 'inset(-20% 0% -20% 0)' },
    ], { duration: T, fill: 'forwards' }));

    running[0].finished.then(() => setTimeout(() => exit(false), 650), () => {});
  }

  // Wait (briefly) for the brand font so the letters don't swap mid-animation
  const fontReady = document.fonts && document.fonts.load
    ? document.fonts.load('800 64px Syne')
    : Promise.resolve();
  Promise.race([fontReady, new Promise((r) => setTimeout(r, 1100))])
    .then(() => requestAnimationFrame(play), () => requestAnimationFrame(play));
})();
