/* ════════════════════════════════════════════════════════════════════════════
   Whiteboard engine
   Infinite canvas with camera (pan / zoom), shape tools, selection, styles.
   Shapes live in app.js `state.strokes` and sync over the room WebSocket:
     create  → { type: 'stroke', stroke: shape }
     update  → { type: 'update_stroke', stroke }
     delete  → { type: 'delete_strokes', ids }
   Legacy freehand strokes ({ color, width, points } with no `type`) still render.
   ════════════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  const bridge = window._appBoardBridge;
  const canvas = document.getElementById('canvas');
  const wrap = document.getElementById('canvas-wrap');
  if (!bridge || !canvas || !wrap) return;

  const { state } = bridge;
  const send = (msg) => bridge.send(msg);
  const ctx = canvas.getContext('2d');
  const editor = document.getElementById('wb-text-editor');
  const $ = (id) => document.getElementById(id);

  // ── Style tokens ───────────────────────────────────────────────────────────
  const COLOR_ORDER = ['black', 'grey', 'light-violet', 'violet', 'blue', 'light-blue', 'yellow', 'orange', 'green', 'light-green', 'light-red', 'red'];
  const COLORS = {
    grey: '#9aa3ad',
    'light-violet': '#e085f4',
    violet: '#ae3ec9',
    blue: '#4465e9',
    'light-blue': '#4ba1f1',
    yellow: '#f1ac4b',
    orange: '#e16919',
    green: '#099268',
    'light-green': '#4cb05e',
    'light-red': '#f87777',
    red: '#e03131',
  };
  const STROKE = { s: 2, m: 3.5, l: 5.5, xl: 9 };
  const FONT = { s: 18, m: 24, l: 34, xl: 48 };
  // Size is a number (stroke width in px) from the slider; old shapes may still use s/m/l/xl
  const SIZE_MIN = 0.5, SIZE_MAX = 120;
  const sizeW = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : STROKE[v] || STROKE.m);
  const fontPx = (v) => (typeof v === 'number' ? Math.max(8, 12 + v * 3.5) : FONT[v] || FONT.m);
  const noteFontPx = (s) => (s.size == null && s.bgColor ? 14 : Math.max(10, 12 + sizeW(s.size) * 2.3));
  // Slider runs 0..1000 on a log scale so thin lines stay precise and huge ones are reachable
  const sliderToSize = (v) => Math.round(SIZE_MIN * Math.pow(SIZE_MAX / SIZE_MIN, v / 1000) * 10) / 10;
  const sizeToSlider = (w) => Math.round(1000 * Math.log(Math.max(SIZE_MIN, w) / SIZE_MIN) / Math.log(SIZE_MAX / SIZE_MIN));
  const GEO = new Set(['rect', 'ellipse', 'triangle', 'diamond', 'star']);
  const FREEHAND = new Set(['draw', 'highlight', 'sketch3d', 'mathgraph']);
  const FONT_FAMILY = "'Geist', 'Inter', system-ui, sans-serif";

  const isDark = () => document.documentElement.getAttribute('data-theme') !== 'light'
    && !document.body.classList.contains('light-theme');

  function colorHex(token) {
    if (!token) return isDark() ? '#f2f2f2' : '#1d1d1d';
    if (token === 'black') return isDark() ? '#f2f2f2' : '#1d1d1d';
    if (COLORS[token]) return COLORS[token];
    // legacy hex colours: keep white / black readable in either theme
    const t = String(token).toLowerCase();
    if (!isDark() && (t === '#ffffff' || t === '#fff')) return '#1d1d1d';
    if (isDark() && (t === '#000000' || t === '#000')) return '#f2f2f2';
    return token;
  }

  function mixWhite(hex, amount) {
    const h = hex.replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const m = (c) => Math.round(c + (255 - c) * amount);
    return `rgb(${m(r)}, ${m(g)}, ${m(b)})`;
  }

  function noteFill(s) {
    if (s.bgColor) return s.bgColor;
    if (!s.color || s.color === 'black') return '#fff1a8';
    return mixWhite(COLORS[s.color] || '#999999', 0.72);
  }

  // ── Persistent style ──────────────────────────────────────────────────────
  const style = Object.assign(
    { color: 'black', opacity: 1, fill: 'none', dash: 'draw', size: 'm' },
    (() => { try { return JSON.parse(localStorage.getItem('wb-style') || '{}'); } catch { return {}; } })()
  );
  const saveStyle = () => { try { localStorage.setItem('wb-style', JSON.stringify(style)); } catch {} };

  // ── Camera ────────────────────────────────────────────────────────────────
  const view = { x: 0, y: 0, z: 1 };
  let W = 0, H = 0, dpr = 1;
  const toWorld = (sx, sy) => [(sx - view.x) / view.z, (sy - view.y) / view.z];
  const toScreen = (wx, wy) => [wx * view.z + view.x, wy * view.z + view.y];

  // ── Pages ─────────────────────────────────────────────────────────────────
  // The board is a stack of pages shown one at a time, like slides. Every
  // screen shows exactly one whole page; scrolling or swiping moves to the
  // next one. Pages have one shape for everyone so drawings line up on any
  // device. There is always one empty page after the last page with content.
  const PAGE_W = 1400;
  const PAGE_H = 900;
  const PAGE_PAD = 12;      // breathing room around the page, in screen px
  const MAX_ZOOM_FACTOR = 8;
  let page = 1;

  const pageTop = (n = page) => (n - 1) * PAGE_H;
  const fitZoom = () => (W && H ? Math.min((W - PAGE_PAD * 2) / PAGE_W, (H - PAGE_PAD * 2) / PAGE_H) : 1);
  const minZoom = fitZoom;
  const maxZoom = () => fitZoom() * MAX_ZOOM_FACTOR;
  const isZoomedIn = () => view.z > fitZoom() * 1.02;

  // Pages that hold something, plus one empty page after them
  function pageCount() {
    let bottom = 0;
    for (const s of state.strokes.values()) {
      if (state.deleted.has(s.id)) continue;
      const b = bounds(s);
      if (b.y + b.h > bottom) bottom = b.y + b.h;
    }
    if (state.currentStroke) {
      const b = bounds(state.currentStroke);
      bottom = Math.max(bottom, b.y + b.h);
    }
    const used = Math.max(1, Math.ceil((bottom - 0.5) / PAGE_H));
    return used + 1;
  }

  // Keep the current page on screen: centred when it fits, edge-clamped when zoomed in
  function clampView() {
    if (!W || !H) return;
    view.z = Math.min(maxZoom(), Math.max(minZoom(), view.z));
    const pw = PAGE_W * view.z;
    const ph = PAGE_H * view.z;
    view.x = pw <= W ? (W - pw) / 2 : Math.min(0, Math.max(W - pw, view.x));
    let py = view.y + pageTop() * view.z; // screen y of the page's top edge
    py = ph <= H ? (H - ph) / 2 : Math.min(0, Math.max(H - ph, py));
    view.y = py - pageTop() * view.z;
  }

  function currentPage() { return page; }

  function goToPage(n) {
    const p = Math.min(pageCount(), Math.max(1, n));
    if (editing) finishEditing();
    page = p;
    view.z = fitZoom();
    view.y = -pageTop() * view.z;
    onCamera();
    flashPage();
  }

  // A short fade so the jump to another page reads as a page turn
  function flashPage() {
    canvas.classList.remove('is-turning');
    void canvas.offsetWidth;
    canvas.classList.add('is-turning');
  }

  function zoomAt(sx, sy, nz) {
    nz = Math.min(maxZoom(), Math.max(minZoom(), nz));
    const [wx, wy] = toWorld(sx, sy);
    view.z = nz;
    view.x = sx - wx * nz;
    view.y = sy - wy * nz;
    onCamera();
  }

  // Clamp a world point into the current page so nothing spills onto the next one
  function clampToPage(x, y) {
    return [Math.min(PAGE_W, Math.max(0, x)), Math.min(pageTop() + PAGE_H, Math.max(pageTop(), y))];
  }
  const insidePage = (x, y) => x >= 0 && x <= PAGE_W && y >= pageTop() && y <= pageTop() + PAGE_H;

  function updatePageUI() {
    const label = $('wb-zoom-label');
    // 100% means "the whole page fits the screen"
    if (label) label.textContent = `${Math.round((view.z / fitZoom()) * 100)}%`;
    const total = pageCount();
    const pl = $('wb-page-label');
    const pageText = `Page ${page} of ${Math.max(total, page)}`;
    if (pl && pl.textContent !== pageText) pl.textContent = pageText;
    const up = $('wb-page-up');
    const down = $('wb-page-down');
    if (up) up.disabled = page <= 1;
    if (down) down.disabled = page >= total;
  }

  function onCamera() {
    clampView();
    updatePageUI();
    placeAllCursors();
    if (editing) positionEditor();
    render();
  }

  // ── Shape helpers ─────────────────────────────────────────────────────────
  const kindOf = (s) => s.type || 'draw';
  const visibleShapes = () => [...state.strokes.values()]
    .filter((s) => !state.deleted.has(s.id))
    .sort((a, b) => a.ts - b.ts);

  const newId = () => `${state.userId || 'u'}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const clone = (s) => JSON.parse(JSON.stringify(s));

  function measureText(s) {
    const fs = fontPx(s.size || 'm');
    ctx.save();
    ctx.font = `500 ${fs}px ${FONT_FAMILY}`;
    const lines = String(s.text || '').split('\n');
    const w = Math.max(fs * 0.6, ...lines.map((l) => ctx.measureText(l || ' ').width));
    ctx.restore();
    return { w, h: lines.length * fs * 1.3, fs, lines };
  }

  function bounds(s) {
    const k = kindOf(s);
    if (k === 'draw' || k === 'highlight' || k === 'arrow' || k === 'line') {
      const pts = s.points || [];
      if (!pts.length) return { x: 0, y: 0, w: 0, h: 0 };
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of pts) {
        if (x < x0) x0 = x; if (y < y0) y0 = y;
        if (x > x1) x1 = x; if (y > y1) y1 = y;
      }
      const pad = (s.width || sizeW(s.size || 'm')) / 2;
      return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
    }
    if (k === 'text') {
      const m = measureText(s);
      return { x: s.x, y: s.y, w: m.w, h: m.h };
    }
    if (k === 'sticky') return { x: s.x ?? 100, y: s.y ?? 100, w: s.w || 200, h: s.h || 200 };
    return { x: Math.min(s.x, s.x + s.w), y: Math.min(s.y, s.y + s.h), w: Math.abs(s.w), h: Math.abs(s.h) };
  }

  function distToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  function hitShape(s, x, y, tol) {
    const k = kindOf(s);
    if (k === 'draw' || k === 'highlight' || k === 'arrow' || k === 'line') {
      const pts = s.points || [];
      const r = (s.width || sizeW(s.size || 'm')) * (k === 'highlight' ? 2 : 0.5) + tol;
      if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) < r;
      for (let i = 1; i < pts.length; i++) {
        if (distToSeg(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) < r) return true;
      }
      return false;
    }
    const b = bounds(s);
    return x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol;
  }

  function topHit(x, y) {
    const tol = 6 / view.z;
    const shapes = visibleShapes();
    for (let i = shapes.length - 1; i >= 0; i--) {
      if (hitShape(shapes[i], x, y, tol)) return shapes[i];
    }
    return null;
  }

  // Deterministic jitter so the "draw" line style looks hand-made but stable
  function seeded(id) {
    let h = 2166136261;
    for (let i = 0; i < String(id).length; i++) h = Math.imul(h ^ String(id).charCodeAt(i), 16777619);
    return () => {
      h = Math.imul(h ^ (h >>> 15), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
  }

  // ── Rendering ─────────────────────────────────────────────────────────────
  function applyDash(c, dash, width) {
    if (dash === 'dashed') c.setLineDash([width * 3, width * 2.5]);
    else if (dash === 'dotted') c.setLineDash([0.01, width * 2.4]);
    else c.setLineDash([]);
  }

  function smoothPath(c, pts) {
    c.beginPath();
    c.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2;
      const my = (pts[i][1] + pts[i + 1][1]) / 2;
      c.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
    }
    const last = pts[pts.length - 1];
    c.lineTo(last[0], last[1]);
  }

  function geoOutline(s) {
    const b = bounds(s);
    const { x, y, w, h } = b;
    switch (s.geo) {
      case 'ellipse': {
        const pts = [];
        for (let i = 0; i <= 48; i++) {
          const a = (i / 48) * Math.PI * 2;
          pts.push([x + w / 2 + Math.cos(a) * w / 2, y + h / 2 + Math.sin(a) * h / 2]);
        }
        return { pts, closed: true, curved: true };
      }
      case 'triangle': return { pts: [[x + w / 2, y], [x + w, y + h], [x, y + h]], closed: true };
      case 'diamond': return { pts: [[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]], closed: true };
      case 'star': {
        const pts = [];
        for (let i = 0; i < 10; i++) {
          const a = -Math.PI / 2 + (i * Math.PI) / 5;
          const r = i % 2 === 0 ? 1 : 0.42;
          pts.push([x + w / 2 + Math.cos(a) * (w / 2) * r, y + h / 2 + Math.sin(a) * (h / 2) * r]);
        }
        return { pts, closed: true };
      }
      default: return { pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true, rect: true };
    }
  }

  function traceGeo(c, s, rough) {
    const o = geoOutline(s);
    const b = bounds(s);
    if (!rough) {
      c.beginPath();
      if (o.rect && typeof c.roundRect === 'function') c.roundRect(b.x, b.y, b.w, b.h, Math.min(8, b.w / 4, b.h / 4));
      else if (s.geo === 'ellipse') c.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
      else { c.moveTo(...o.pts[0]); o.pts.slice(1).forEach((p) => c.lineTo(...p)); c.closePath(); }
      return;
    }
    // hand-drawn: wobble each vertex slightly and overshoot the closing point
    const rnd = seeded(s.id);
    const amt = Math.min(3, Math.max(b.w, b.h) * 0.015 + 0.8);
    const jit = (p) => [p[0] + (rnd() - 0.5) * amt * 2, p[1] + (rnd() - 0.5) * amt * 2];
    if (o.curved) {
      const pts = o.pts.map(jit);
      pts.push(pts[1]);
      smoothPath(c, pts);
      return;
    }
    const pts = o.pts.map(jit);
    c.beginPath();
    c.moveTo(...pts[0]);
    for (let i = 1; i <= pts.length; i++) {
      const a = pts[i - 1], p = pts[i % pts.length];
      const mx = (a[0] + p[0]) / 2 + (rnd() - 0.5) * amt;
      const my = (a[1] + p[1]) / 2 + (rnd() - 0.5) * amt;
      c.quadraticCurveTo(mx, my, p[0], p[1]);
    }
  }

  function fillPattern(c, color) {
    const p = document.createElement('canvas');
    p.width = p.height = 10;
    const pc = p.getContext('2d');
    pc.strokeStyle = color;
    pc.globalAlpha = 0.55;
    pc.lineWidth = 1.5;
    pc.beginPath();
    pc.moveTo(0, 10); pc.lineTo(10, 0);
    pc.moveTo(-2, 2); pc.lineTo(2, -2);
    pc.moveTo(8, 12); pc.lineTo(12, 8);
    pc.stroke();
    return c.createPattern(p, 'repeat');
  }

  function wrapLines(c, text, maxW) {
    const out = [];
    String(text || '').split('\n').forEach((para) => {
      let line = '';
      para.split(' ').forEach((word) => {
        const test = line ? `${line} ${word}` : word;
        if (c.measureText(test).width > maxW && line) { out.push(line); line = word; }
        else line = test;
      });
      out.push(line);
    });
    return out;
  }

  const imgCache = new Map();
  function getImage(src) {
    if (!src) return null;
    let entry = imgCache.get(src);
    if (!entry) {
      const img = new Image();
      entry = { img, ready: false };
      img.onload = () => { entry.ready = true; render(); };
      img.src = src;
      imgCache.set(src, entry);
    }
    return entry.ready ? entry.img : null;
  }

  function drawShape(c, s) {
    const k = kindOf(s);
    const color = colorHex(s.color);
    c.save();
    c.globalAlpha = s.opacity ?? 1;
    c.lineCap = 'round';
    c.lineJoin = 'round';

    if (k === 'draw' || k === 'highlight') {
      const pts = s.points || [];
      const width = s.width || sizeW(s.size || 'm');
      if (!pts.length) { c.restore(); return; }
      if (k === 'highlight') {
        c.globalAlpha *= 0.35;
        c.globalCompositeOperation = isDark() ? 'screen' : 'multiply';
      }
      const w = k === 'highlight' ? width * 4 : width;
      if (pts.length === 1) {
        c.fillStyle = color;
        c.beginPath();
        c.arc(pts[0][0], pts[0][1], w / 2, 0, Math.PI * 2);
        c.fill();
      } else {
        c.strokeStyle = color;
        c.lineWidth = w;
        applyDash(c, s.dash, w);
        smoothPath(c, pts);
        c.stroke();
      }
    } else if (k === 'geo') {
      const width = sizeW(s.size || 'm');
      const rough = (s.dash || 'draw') === 'draw';
      if (s.fill && s.fill !== 'none') {
        traceGeo(c, s, rough);
        if (s.fill === 'semi') c.fillStyle = isDark() ? '#1c1c1f' : '#f3f4f6';
        else if (s.fill === 'solid') c.fillStyle = mixWhite(COLORS[s.color] || (isDark() ? '#8a8a8a' : '#1d1d1d'), isDark() ? 0.25 : 0.78);
        else c.fillStyle = fillPattern(c, color);
        c.fill();
      }
      c.strokeStyle = color;
      c.lineWidth = width;
      applyDash(c, s.dash, width);
      traceGeo(c, s, rough);
      c.stroke();
    } else if (k === 'arrow' || k === 'line') {
      const pts = s.points || [];
      if (pts.length < 2) { c.restore(); return; }
      const width = sizeW(s.size || 'm');
      const [a, b] = [pts[0], pts[pts.length - 1]];
      c.strokeStyle = color;
      c.lineWidth = width;
      applyDash(c, s.dash, width);
      c.beginPath();
      if ((s.dash || 'draw') === 'draw') {
        const rnd = seeded(s.id);
        const mx = (a[0] + b[0]) / 2 + (rnd() - 0.5) * 3;
        const my = (a[1] + b[1]) / 2 + (rnd() - 0.5) * 3;
        c.moveTo(a[0], a[1]);
        c.quadraticCurveTo(mx, my, b[0], b[1]);
      } else {
        c.moveTo(a[0], a[1]);
        c.lineTo(b[0], b[1]);
      }
      c.stroke();
      if (k === 'arrow' && Math.hypot(b[0] - a[0], b[1] - a[1]) > 4) {
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const len = 10 + width * 2.4;
        c.setLineDash([]);
        c.beginPath();
        c.moveTo(b[0] + Math.cos(ang + 2.6) * len, b[1] + Math.sin(ang + 2.6) * len);
        c.lineTo(b[0], b[1]);
        c.lineTo(b[0] + Math.cos(ang - 2.6) * len, b[1] + Math.sin(ang - 2.6) * len);
        c.stroke();
      }
    } else if (k === 'text') {
      if (editing && editing.id === s.id) { c.restore(); return; }
      const m = measureText(s);
      c.fillStyle = color;
      c.font = `500 ${m.fs}px ${FONT_FAMILY}`;
      c.textBaseline = 'top';
      m.lines.forEach((line, i) => c.fillText(line, s.x, s.y + i * m.fs * 1.3 + m.fs * 0.1));
    } else if (k === 'sticky') {
      const b = bounds(s);
      c.save();
      c.shadowColor = 'rgba(0, 0, 0, 0.16)';
      c.shadowBlur = 14;
      c.shadowOffsetY = 4;
      c.fillStyle = noteFill(s);
      c.beginPath();
      if (typeof c.roundRect === 'function') c.roundRect(b.x, b.y, b.w, b.h, 6);
      else c.rect(b.x, b.y, b.w, b.h);
      c.fill();
      c.restore();
      if (!(editing && editing.id === s.id)) {
        const fs = noteFontPx(s);
        c.fillStyle = '#1d1d1d';
        c.font = `500 ${fs}px ${FONT_FAMILY}`;
        c.textBaseline = 'top';
        const lines = wrapLines(c, s.text, b.w - 32);
        const maxLines = Math.floor((b.h - 32) / (fs * 1.3));
        lines.slice(0, Math.max(1, maxLines)).forEach((line, i) => c.fillText(line, b.x + 16, b.y + 16 + i * fs * 1.3));
      }
    } else if (k === 'image') {
      const b = bounds(s);
      const img = getImage(s.src);
      if (img) c.drawImage(img, b.x, b.y, b.w, b.h);
      else {
        c.fillStyle = isDark() ? '#1c1c1f' : '#eceef1';
        c.fillRect(b.x, b.y, b.w, b.h);
      }
    }
    c.restore();
  }

  // Screen rectangle of the current page
  function pageRect() {
    const [x, y] = toScreen(0, pageTop());
    return { x, y, w: PAGE_W * view.z, h: PAGE_H * view.z };
  }

  // Backdrop around the page, the page sheet itself, and its dot grid
  function drawPageSheet() {
    const pr = pageRect();
    ctx.fillStyle = isDark() ? '#0a0a0b' : '#e9ebee';
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.shadowColor = isDark() ? 'rgba(0, 0, 0, 0.6)' : 'rgba(0, 0, 0, 0.12)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = isDark() ? '#141416' : '#ffffff';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(pr.x, pr.y, pr.w, pr.h, 10);
    else ctx.rect(pr.x, pr.y, pr.w, pr.h);
    ctx.fill();
    ctx.restore();

    ctx.save();
    clipToPage();
    let step = 24;
    while (step * view.z < 14) step *= 2;
    const s = step * view.z;
    ctx.fillStyle = isDark() ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.08)';
    const r = Math.max(0.7, Math.min(1.2, view.z * 1.4));
    // Dots are anchored to the page corner, starting at the first one on screen
    const x0 = pr.x + Math.max(0, Math.ceil(-pr.x / s)) * s;
    const y0 = pr.y + Math.max(0, Math.ceil(-pr.y / s)) * s;
    for (let x = x0; x < Math.min(W, pr.x + pr.w); x += s) {
      for (let y = y0; y < Math.min(H, pr.y + pr.h); y += s) {
        ctx.fillRect(x - r / 2, y - r / 2, r, r);
      }
    }
    ctx.restore();
  }

  function clipToPage() {
    const pr = pageRect();
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(pr.x, pr.y, pr.w, pr.h, 10);
    else ctx.rect(pr.x, pr.y, pr.w, pr.h);
    ctx.clip();
  }

  const ACCENT = '#4465e9';

  function drawSelection() {
    if (!selected.size) return;
    const shapes = [...selected].map((id) => state.strokes.get(id)).filter((s) => s && !state.deleted.has(s.id));
    if (!shapes.length) return;
    ctx.save();
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 1.5;
    shapes.forEach((s) => {
      const b = bounds(s);
      const [x, y] = toScreen(b.x, b.y);
      ctx.strokeRect(x - 4, y - 4, b.w * view.z + 8, b.h * view.z + 8);
    });
    const h = resizeHandle();
    if (h) {
      ctx.fillStyle = '#fff';
      ctx.lineWidth = 1.5;
      h.corners.forEach(([hx, hy]) => {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(hx - 5, hy - 5, 10, 10, 2.5);
        else ctx.rect(hx - 5, hy - 5, 10, 10);
        ctx.fill();
        ctx.stroke();
      });
    }
    ctx.restore();
  }

  function drawMarquee() {
    if (!drag || drag.mode !== 'marquee' || !drag.moved) return;
    const [x0, y0] = toScreen(drag.start[0], drag.start[1]);
    const [x1, y1] = toScreen(drag.cur[0], drag.cur[1]);
    ctx.save();
    ctx.fillStyle = 'rgba(68, 101, 233, 0.08)';
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 1;
    ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    ctx.restore();
  }

  // Laser trails (local + remote), fade over 900ms
  const lasers = new Map(); // key -> [{x, y, t}]
  let laserRaf = 0;
  function drawLasers(now) {
    let alive = false;
    lasers.forEach((pts, key) => {
      while (pts.length && now - pts[0].t > 900) pts.shift();
      if (!pts.length) { lasers.delete(key); return; }
      alive = true;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(239, 68, 68, 0.9)';
      ctx.shadowBlur = 12;
      for (let i = 1; i < pts.length; i++) {
        const a = toScreen(pts[i - 1].x, pts[i - 1].y);
        const b = toScreen(pts[i].x, pts[i].y);
        ctx.globalAlpha = Math.max(0, 1 - (now - pts[i].t) / 900);
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
      ctx.restore();
    });
    return alive;
  }
  function kickLaser() {
    if (laserRaf) return;
    const loop = (now) => {
      render(now);
      laserRaf = lasers.size ? requestAnimationFrame(loop) : 0;
    };
    laserRaf = requestAnimationFrame(loop);
  }

  function render(now = performance.now()) {
    if (!W || !H) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    drawPageSheet();

    ctx.save();
    clipToPage(); // only the current page is ever visible
    ctx.translate(view.x, view.y);
    ctx.scale(view.z, view.z);
    const erasing = drag && drag.mode === 'erase' ? drag.hits : null;
    for (const s of visibleShapes()) {
      if (erasing && erasing.has(s.id)) {
        ctx.save();
        ctx.globalAlpha = 0.25;
        drawShape(ctx, s);
        ctx.restore();
      } else {
        drawShape(ctx, s);
      }
    }
    if (drag && drag.preview) drawShape(ctx, drag.preview);
    if (editing && editing.draft) drawShape(ctx, editing.draft); // new note/text being typed
    if (state.currentStroke) drawShape(ctx, state.currentStroke);
    ctx.restore();

    drawSelection();
    drawMarquee();
    drawLasers(now);
    updatePageUI();
    state.dirty = false;
  }

  function resize() {
    const r = wrap.getBoundingClientRect();
    if (!r.width || !r.height) return;
    // Keep the same zoom relative to "whole page" and the same spot in view
    const had = W && H;
    const rel = had ? view.z / fitZoom() : 1;
    const centre = had ? toWorld(W / 2, H / 2) : [PAGE_W / 2, pageTop() + PAGE_H / 2];
    W = r.width; H = r.height;
    view.z = fitZoom() * rel;
    view.x = W / 2 - centre[0] * view.z;
    view.y = H / 2 - centre[1] * view.z;
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    clampView();
    updatePageUI();
    placeAllCursors();
    render();
  }

  // ── Selection & editing ───────────────────────────────────────────────────
  const selected = new Set();

  function setSelection(ids) {
    selected.clear();
    ids.forEach((id) => selected.add(id));
    syncStylePanel();
    updateActionState();
    render();
  }

  function resizeHandle() {
    if (selected.size !== 1) return null;
    const s = state.strokes.get([...selected][0]);
    if (!s || state.deleted.has(s.id)) return null;
    const k = kindOf(s);
    if (!(k === 'geo' || k === 'sticky' || k === 'image')) return null;
    const b = bounds(s);
    const [x, y] = toScreen(b.x, b.y);
    const w = b.w * view.z, h = b.h * view.z;
    return { shape: s, corners: [[x - 4, y - 4], [x + w + 4, y - 4], [x + w + 4, y + h + 4], [x - 4, y + h + 4]] };
  }

  function commitCreate(s) {
    state.strokes.set(s.id, s);
    state.deleted.delete(s.id);
    // Top-level fields keep freehand strokes working on older servers;
    // `stroke` carries the full shape without its type clobbering the message type.
    send(kindOf(s) === 'draw' ? { ...s, type: 'stroke', stroke: s } : { type: 'stroke', stroke: s });
  }
  function commitUpdate(s) {
    state.strokes.set(s.id, s);
    send({ type: 'update_stroke', stroke: s });
  }
  function commitDelete(ids) {
    if (!ids.length) return;
    ids.forEach((id) => { state.deleted.add(id); selected.delete(id); });
    send({ type: 'delete_strokes', ids });
    updateActionState();
    render();
  }

  function translateShape(s, dx, dy) {
    const k = kindOf(s);
    if (k === 'draw' || k === 'highlight' || k === 'arrow' || k === 'line') {
      s.points = s.points.map(([x, y]) => [x + dx, y + dy]);
    } else {
      s.x = (s.x ?? 100) + dx;
      s.y = (s.y ?? 100) + dy;
    }
  }

  // Text editing overlay
  let editing = null; // { id, isNew }
  function positionEditor() {
    const s = editing && (state.strokes.get(editing.id) || editing.draft);
    if (!s) return;
    const k = kindOf(s);
    const [sx, sy] = toScreen(s.x, s.y);
    if (k === 'sticky') {
      const fs = noteFontPx(s);
      editor.style.left = `${sx + 16 * view.z}px`;
      editor.style.top = `${sy + 16 * view.z}px`;
      editor.style.width = `${(s.w - 32) * view.z}px`;
      editor.style.height = `${(s.h - 32) * view.z}px`;
      editor.style.fontSize = `${fs * view.z}px`;
      editor.style.color = '#1d1d1d';
      editor.dataset.kind = 'sticky';
    } else {
      const fs = fontPx(s.size || 'm');
      editor.style.left = `${sx}px`;
      editor.style.top = `${sy}px`;
      editor.style.fontSize = `${fs * view.z}px`;
      editor.style.color = colorHex(s.color);
      editor.dataset.kind = 'text';
      autoSizeEditor();
    }
  }
  function autoSizeEditor() {
    if (editor.dataset.kind !== 'text') return;
    editor.style.width = '4px';
    editor.style.height = 'auto';
    editor.style.width = `${Math.max(40, editor.scrollWidth + 8)}px`;
    editor.style.height = `${editor.scrollHeight}px`;
  }

  function startEditing(s, isNew) {
    if (editing) finishEditing();
    editing = { id: s.id, isNew, draft: isNew ? s : null };
    if (!isNew) {
      editing.before = clone(s);
    }
    editor.value = s.text || '';
    editor.classList.remove('hidden');
    positionEditor();
    render();
    requestAnimationFrame(() => {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
  }

  function finishEditing() {
    if (!editing) return;
    const ed = editing;
    editing = null;
    editor.classList.add('hidden');
    editor.blur();
    const text = editor.value.replace(/\s+$/, '');
    const s = ed.isNew ? ed.draft : state.strokes.get(ed.id);
    if (!s) { render(); return; }
    if (!text.trim() && kindOf(s) === 'text') {
      if (!ed.isNew) commitDelete([s.id]);
      render();
      return;
    }
    s.text = text;
    if (ed.isNew) commitCreate(s);
    else if (ed.before.text !== text) commitUpdate(s);
    setSelection([s.id]);
  }

  if (editor) {
    editor.addEventListener('input', () => {
      autoSizeEditor();
      if (editing && editing.draft) editing.draft.text = editor.value;
    });
    editor.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        finishEditing();
        setTool('select');
      }
    });
    editor.addEventListener('blur', () => { if (editing) finishEditing(); });
  }

  // ── Tools ─────────────────────────────────────────────────────────────────
  let tool = 'draw';
  const toolButtons = () => document.querySelectorAll('[data-wb-tool]');
  const LEGACY_TOOL = { draw: 'pen' };

  function setTool(name) {
    if (name === 'pen') name = 'draw';
    if (editing) finishEditing();
    if (name === 'image') {
      $('wb-image-input')?.click();
      return;
    }
    tool = name;
    state.tool = LEGACY_TOOL[name] || name;
    toolButtons().forEach((b) => {
      const on = b.dataset.wbTool === name;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const moreBtn = $('wb-more-btn');
    const moreMenu = $('toolbar-more-menu');
    if (moreBtn && moreMenu) {
      const inMore = !!moreMenu.querySelector(`[data-wb-tool="${name}"]`);
      moreBtn.classList.toggle('has-active', inMore);
    }
    if (name !== 'select') setSelection([]);
    wrap.dataset.tool = name;
    syncStylePanel();
    if (window._aiOnToolChange) window._aiOnToolChange(state.tool);
  }

  // ── Pointer input ─────────────────────────────────────────────────────────
  let drag = null;
  const pointers = new Map();
  let pinch = null;
  let spaceDown = false;
  let lastCursorSend = 0;

  const localXY = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  function sendCursor(wx, wy) {
    const now = Date.now();
    if (now - lastCursorSend > 33) {
      send({ type: 'cursor', x: Math.round(wx * 10) / 10, y: Math.round(wy * 10) / 10 });
      lastCursorSend = now;
    }
  }

  function baseShape(extra) {
    return Object.assign({
      id: newId(),
      userId: state.userId,
      ts: Date.now(),
      color: style.color,
      opacity: style.opacity,
      size: style.size,
      dash: style.dash,
    }, extra);
  }

  function onPointerDown(e) {
    if (state.currentMode && state.currentMode !== 'whiteboard') return;
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* pointer already gone */ }
    pointers.set(e.pointerId, localXY(e));

    if (pointers.size === 2) {
      // second finger: abandon whatever the first started and pinch instead
      if (drag && drag.mode === 'freehand') state.currentStroke = null;
      drag = null;
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a[0] - b[0], a[1] - b[1]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], last: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], z: view.z, vx: view.x, vy: view.y };
      render();
      return;
    }
    if (pointers.size > 2) return;

    if (editing) finishEditing();
    const [sx, sy] = localXY(e);
    const [wx, wy] = toWorld(sx, sy);

    if (e.button === 1 || spaceDown || tool === 'hand') {
      drag = { mode: 'pan', sx, sy, vx: view.x, vy: view.y, zoomed: isZoomedIn() };
      wrap.classList.add('is-panning');
      return;
    }
    if (e.button !== 0) return;

    if (tool === 'select') {
      const h = resizeHandle();
      if (h) {
        const idx = h.corners.findIndex(([hx, hy]) => Math.abs(hx - sx) < 10 && Math.abs(hy - sy) < 10);
        if (idx >= 0) {
          const b = bounds(h.shape);
          // anchor = opposite corner
          const anchors = [[b.x + b.w, b.y + b.h], [b.x, b.y + b.h], [b.x, b.y], [b.x + b.w, b.y]];
          drag = { mode: 'resize', id: h.shape.id, anchor: anchors[idx], before: clone(h.shape) };
          return;
        }
      }
      const hit = topHit(wx, wy);
      if (hit) {
        if (e.detail >= 2 && (kindOf(hit) === 'text' || kindOf(hit) === 'sticky')) {
          startEditing(hit, false);
          return;
        }
        if (e.shiftKey) {
          const ids = new Set(selected);
          if (ids.has(hit.id)) ids.delete(hit.id); else ids.add(hit.id);
          setSelection([...ids]);
        } else if (!selected.has(hit.id)) {
          setSelection([hit.id]);
        }
        drag = { mode: 'move', start: [wx, wy], last: [wx, wy], moved: false };
      } else {
        if (e.detail >= 2) {
          const s = baseShape({ type: 'text', x: wx, y: wy - fontPx(style.size) * 0.6, text: '' });
          startEditing(s, true);
          return;
        }
        if (!e.shiftKey) setSelection([]);
        drag = { mode: 'marquee', start: [wx, wy], cur: [wx, wy], base: e.shiftKey ? [...selected] : [] };
      }
      return;
    }

    // Tapping the margin around the page doesn't start a drawing
    const CREATES = FREEHAND.has(tool) || GEO.has(tool) || ['arrow', 'line', 'text', 'note'].includes(tool);
    if (CREATES && !insidePage(wx, wy)) return;

    if (FREEHAND.has(tool)) {
      if (window._aiOnStrokeStart) window._aiOnStrokeStart(state.tool);
      state.currentStroke = baseShape({
        type: tool === 'highlight' ? 'highlight' : 'draw',
        width: sizeW(style.size),
        points: [[wx, wy]],
      });
      drag = { mode: 'freehand' };
      render();
      return;
    }

    if (tool === 'eraser') {
      drag = { mode: 'erase', hits: new Set() };
      const hit = topHit(wx, wy);
      if (hit) drag.hits.add(hit.id);
      render();
      return;
    }

    if (tool === 'laser') {
      drag = { mode: 'laser' };
      addLaserPoint('me', wx, wy);
      send({ type: 'laser', x: wx, y: wy });
      return;
    }

    if (tool === 'arrow' || tool === 'line') {
      drag = { mode: 'create', preview: baseShape({ type: tool, points: [[wx, wy], [wx, wy]] }) };
      return;
    }

    if (GEO.has(tool)) {
      drag = { mode: 'create', start: [wx, wy], preview: baseShape({ type: 'geo', geo: tool, fill: style.fill, x: wx, y: wy, w: 0, h: 0 }) };
      return;
    }

    if (tool === 'text') {
      const fs = fontPx(style.size);
      const [tx, ty] = clampToPage(Math.min(wx, PAGE_W - fs), Math.min(wy - fs * 0.6, pageTop() + PAGE_H - fs * 1.3));
      const s = baseShape({ type: 'text', x: tx, y: ty, text: '' });
      startEditing(s, true);
      return;
    }

    if (tool === 'note') {
      // Note box grows with the chosen size so big text gets a big note, but always fits the page
      const side = Math.min(PAGE_H - 40, Math.max(120, Math.round(200 * noteFontPx({ size: style.size }) / 20)));
      const nx = Math.min(PAGE_W - side, Math.max(0, wx - side / 2));
      const ny = Math.min(pageTop() + PAGE_H - side, Math.max(pageTop(), wy - side / 2));
      const s = baseShape({ type: 'sticky', x: nx, y: ny, w: side, h: side, text: '' });
      delete s.dash;
      startEditing(s, true);
    }
  }

  function onPointerMove(e) {
    if (!pointers.has(e.pointerId)) {
      // hover: just broadcast cursor
      if (state.currentMode === 'whiteboard') {
        const [sx, sy] = localXY(e);
        const [wx, wy] = toWorld(sx, sy);
        sendCursor(wx, wy);
        if (tool === 'select' && !drag) {
          const h = resizeHandle();
          const onHandle = h && h.corners.some(([hx, hy]) => Math.abs(hx - sx) < 10 && Math.abs(hy - sy) < 10);
          wrap.classList.toggle('is-resize-hover', !!onHandle);
        }
      }
      return;
    }
    pointers.set(e.pointerId, localXY(e));

    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      pinch.last = mid;
      const nz = Math.min(maxZoom(), Math.max(minZoom(), pinch.z * (dist / pinch.dist)));
      // keep the world point under the original midpoint under the current midpoint
      const wx = (pinch.mid[0] - pinch.vx) / pinch.z;
      const wy = (pinch.mid[1] - pinch.vy) / pinch.z;
      view.z = nz;
      view.x = mid[0] - wx * nz;
      view.y = mid[1] - wy * nz;
      onCamera();
      return;
    }

    const [sx, sy] = localXY(e);
    const [wx, wy] = toWorld(sx, sy);
    sendCursor(wx, wy);
    if (!drag) return;

    switch (drag.mode) {
      case 'pan':
        view.x = drag.vx + (sx - drag.sx);
        view.y = drag.vy + (sy - drag.sy);
        onCamera();
        break;
      case 'freehand': {
        const pts = state.currentStroke.points;
        const last = pts[pts.length - 1];
        const [px, py] = clampToPage(wx, wy); // ink stops at the page edge
        if (Math.hypot(px - last[0], py - last[1]) * view.z > 1.2) pts.push([Math.round(px * 10) / 10, Math.round(py * 10) / 10]);
        render();
        break;
      }
      case 'erase': {
        const tol = 8 / view.z;
        visibleShapes().forEach((s) => { if (hitShape(s, wx, wy, tol)) drag.hits.add(s.id); });
        render();
        break;
      }
      case 'laser':
        addLaserPoint('me', wx, wy);
        send({ type: 'laser', x: wx, y: wy });
        break;
      case 'move': {
        let dx = wx - drag.last[0], dy = wy - drag.last[1];
        if (!drag.moved && Math.hypot(wx - drag.start[0], wy - drag.start[1]) * view.z < 3) break;
        if (!drag.moved) drag.before = [...selected].map((id) => clone(state.strokes.get(id)));
        // Don't let the selection be dragged off this page onto another one
        const sb = contentBounds([...selected].map((id) => state.strokes.get(id)).filter(Boolean));
        if (sb && sb.w <= PAGE_W && sb.h <= PAGE_H) {
          dx = Math.min(PAGE_W - (sb.x + sb.w), Math.max(-sb.x, dx));
          dy = Math.min(pageTop() + PAGE_H - (sb.y + sb.h), Math.max(pageTop() - sb.y, dy));
        }
        drag.moved = true;
        drag.last = [drag.last[0] + dx, drag.last[1] + dy];
        selected.forEach((id) => { const s = state.strokes.get(id); if (s) translateShape(s, dx, dy); });
        render();
        break;
      }
      case 'marquee': {
        drag.cur = [wx, wy];
        drag.moved = true;
        const x0 = Math.min(drag.start[0], wx), x1 = Math.max(drag.start[0], wx);
        const y0 = Math.min(drag.start[1], wy), y1 = Math.max(drag.start[1], wy);
        const inside = visibleShapes().filter((s) => {
          const b = bounds(s);
          return b.x < x1 && b.x + b.w > x0 && b.y < y1 && b.y + b.h > y0;
        }).map((s) => s.id);
        selected.clear();
        new Set([...drag.base, ...inside]).forEach((id) => selected.add(id));
        updateActionState();
        render();
        break;
      }
      case 'resize': {
        const s = state.strokes.get(drag.id);
        if (!s) break;
        const [ax, ay] = drag.anchor;
        let [nx, ny] = clampToPage(wx, wy);
        if (e.shiftKey || kindOf(s) === 'image') {
          const b0 = bounds(drag.before);
          const ratio = b0.w / Math.max(1, b0.h);
          const w = Math.abs(nx - ax), h = Math.abs(ny - ay);
          if (w / Math.max(1, h) > ratio) nx = ax + Math.sign(nx - ax || 1) * h * ratio;
          else ny = ay + Math.sign(ny - ay || 1) * (w / ratio);
        }
        s.x = Math.min(ax, nx);
        s.y = Math.min(ay, ny);
        s.w = Math.max(16, Math.abs(nx - ax));
        s.h = Math.max(16, Math.abs(ny - ay));
        render();
        break;
      }
      case 'create': {
        const p = drag.preview;
        const [cwx, cwy] = clampToPage(wx, wy);
        if (p.type === 'geo') {
          let w = cwx - drag.start[0], h = cwy - drag.start[1];
          if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
          p.x = Math.min(drag.start[0], drag.start[0] + w);
          p.y = Math.min(drag.start[1], drag.start[1] + h);
          p.w = Math.abs(w);
          p.h = Math.abs(h);
        } else {
          p.points[1] = [cwx, cwy];
        }
        render();
        break;
      }
      default: break;
    }
  }

  function onPointerUp(e) {
    pointers.delete(e.pointerId);
    if (pinch) {
      if (pointers.size < 2) {
        // Two-finger swipe up/down at full-page zoom turns the page
        const dy = pinch.last[1] - pinch.mid[1];
        const wasFit = pinch.z <= fitZoom() * 1.02 && !isZoomedIn();
        pinch = null;
        if (wasFit && Math.abs(dy) > 60) goToPage(page + (dy < 0 ? 1 : -1));
      }
      return;
    }
    if (!drag) return;
    const d = drag;
    drag = null;
    wrap.classList.remove('is-panning');
    if (d.mode === 'pan' && !d.zoomed) {
      // Dragging with the hand tool at full-page zoom works like a swipe
      const [, sy] = localXY(e);
      const dy = sy - d.sy;
      if (Math.abs(dy) > 60) goToPage(page + (dy < 0 ? 1 : -1));
      return;
    }

    switch (d.mode) {
      case 'freehand': {
        const s = state.currentStroke;
        state.currentStroke = null;
        if (s && s.points.length) {
          commitCreate(s);
          if (window._aiOnStrokeFinish) window._aiOnStrokeFinish(s, state.tool);
        }
        render();
        break;
      }
      case 'erase':
        commitDelete([...d.hits]);
        break;
      case 'move':
        if (d.moved) selected.forEach((id) => { const s = state.strokes.get(id); if (s) commitUpdate(s); });
        render();
        break;
      case 'marquee':
        syncStylePanel();
        render();
        break;
      case 'resize': {
        const s = state.strokes.get(d.id);
        if (s) commitUpdate(s);
        render();
        break;
      }
      case 'create': {
        const p = d.preview;
        if (p.type === 'geo') {
          if (p.w * view.z < 6 && p.h * view.z < 6) {
            p.w = 160; p.h = 110;
            p.x = Math.min(PAGE_W - 160, Math.max(0, d.start[0] - 80));
            p.y = Math.min(pageTop() + PAGE_H - 110, Math.max(pageTop(), d.start[1] - 55));
          }
        } else if (Math.hypot(p.points[1][0] - p.points[0][0], p.points[1][1] - p.points[0][1]) * view.z < 6) {
          render();
          break;
        }
        commitCreate(p);
        setTool('select');
        setSelection([p.id]);
        break;
      }
      default: render();
    }
  }

  function addLaserPoint(key, x, y) {
    if (!lasers.has(key)) lasers.set(key, []);
    lasers.get(key).push({ x, y, t: performance.now() });
    kickLaser();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  let wheelAcc = 0, wheelLastAt = 0, wheelTurnAt = 0;
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [sx, sy] = localXY(e);
    if (e.ctrlKey || e.metaKey) {
      zoomAt(sx, sy, view.z * Math.exp(-e.deltaY * 0.01));
    } else if (isZoomedIn()) {
      // Zoomed in: scroll around inside this page only
      view.x -= e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      view.y -= e.shiftKey && !e.deltaX ? 0 : e.deltaY;
      onCamera();
    } else {
      // Whole page in view: scrolling turns the page, one page per gesture
      const now = performance.now();
      if (now - wheelTurnAt < 450) return;
      wheelAcc = now - wheelLastAt > 200 ? e.deltaY : wheelAcc + e.deltaY;
      wheelLastAt = now;
      if (Math.abs(wheelAcc) > 60) {
        const next = page + (wheelAcc > 0 ? 1 : -1);
        wheelAcc = 0;
        wheelTurnAt = now;
        if (next >= 1 && next <= pageCount()) goToPage(next);
      }
    }
  }, { passive: false });

  // ── Images ────────────────────────────────────────────────────────────────
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const max = 1600;
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          const isPng = file.type === 'image/png' || file.type === 'image/gif';
          let url = c.toDataURL(isPng ? 'image/png' : 'image/jpeg', 0.86);
          if (url.length > 1_800_000) url = c.toDataURL('image/jpeg', 0.75);
          resolve({ url, w, h });
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function addImageFile(file, at) {
    if (!file || !file.type.startsWith('image/')) return;
    try {
      const { url, w, h } = await fileToDataUrl(file);
      // Fit the picture on the current page
      const scale = Math.min(1, (PAGE_W * 0.5) / w, (PAGE_H * 0.7) / h);
      const iw = w * scale, ih = h * scale;
      const [cx, cy] = clampToPage(...(at || viewCenter()));
      const ix = Math.min(PAGE_W - iw, Math.max(0, cx - iw / 2));
      const iy = Math.min(pageTop() + PAGE_H - ih, Math.max(pageTop(), cy - ih / 2));
      const s = baseShape({ type: 'image', src: url, x: ix, y: iy, w: iw, h: ih });
      delete s.dash; delete s.size;
      commitCreate(s);
      setTool('select');
      setSelection([s.id]);
    } catch (err) {
      console.warn('[board] image failed', err);
    }
  }

  $('wb-image-input')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    addImageFile(file);
    e.target.value = '';
  });

  wrap.addEventListener('dragover', (e) => { e.preventDefault(); });
  wrap.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/'));
    if (file) {
      const [sx, sy] = localXY(e);
      addImageFile(file, toWorld(sx, sy));
    }
  });
  document.addEventListener('paste', (e) => {
    if (state.currentMode !== 'whiteboard' || isTyping(e.target)) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (item) {
      e.preventDefault();
      addImageFile(item.getAsFile());
    }
  });

  // ── Actions ───────────────────────────────────────────────────────────────
  function viewCenter() { return toWorld(W / 2, H / 2); }

  function duplicateSelection() {
    const copies = [...selected].map((id) => state.strokes.get(id)).filter(Boolean).map((s) => {
      const c = clone(s);
      c.id = newId();
      c.userId = state.userId;
      c.ts = Date.now() + Math.random();
      translateShape(c, 24, 24);
      return c;
    });
    copies.forEach(commitCreate);
    setSelection(copies.map((c) => c.id));
  }

  function deleteSelection() { commitDelete([...selected]); }

  function selectAll() {
    setTool('select');
    setSelection(visibleShapes().map((s) => s.id));
  }

  function contentBounds(shapes) {
    if (!shapes.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    shapes.forEach((s) => {
      const b = bounds(s);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Fit the page width and jump to the page you're on
  function zoomToFit() {
    const page = currentPage();
    view.z = minZoom();
    view.y = -(page - 1) * PAGE_H * view.z;
    onCamera();
  }

  function exportPng() {
    const shapes = visibleShapes();
    const b = contentBounds(shapes);
    if (!b) return;
    const pad = 32, scale = 2;
    const c = document.createElement('canvas');
    c.width = Math.ceil((b.w + pad * 2) * scale);
    c.height = Math.ceil((b.h + pad * 2) * scale);
    const x = c.getContext('2d');
    x.scale(scale, scale);
    x.fillStyle = isDark() ? '#111113' : '#ffffff';
    x.fillRect(0, 0, b.w + pad * 2, b.h + pad * 2);
    x.translate(pad - b.x, pad - b.y);
    shapes.forEach((s) => drawShape(x, s));
    const a = document.createElement('a');
    a.download = `${state.roomId || 'board'}.png`;
    a.href = c.toDataURL('image/png');
    a.click();
  }

  function updateActionState() {
    const has = selected.size > 0;
    ['wb-delete', 'wb-duplicate'].forEach((id) => {
      const b = $(id);
      if (b) b.disabled = !has;
    });
  }

  // ── Style panel ───────────────────────────────────────────────────────────
  function stylesTarget() {
    return [...selected].map((id) => state.strokes.get(id)).filter((s) => s && !state.deleted.has(s.id));
  }

  function syncStylePanel() {
    const panel = $('wb-style-panel');
    if (!panel) return;
    const targets = stylesTarget();
    const src = targets.length === 1 ? targets[0] : null;
    const cur = {
      color: (src && COLORS[src.color]) || (src && src.color === 'black') ? src.color : style.color,
      opacity: src ? (src.opacity ?? 1) : style.opacity,
      fill: src && src.fill ? src.fill : style.fill,
      dash: src && src.dash ? src.dash : style.dash,
      size: src && src.size ? src.size : style.size,
    };
    panel.querySelectorAll('[data-color]').forEach((b) => {
      const on = b.dataset.color === cur.color;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', String(on));
    });
    panel.querySelectorAll('[data-style-key]').forEach((b) => {
      const on = cur[b.dataset.styleKey] === b.dataset.value;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', String(on));
    });
    const op = $('wb-opacity');
    if (op) op.value = String(cur.opacity);
    setSizeSlider(sizeW(cur.size));

    const showFill = GEO.has(tool) || targets.some((s) => kindOf(s) === 'geo');
    panel.classList.toggle('has-fill', showFill);
    const hideAll = ['hand', 'eraser', 'laser'].includes(tool) || (tool === 'select' && !targets.length);
    panel.classList.toggle('is-idle', hideAll);
  }

  function applyStyle(key, value) {
    style[key] = value;
    saveStyle();
    const targets = stylesTarget();
    targets.forEach((s) => {
      const k = kindOf(s);
      if (key === 'fill' && k !== 'geo') return;
      if (key === 'dash' && (k === 'text' || k === 'sticky' || k === 'image')) return;
      s[key] = value;
      if (key === 'size' && (k === 'draw' || k === 'highlight')) s.width = sizeW(value);
      if (key === 'color' && k === 'sticky') delete s.bgColor;
      commitUpdate(s);
    });
    if (editing) positionEditor();
    syncStylePanel();
    render();
  }

  function setSizeSlider(w) {
    const input = $('wb-size');
    const label = $('wb-size-label');
    if (input && document.activeElement !== input) input.value = String(sizeToSlider(w));
    if (label) label.textContent = w >= 10 ? String(Math.round(w)) : String(Math.round(w * 10) / 10);
    const dot = $('wb-size-dot');
    if (dot) dot.style.setProperty('--d', `${Math.min(18, Math.max(2, w))}px`);
  }

  function wireSizeSlider() {
    const input = $('wb-size');
    if (!input) return;
    input.addEventListener('input', () => {
      const w = sliderToSize(Number(input.value));
      style.size = w;
      stylesTarget().forEach((s) => {
        const k = kindOf(s);
        if (k === 'image') return;
        if (k === 'sticky') {
          // Scale the note around its centre in step with its text
          const ratio = noteFontPx({ size: w }) / noteFontPx(s);
          const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
          s.w = Math.max(80, s.w * ratio);
          s.h = Math.max(80, s.h * ratio);
          s.x = cx - s.w / 2;
          s.y = cy - s.h / 2;
        }
        s.size = w;
        if (k === 'draw' || k === 'highlight') s.width = w;
      });
      setSizeSlider(w);
      if (editing) positionEditor();
      render();
    });
    input.addEventListener('change', () => {
      saveStyle();
      stylesTarget().forEach((s) => { if (kindOf(s) !== 'image') commitUpdate(s); });
    });
  }

  function buildStylePanel() {
    wireSizeSlider();
    const colors = $('wb-colors');
    if (colors && !colors.children.length) {
      COLOR_ORDER.forEach((name) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'wb-swatch';
        b.dataset.color = name;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-label', name.replace('-', ' '));
        b.title = name.replace('-', ' ');
        b.style.setProperty('--c', name === 'black' ? 'var(--wb-ink)' : COLORS[name]);
        colors.appendChild(b);
      });
    }
    $('wb-style-panel')?.addEventListener('click', (e) => {
      const sw = e.target.closest('[data-color]');
      if (sw) { applyStyle('color', sw.dataset.color); return; }
      const opt = e.target.closest('[data-style-key]');
      if (opt) applyStyle(opt.dataset.styleKey, opt.dataset.value);
    });
    const op = $('wb-opacity');
    op?.addEventListener('input', () => {
      style.opacity = Number(op.value);
      stylesTarget().forEach((s) => { s.opacity = style.opacity; });
      render();
    });
    op?.addEventListener('change', () => {
      saveStyle();
      stylesTarget().forEach(commitUpdate);
    });
  }

  // ── Remote cursors ────────────────────────────────────────────────────────
  function placeCursor(c) {
    if (!c || !c.el || c.wx == null) return;
    const [x, y] = toScreen(c.wx, c.wy);
    c.el.style.transform = `translate(${x}px, ${y}px)`;
    // Only show people who are on the same page as you
    c.el.style.visibility = insidePage(c.wx, c.wy) ? 'visible' : 'hidden';
  }
  function placeAllCursors() {
    if (state.cursors) state.cursors.forEach(placeCursor);
  }

  // ── Keyboard ──────────────────────────────────────────────────────────────
  const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  const KEYS = { v: 'select', h: 'hand', d: 'draw', p: 'draw', b: 'draw', e: 'eraser', a: 'arrow', l: 'line', t: 'text', n: 'note', r: 'rect', o: 'ellipse', k: 'laser' };

  document.addEventListener('keydown', (e) => {
    if (state.currentMode !== 'whiteboard') return;
    const board = document.getElementById('board-screen');
    if (!board || board.classList.contains('hidden')) return;
    if (isTyping(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;

    if (e.key === ' ' && !spaceDown) { spaceDown = true; wrap.classList.add('is-space'); e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelection(); return; }
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); return; }
    if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomAt(W / 2, H / 2, view.z * 1.25); return; }
    if (mod && e.key === '-') { e.preventDefault(); zoomAt(W / 2, H / 2, view.z / 1.25); return; }
    if (e.shiftKey && e.key === ')') { zoomAt(W / 2, H / 2, minZoom()); return; }
    if (e.shiftKey && e.key === '!') { zoomToFit(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { if (selected.size) { e.preventDefault(); deleteSelection(); } return; }
    if (e.key === 'Escape') { setSelection([]); setTool('select'); return; }
    if (e.key === 'PageDown' || (e.key === 'ArrowDown' && !selected.size)) { e.preventDefault(); goToPage(page + 1); return; }
    if (e.key === 'PageUp' || (e.key === 'ArrowUp' && !selected.size)) { e.preventDefault(); goToPage(page - 1); return; }
    if (e.key === 'Enter' && selected.size === 1) {
      const s = state.strokes.get([...selected][0]);
      if (s && (kindOf(s) === 'text' || kindOf(s) === 'sticky')) { e.preventDefault(); startEditing(s, false); }
      return;
    }
    if (!mod && !e.altKey && KEYS[e.key.toLowerCase()]) setTool(KEYS[e.key.toLowerCase()]);
  });
  document.addEventListener('keyup', (e) => {
    if (e.key === ' ') { spaceDown = false; wrap.classList.remove('is-space'); }
  });

  function undo() { setSelection([]); send({ type: 'undo' }); }
  function redo() { setSelection([]); send({ type: 'redo' }); }

  // ── UI wiring ─────────────────────────────────────────────────────────────
  function closeMenus(except) {
    ['toolbar-more-menu', 'wb-actions-menu', 'wb-style-panel'].forEach((id) => {
      if (id === except) return;
      const el = $(id);
      if (!el) return;
      if (id === 'wb-style-panel') el.classList.remove('is-open');
      else el.classList.add('hidden');
    });
    $('wb-more-btn')?.setAttribute('aria-expanded', String(except === 'toolbar-more-menu'));
    $('wb-actions-more')?.setAttribute('aria-expanded', String(except === 'wb-actions-menu'));
  }

  function toggleMenu(id) {
    const el = $(id);
    if (!el) return;
    const open = el.classList.contains('hidden');
    closeMenus(open ? id : null);
    el.classList.toggle('hidden', !open);
  }

  function wireUI() {
    buildStylePanel();

    toolButtons().forEach((b) => b.addEventListener('click', () => {
      const t = b.dataset.wbTool;
      if ((t === 'sketch3d' || t === 'mathgraph') && tool === t) { setTool('draw'); closeMenus(); return; }
      setTool(t);
      if (b.closest('#toolbar-more-menu')) closeMenus();
      if (t === 'mathgraph') document.getElementById('ai-math-panel')?.classList.remove('hidden');
    }));

    $('wb-more-btn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('toolbar-more-menu'); });
    $('wb-actions-more')?.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('wb-actions-menu'); });
    $('wb-style-toggle')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const panel = $('wb-style-panel');
      const open = !panel.classList.contains('is-open');
      closeMenus(open ? 'wb-style-panel' : null);
      panel.classList.toggle('is-open', open);
    });
    document.addEventListener('pointerdown', (e) => {
      if (e.target.closest('#toolbar-more-menu, #wb-more-btn, #wb-actions-menu, #wb-actions-more, #wb-style-panel, #wb-style-toggle')) return;
      closeMenus();
    });

    $('undo-btn')?.addEventListener('click', undo);
    $('redo-btn')?.addEventListener('click', redo);
    $('wb-delete')?.addEventListener('click', deleteSelection);
    $('wb-duplicate')?.addEventListener('click', duplicateSelection);
    $('wb-zoom-in')?.addEventListener('click', () => zoomAt(W / 2, H / 2, view.z * 1.25));
    $('wb-page-up')?.addEventListener('click', () => goToPage(page - 1));
    $('wb-page-down')?.addEventListener('click', () => goToPage(page + 1));
    $('wb-zoom-out')?.addEventListener('click', () => zoomAt(W / 2, H / 2, view.z / 1.25));
    $('wb-zoom-label')?.addEventListener('click', () => zoomAt(W / 2, H / 2, minZoom()));

    const menuAction = (id, fn) => $(id)?.addEventListener('click', () => { closeMenus(); fn(); });
    menuAction('wb-menu-select-all', selectAll);
    menuAction('wb-menu-fit', zoomToFit);
    menuAction('wb-menu-export', exportPng);
    menuAction('clear-btn', () => {
      if (confirm('Clear the whole board for everyone in the room?')) {
        setSelection([]);
        send({ type: 'clear_all' });
      }
    });

    updateActionState();
  }

  // ── Public API (used by app.js and the AI modules) ────────────────────────
  window.Board = {
    render,
    resize,
    setTool,
    getTool: () => tool,
    viewCenter,
    placeCursor,
    remoteLaser(msg) {
      if (!msg || msg.userId === state.userId) return;
      addLaserPoint(msg.userId, msg.x, msg.y);
    },
    onRemoteDelete(id) { if (selected.delete(id)) updateActionState(); },
  };

  wireUI();
  setTool('draw');
  resize();
  new ResizeObserver(() => resize()).observe(wrap);
})();
