/* Landing + join screen behaviour.
   - "Four spaces" section: scroll-linked nav + small live touches per space
   - Live demo board: simulated collaborators leave sticky notes and strokes,
     visitors can draw with markers
   - Start form + join screen previews
   Depends on app.js globals (showSignIn) being defined first. */
(() => {
  'use strict';

  const scroller = document.getElementById('intro-screen');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const desktopMq = window.matchMedia('(min-width: 961px)');

  const INK = {
    black: '#141414',
    blue: '#2f5bea',
    red: '#e5483b',
    green: '#14a06f',
  };

  // ── Room-name helpers ───────────────────────────────────────────────────────
  const slugify = (v) => v.toLowerCase().trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40);

  const SUGGEST_A = ['friday', 'late', 'sunday', 'rooftop', 'quiet', 'tiny', 'second', 'midnight', 'rainy', 'corner'];
  const SUGGEST_B = ['sketch', 'movie', 'study', 'standup', 'jam', 'debate', 'picnic', 'brainstorm', 'hangout', 'review'];
  const SUGGEST_C = ['club', 'room', 'crew', 'session', 'table', 'night'];
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const suggestRoom = () => `${pick(SUGGEST_A)}-${pick(SUGGEST_B)}-${pick(SUGGEST_C)}`;

  // ── Four spaces: scroll-linked nav ─────────────────────────────────────────
  const items = [...document.querySelectorAll('.lp-show-item')];
  const navLinks = [...document.querySelectorAll('.lp-show-link')];
  const onActivate = {};

  function setActive(id) {
    items.forEach((it) => it.classList.toggle('is-active', it.id === id));
    navLinks.forEach((l) => {
      const on = l.dataset.target === id;
      l.classList.toggle('is-active', on);
      l.setAttribute('aria-current', on ? 'true' : 'false');
    });
    if (onActivate[id]) onActivate[id]();
  }

  if (items.length) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => { if (en.isIntersecting) setActive(en.target.id); });
    }, { root: scroller, rootMargin: '-45% 0px -45% 0px', threshold: 0 });
    items.forEach((it) => io.observe(it));
  }

  const goToItem = (id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: desktopMq.matches ? 'center' : 'start' });
  };

  navLinks.forEach((l) => l.addEventListener('click', () => goToItem(l.dataset.target)));

  // Used by the hero nav links in app.js
  window.lpGoTo = (key) => goToItem(`sc-${key}`);

  document.querySelectorAll('[data-go]').forEach((b) => {
    b.addEventListener('click', () => window.lpGoTo(b.dataset.go));
  });
  document.getElementById('lp-to-top')?.addEventListener('click', () => {
    document.getElementById('intro-page-1')?.scrollIntoView({ behavior: 'smooth' });
  });
  document.getElementById('lp-footer-join')?.addEventListener('click', () => {
    if (typeof showSignIn === 'function') showSignIn();
  });

  // Video call: the speaking ring moves between people
  const tiles = [...document.querySelectorAll('#lp-call-grid .lp-tile')];
  let speakTimer = 0;
  onActivate['sc-videocall'] = () => {
    if (reduceMotion || speakTimer || tiles.length < 2) return;
    let i = 0;
    speakTimer = setInterval(() => {
      const item = document.getElementById('sc-videocall');
      if (!item.classList.contains('is-active')) {
        clearInterval(speakTimer);
        speakTimer = 0;
        return;
      }
      tiles[i].classList.remove('is-speaking');
      i = (i + 1 + Math.floor(Math.random() * (tiles.length - 1))) % tiles.length;
      tiles[i].classList.add('is-speaking');
    }, 2200);
  };

  // AI workspace: the answer streams in once
  const aiAnswer = document.getElementById('lp-ai-answer');
  const AI_LINES = [
    { tag: 'p', text: 'Three you could finish in two weeks:' },
    { tag: 'li', text: 'Time the slowest bus route at rush hour and map where it loses minutes.' },
    { tag: 'li', text: 'Survey your class on how they get to school, then chart it.' },
    { tag: 'li', text: 'Sketch a bike-parking plan for one busy street.' },
  ];
  let aiStarted = false;
  function renderAi(full) {
    aiAnswer.innerHTML = '';
    const list = document.createElement('ol');
    const els = AI_LINES.map((line) => {
      const el = document.createElement(line.tag);
      if (line.tag === 'li') list.appendChild(el); else aiAnswer.appendChild(el);
      if (full) el.textContent = line.text;
      return el;
    });
    aiAnswer.appendChild(list);
    return els;
  }
  if (aiAnswer) {
    if (reduceMotion) renderAi(true);
    onActivate['sc-aiworkspace'] = () => {
      if (aiStarted || reduceMotion) return;
      aiStarted = true;
      const els = renderAi(false);
      let line = 0, ch = 0;
      aiAnswer.classList.add('is-streaming');
      const tick = () => {
        if (line >= AI_LINES.length) { aiAnswer.classList.remove('is-streaming'); return; }
        ch += 3;
        els[line].textContent = AI_LINES[line].text.slice(0, ch);
        if (ch >= AI_LINES[line].text.length) { line++; ch = 0; setTimeout(tick, 220); }
        else setTimeout(tick, 22);
      };
      setTimeout(tick, 500);
    };
  }

  // ── Start form ─────────────────────────────────────────────────────────────
  const startForm = document.getElementById('lp-start-form');
  const startInput = document.getElementById('lp-room-input');
  const startPrefix = document.getElementById('lp-start-prefix');
  const roomInput = document.getElementById('room-input');
  const nameInput = document.getElementById('name-input');

  if (startPrefix) startPrefix.textContent = `${location.host}/?room=`;

  startForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const room = slugify(startInput.value) || startInput.placeholder;
    if (roomInput) {
      roomInput.value = room;
      roomInput.dispatchEvent(new Event('input'));
    }
    if (typeof showSignIn === 'function') showSignIn();
  });

  // ── Join screen previews ───────────────────────────────────────────────────
  const urlHost = document.getElementById('join-url-host');
  const urlRoom = document.getElementById('join-url-room');
  const youName = document.getElementById('join-you-name');
  const youAvatar = document.getElementById('join-you-avatar');
  const roomHelp = document.getElementById('room-help');
  const invite = document.getElementById('join-invite');

  if (urlHost) urlHost.textContent = location.host;

  const syncRoom = () => {
    if (!roomInput) return;
    const room = roomInput.value.trim();
    if (urlRoom) urlRoom.textContent = room ? encodeURIComponent(room) : 'lobby';
    if (roomHelp) {
      roomHelp.textContent = room
        ? 'Anyone with this room name or link can join you.'
        : 'Leave it empty to join the lobby.';
    }
  };
  const syncName = () => {
    if (!nameInput) return;
    const name = nameInput.value.trim();
    if (youName) youName.textContent = name || 'You';
    if (youAvatar) youAvatar.textContent = name ? name[0].toUpperCase() : 'You';
    youAvatar?.classList.toggle('is-initial', !!name);
  };
  roomInput?.addEventListener('input', syncRoom);
  nameInput?.addEventListener('input', syncName);
  document.getElementById('join-suggest')?.addEventListener('click', () => {
    roomInput.value = suggestRoom();
    syncRoom();
    roomInput.focus();
  });

  const invitedRoom = new URLSearchParams(location.search).get('room');
  if (invitedRoom && invite) {
    invite.textContent = `You've been invited to ${invitedRoom}`;
    invite.classList.remove('hidden');
  }
  syncRoom();
  syncName();

  // ── Live demo board ─────────────────────────────────────────────────────────
  const board = document.getElementById('lp-board');
  const ghostCanvas = document.getElementById('lp-board-ghosts');
  const drawCanvas = document.getElementById('lp-board-canvas');
  const notesLayer = document.getElementById('lp-board-notes');
  const cursorLayer = document.getElementById('lp-board-cursors');
  if (!board || !ghostCanvas || !drawCanvas) return;

  const gctx = ghostCanvas.getContext('2d');
  const dctx = drawCanvas.getContext('2d');
  let W = 0, H = 0, dpr = 1;
  const userStrokes = []; // normalised points so strokes survive resizes
  let penColor = 'black';

  function strokePath(ctx, pts, color, width, upto = pts.length) {
    if (upto < 2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < upto - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2;
      const my = (pts[i][1] + pts[i + 1][1]) / 2;
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
    }
    const last = pts[upto - 1];
    ctx.lineTo(last[0], last[1]);
    ctx.stroke();
  }

  const markerWidth = () => Math.max(2.5, Math.min(4, W / 220));

  function redrawUser() {
    dctx.clearRect(0, 0, W, H);
    userStrokes.forEach((s) => {
      const pts = s.pts.map(([x, y]) => [x * W, y * H]);
      if (pts.length === 1) pts.push([pts[0][0] + 0.1, pts[0][1] + 0.1]);
      strokePath(dctx, pts, INK[s.color], markerWidth());
    });
  }

  function makeCursor(name, color) {
    const el = document.createElement('div');
    el.className = 'lp-cursor';
    el.innerHTML = `<svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 1.5 15.5 8 9 9.6 6.2 16z" /></svg><span>${name}</span>`;
    cursorLayer.appendChild(el);
    const api = {
      el,
      setColor(c) { el.style.setProperty('--c', INK[c]); },
      show(x, y) {
        el.style.transform = `translate(${x}px, ${y}px)`;
        el.classList.add('is-visible');
      },
      hide() { el.classList.remove('is-visible'); },
    };
    api.setColor(color);
    return api;
  }

  // Visitor drawing
  let active = null;
  const youCursor = makeCursor('You', 'black');

  const localPoint = (e) => {
    const r = drawCanvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };

  drawCanvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drawCanvas.setPointerCapture(e.pointerId);
    active = { color: penColor, pts: [localPoint(e)] };
    userStrokes.push(active);
    board.classList.add('has-drawn');
    redrawUser();
  });
  drawCanvas.addEventListener('pointermove', (e) => {
    const [x, y] = localPoint(e);
    if (e.pointerType === 'mouse') youCursor.show(x * W, y * H);
    if (!active) return;
    active.pts.push([x, y]);
    redrawUser();
  });
  const endStroke = () => { active = null; };
  drawCanvas.addEventListener('pointerup', endStroke);
  drawCanvas.addEventListener('pointercancel', endStroke);
  drawCanvas.addEventListener('pointerleave', () => youCursor.hide());

  document.querySelectorAll('.lp-marker').forEach((btn) => {
    btn.addEventListener('click', () => {
      penColor = btn.dataset.color;
      document.querySelectorAll('.lp-marker').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      youCursor.setColor(penColor);
      document.getElementById('lp-you-avatar')?.style.setProperty('--c', `var(--m-${penColor})`);
    });
  });

  document.getElementById('lp-board-clear')?.addEventListener('click', () => {
    userStrokes.length = 0;
    board.classList.remove('has-drawn');
    redrawUser();
    restartGhosts();
  });

  // ── Simulated collaborators ────────────────────────────────────────────────
  const people = {
    maya: { name: 'Maya', color: 'blue' },
    theo: { name: 'Theo', color: 'red' },
    sami: { name: 'Sami', color: 'green' },
  };
  Object.values(people).forEach((p) => { p.cursor = makeCursor(p.name, p.color); });

  let ops = [];
  let loopLength = 15;

  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
  const lerp = (a, b, t) => a + (b - a) * t;

  function curvePts(x1, y1, cx, cy, x2, y2) {
    const pts = [];
    for (let i = 0; i <= 28; i++) {
      const t = i / 28;
      pts.push([
        (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * cx + t * t * x2,
        (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * cy + t * t * y2,
      ]);
    }
    return pts;
  }

  function arrowHead(x, y, angle, size) {
    return [
      [x + Math.cos(angle + 2.55) * size, y + Math.sin(angle + 2.55) * size],
      [x, y],
      [x + Math.cos(angle - 2.55) * size, y + Math.sin(angle - 2.55) * size],
    ];
  }

  function makeNote(who, text) {
    const el = document.createElement('div');
    el.className = 'lp-note';
    el.style.setProperty('--c', `var(--m-${people[who].color})`);
    el.innerHTML = `<p></p><span class="lp-note-by">${people[who].name}</span>`;
    notesLayer.appendChild(el);
    return { el, textEl: el.querySelector('p'), text };
  }

  function buildScript() {
    if (!W || !H) return;
    notesLayer.innerHTML = '';

    const narrow = W < 560;
    const nw = narrow ? Math.min(150, W * 0.44) : Math.max(150, Math.min(196, W * 0.25));
    const nh = nw * 0.78;
    const pad = Math.max(16, W * 0.05);

    const maya = narrow ? [pad, H * 0.17] : [W * 0.07, H * 0.2];
    const theo = narrow ? [W - nw - pad, H * 0.4] : [Math.min(W * 0.58, W - nw - pad), H * 0.3];
    const sami = narrow ? [pad, H * 0.63] : [W * 0.2, H * 0.6];

    const notes = [
      { who: 'maya', text: 'Movie night on Friday?', at: maya, t0: 0.6, dur: 1.5 },
      { who: 'theo', text: "I'm in. 8pm works for me", at: theo, t0: 3.0, dur: 1.6 },
      { who: 'sami', text: "I'll bring snacks", at: sami, t0: 7.0, dur: 1.2 },
    ];

    ops = [];
    notes.forEach((n) => {
      const ne = makeNote(n.who, n.text);
      ne.el.style.width = `${nw}px`;
      ne.el.style.minHeight = `${nh}px`;
      ne.el.style.left = `${n.at[0]}px`;
      ne.el.style.top = `${n.at[1]}px`;
      ops.push({ who: n.who, type: 'note', note: ne, x: n.at[0], y: n.at[1], w: nw, h: nh, t0: n.t0, dur: n.dur });
    });

    const width = markerWidth();
    let a0, a1, ac;
    if (narrow) {
      a0 = [maya[0] + nw * 0.6, maya[1] + nh + 8];
      a1 = [theo[0] + nw * 0.3, theo[1] - 10];
      ac = [a0[0] + 10, a1[1] - 4];
    } else {
      a0 = [maya[0] + nw + 10, maya[1] + nh * 0.4];
      a1 = [theo[0] - 12, theo[1] + nh * 0.35];
      ac = [(a0[0] + a1[0]) / 2, Math.min(a0[1], a1[1]) - H * 0.07];
    }
    const angle = Math.atan2(a1[1] - ac[1], a1[0] - ac[0]);
    ops.push({ who: 'theo', type: 'path', pts: curvePts(...a0, ...ac, ...a1), width, t0: 5.0, dur: 0.8 });
    ops.push({ who: 'theo', type: 'path', pts: arrowHead(...a1, angle, 11), width, t0: 5.85, dur: 0.25 });

    // Sami ticks Theo's note
    const cx = theo[0] + nw - 6, cy = theo[1] - 8;
    ops.push({ who: 'sami', type: 'path', pts: [[cx - 12, cy], [cx - 4, cy + 9], [cx + 14, cy - 13]], width, t0: 8.8, dur: 0.45 });

    ops.sort((a, b) => a.t0 - b.t0);
    loopLength = 15;

    people.maya.home = [W * 0.05, H * 0.9];
    people.theo.home = [W * 0.82, H * 0.86];
    people.sami.home = [W * 0.86, H * 0.2];
  }

  function opHead(op, p) {
    if (op.type === 'note') {
      if (p <= 0) return [op.x + op.w * 0.2, op.y + op.h * 0.3];
      return [op.x + op.w * (0.18 + 0.6 * p), op.y + op.h * 0.45];
    }
    const idx = Math.min(op.pts.length - 1, Math.floor(p * (op.pts.length - 1)));
    return op.pts[idx];
  }
  const opStart = (op) => opHead(op, 0);
  const opEnd = (op) => opHead(op, 1);

  function renderGhosts(t) {
    if (!W) return;
    gctx.clearRect(0, 0, W, H);

    const fadeStart = loopLength - 2;
    const alpha = t > fadeStart ? Math.max(0, 1 - (t - fadeStart) / 1.3) : 1;
    gctx.globalAlpha = alpha;
    notesLayer.style.opacity = alpha;

    ops.forEach((op) => {
      const p = Math.min(1, Math.max(0, (t - op.t0) / op.dur));
      if (op.type === 'note') {
        op.note.el.classList.toggle('is-in', t >= op.t0);
        const n = Math.round(op.note.text.length * p);
        if (op.note.textEl.textContent.length !== n) op.note.textEl.textContent = op.note.text.slice(0, n);
        return;
      }
      if (p <= 0) return;
      const upto = Math.max(2, Math.ceil(p * op.pts.length));
      strokePath(gctx, op.pts, INK[people[op.who].color], op.width, upto);
    });
    gctx.globalAlpha = 1;

    Object.entries(people).forEach(([key, person]) => {
      const mine = ops.filter((o) => o.who === key);
      let pos = person.home;
      if (mine.length) {
        const first = mine[0];
        const last = mine[mine.length - 1];
        const travel = 1.0;
        if (t < first.t0) {
          const k = ease(Math.min(1, Math.max(0, (t - (first.t0 - travel)) / travel)));
          const s = opStart(first);
          pos = [lerp(person.home[0], s[0], k), lerp(person.home[1], s[1], k)];
        } else if (t > last.t0 + last.dur) {
          const k = ease(Math.min(1, (t - (last.t0 + last.dur)) / 1.6));
          const e = opEnd(last);
          const rest = [e[0] + W * 0.04, e[1] + H * 0.1];
          pos = [lerp(e[0], rest[0], k), lerp(e[1], rest[1], k)];
        } else {
          for (let i = 0; i < mine.length; i++) {
            const op = mine[i];
            if (t >= op.t0 && t <= op.t0 + op.dur) {
              pos = opHead(op, (t - op.t0) / op.dur);
              break;
            }
            const next = mine[i + 1];
            if (next && t > op.t0 + op.dur && t < next.t0) {
              const k = ease((t - (op.t0 + op.dur)) / (next.t0 - (op.t0 + op.dur)));
              const a = opEnd(op), b = opStart(next);
              pos = [lerp(a[0], b[0], k), lerp(a[1], b[1], k)];
              break;
            }
          }
        }
      }
      // keep the name tag inside the board
      person.cursor.show(Math.min(pos[0], W - 64), Math.min(pos[1], H - 36));
    });
  }

  let lastT = 0;
  let startTime = 0;
  let raf = 0;
  let running = false;
  let inView = false;

  function frame(now) {
    lastT = ((now - startTime) / 1000) % loopLength;
    renderGhosts(lastT);
    raf = requestAnimationFrame(frame);
  }

  function play() {
    if (running || reduceMotion) return;
    running = true;
    startTime = performance.now() - lastT * 1000;
    raf = requestAnimationFrame(frame);
  }

  function pause() {
    running = false;
    cancelAnimationFrame(raf);
  }

  const settled = () => loopLength - 2.5; // everything drawn, before the fade

  function restartGhosts() {
    lastT = 0;
    startTime = performance.now();
    if (reduceMotion) renderGhosts(settled());
  }

  function sizeCanvases() {
    const r = board.getBoundingClientRect();
    if (!r.width || !r.height) return;
    W = r.width; H = r.height;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    [ghostCanvas, drawCanvas].forEach((c) => {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    });
    gctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redrawUser();
    buildScript();
    renderGhosts(reduceMotion ? settled() : lastT);
  }

  sizeCanvases();
  new ResizeObserver(sizeCanvases).observe(board);
  new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      inView = en.isIntersecting;
      if (inView) play(); else pause();
    });
  }, { root: scroller, threshold: 0.2 }).observe(board);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
    else if (inView) play();
  });
})();
