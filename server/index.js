/**
 * Collaborative Whiteboard & Watch Party Server
 * Supports:
 *  - Real-time drawing, cursors, undo/redo, board persistence
 *  - Synchronized Watch Party mode (video player sync: play, pause, seek, load)
 *  - Real-time room text chat
 */

const http      = require('http');
const https     = require('https');
const fs        = require('fs');
const path      = require('path');
const WebSocket = require('ws');

// ─── Config ───────────────────────────────────────────────────────────────────
const os        = require('os');
let selfsigned  = null;
try { selfsigned = require('selfsigned'); } catch (e) {}

const PORT        = parseInt(process.env.PORT || '3000', 10);
const HTTPS_PORT  = parseInt(process.env.HTTPS_PORT || '3443', 10);

// Resolve paths relative to THIS file
const ROOT_DIR    = path.join(__dirname, '..');

// ─── Load Environment Variables from .env ──────────────────────────────────
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
  try {
    const rawEnv = fs.readFileSync(envPath, 'utf8');
    rawEnv.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    });
  } catch (err) {
    console.warn('⚠️ Could not read .env file:', err.message);
  }
}
const PUBLIC_DIR  = path.join(ROOT_DIR, 'public');
const PERSIST_DIR = path.join(ROOT_DIR, 'data');

if (!fs.existsSync(PERSIST_DIR)) fs.mkdirSync(PERSIST_DIR, { recursive: true });

// Clean up any stale room history files from previous sessions on server startup
try {
  if (fs.existsSync(PERSIST_DIR)) {
    const files = fs.readdirSync(PERSIST_DIR);
    for (const f of files) {
      if (f.endsWith('.json')) {
        try { fs.unlinkSync(path.join(PERSIST_DIR, f)); } catch (e) {}
      }
    }
    console.log('🧹 Cleaned up stale room history files on startup.');
  }
} catch (e) {}

// ─── Default Sample Video ─────────────────────────────────────────────────────
const DEFAULT_VIDEO = {
  url         : 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
  title       : 'Big Buck Bunny (MP4)',
  isPlaying   : false,
  currentTime : 0,
  lastUpdate  : Date.now(),
  updatedBy   : 'System',
};

// ─── In-memory state ──────────────────────────────────────────────────────────
const rooms = new Map();

function calculateCurrentTime(video) {
  if (!video) return 0;
  if (!video.isPlaying) return video.currentTime || 0;
  const elapsed = (Date.now() - (video.lastUpdate || Date.now())) / 1000;
  return Math.max(0, (video.currentTime || 0) + elapsed);
}

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    const persisted = loadRoom(roomId);
    rooms.set(roomId, {
      strokes     : new Map(persisted.strokes.map(s => [s.id, s])),
      deleted     : new Set(persisted.deleted),
      users       : new Map(),
      video       : persisted.video || null,
      chat        : Array.isArray(persisted.chat) ? persisted.chat : [],
      aiWorkspace : persisted.aiWorkspace || {
        messages     : [],
        mode         : 'chat',
        model        : 'flash-lite',
        isGenerating : false,
        history      : [],
      },
    });
  }
  return rooms.get(roomId);
}

// ─── Persistence & Room Cleanup ───────────────────────────────────────────────
function roomFile(roomId) {
  return path.join(PERSIST_DIR, roomId.replace(/[^a-z0-9_-]/gi, '_') + '.json');
}

function loadRoom(roomId) {
  try {
    const raw = fs.readFileSync(roomFile(roomId), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      strokes     : parsed.strokes || [],
      deleted     : parsed.deleted || [],
      video       : parsed.video || null,
      chat        : parsed.chat || [],
      aiWorkspace : parsed.aiWorkspace && Array.isArray(parsed.aiWorkspace.messages)
        ? {
            messages     : parsed.aiWorkspace.messages,
            mode         : parsed.aiWorkspace.mode || 'chat',
            model        : parsed.aiWorkspace.model || 'flash-lite',
            isGenerating : false,
            history      : Array.isArray(parsed.aiWorkspace.history) ? parsed.aiWorkspace.history : [],
          }
        : { messages: [], mode: 'chat', model: 'flash-lite', isGenerating: false, history: [] },
    };
  } catch {
    return {
      strokes     : [],
      deleted     : [],
      video       : null,
      chat        : [],
      aiWorkspace : { messages: [], mode: 'chat', model: 'flash-lite', isGenerating: false, history: [] },
    };
  }
}

function saveRoom(roomId) {
  const room = rooms.get(roomId);
  // If the room does not exist or has 0 users, do not persist to disk
  if (!room || room.users.size === 0) return;
  const data = {
    strokes     : [...room.strokes.values()],
    deleted     : [...room.deleted],
    video       : room.video,
    chat        : room.chat.slice(-100),
    aiWorkspace : {
      messages: (room.aiWorkspace?.messages || []).slice(-100),
      mode: room.aiWorkspace?.mode || 'chat',
      model: room.aiWorkspace?.model || 'flash-lite',
      history: room.aiWorkspace?.history || [],
    },
  };
  try {
    fs.writeFileSync(roomFile(roomId), JSON.stringify(data), 'utf8');
  } catch (err) {
    console.warn(`[save] Error saving room ${roomId}:`, err.message);
  }
}

const saveTimers = new Map();
function debounceSave(roomId, ms = 2000) {
  const room = rooms.get(roomId);
  if (!room || room.users.size === 0) return;
  clearTimeout(saveTimers.get(roomId));
  saveTimers.set(roomId, setTimeout(() => saveRoom(roomId), ms));
}

function clearRoomHistory(roomId) {
  if (!roomId) return;

  // 1. Cancel any pending debounce save timer
  if (saveTimers.has(roomId)) {
    clearTimeout(saveTimers.get(roomId));
    saveTimers.delete(roomId);
  }

  // 2. Delete persisted room file from disk
  const file = roomFile(roomId);
  if (fs.existsSync(file)) {
    try {
      fs.unlinkSync(file);
      console.log(`[room] Deleted persisted file for empty room: ${roomId}`);
    } catch (err) {
      console.warn(`[room] Could not delete file for room ${roomId}:`, err.message);
    }
  }

  // 3. Clear all in-memory state for this room
  const room = rooms.get(roomId);
  if (room) {
    room.strokes.clear();
    room.deleted.clear();
    room.chat = [];
    room.video = null;
    room.aiWorkspace = { messages: [], mode: 'chat', model: 'flash-lite', isGenerating: false };
    rooms.delete(roomId);
    console.log(`[room] Cleared all blackboard, chat, and AI workspace history for empty room: ${roomId}`);
  }
}

// ─── Stream Resolver & Streaming Proxy ─────────────────────────────────────────
function fetchPageHtml(targetUrl, redirectCount = 0, timeoutMs = 5000) {
  if (redirectCount > 4) return Promise.reject(new Error('Too many redirects'));
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(e); }
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let nextUrl = res.headers.location;
        if (!nextUrl.startsWith('http')) {
          nextUrl = new URL(nextUrl, targetUrl).href;
        }
        return fetchPageHtml(nextUrl, redirectCount + 1, timeoutMs).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 600000) { // Limit to 600KB
          req.destroy();
          resolve(data);
        }
      });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function resolveVideoStream(url) {
  return new Promise((resolve) => {
    if (!url || typeof url !== 'string') return resolve({ url, title: 'Video', engine: 'unknown' });
    const trimmed = url.trim();

    // 1. YouTube links (YouTube IFrame API handles them directly)
    if (/(?:youtube\.com|youtu\.be)/i.test(trimmed)) {
      return resolve({ url: trimmed, title: 'YouTube Video', engine: 'youtube' });
    }

    // 2. Google Drive links
    const driveMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]+)/i) || trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/i);
    if (driveMatch) {
      const driveId = driveMatch[1];
      const streamUrl = `/api/stream?url=${encodeURIComponent(`https://drive.google.com/uc?export=download&id=${driveId}`)}`;
      return resolve({ url: streamUrl, embedUrl: `https://drive.google.com/file/d/${driveId}/preview`, title: 'Google Drive Video', engine: 'drive' });
    }

    // 3. Direct video files (.mp4, .webm, .ogg, .mov, etc.)
    if (/\.(mp4|webm|ogg|ogv|mov|m4v|mkv)($|\?)/i.test(trimmed)) {
      const filename = trimmed.split('/').pop().split('?')[0] || 'Video';
      return resolve({ url: trimmed, title: filename, engine: 'html5' });
    }

    // 4. XVideos / XNXX stream extractor (extracts high/low MP4 stream for native synchronized playback)
    const xvMatch = trimmed.match(/(?:xvideos|xnxx)[^\/]*\/(?:video[._-]?|embedframe\/)([a-zA-Z0-9_]+)/i);
    if (/xvideos|xnxx/i.test(trimmed)) {
      let targetFetch = trimmed;
      if (xvMatch) {
        const host = /xnxx/i.test(trimmed) ? 'www.xnxx.com' : 'www.xvideos.com';
        targetFetch = `https://${host}/embedframe/${xvMatch[1]}`;
      }

      fetchPageHtml(targetFetch, 0, 8000).then(html => {
        let streamUrl = null;
        let title = 'Video';

        const titleMatch = html.match(/setVideoTitle\s*\(\s*['"]([^'"]+)['"]\s*\)/i) ||
                           html.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch) title = titleMatch[1].replace(/ - (?:XVIDEOS|XNXX)\.COM/i, '').trim();

        const high = html.match(/setVideoUrlHigh\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
        const low  = html.match(/setVideoUrlLow\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
        const hls  = html.match(/setVideoHLS\s*\(\s*['"]([^'"]+)['"]\s*\)/i);

        if (high && high[1]) streamUrl = high[1];
        else if (low && low[1]) streamUrl = low[1];
        else if (hls && hls[1]) streamUrl = hls[1];

        if (streamUrl) {
          const proxyUrl = `/api/stream?url=${encodeURIComponent(streamUrl)}`;
          return resolve({ url: proxyUrl, directUrl: streamUrl, title, engine: 'html5' });
        }
        return resolve({ url: targetFetch, title, engine: 'embed' });
      }).catch((err) => {
        console.warn('XVideos fetch error, fallback to embed:', err.message);
        const host = /xnxx/i.test(trimmed) ? 'www.xnxx.com' : 'www.xvideos.com';
        const embedUrl = xvMatch ? `https://${host}/embedframe/${xvMatch[1]}` : trimmed;
        return resolve({ url: embedUrl, title: 'Video', engine: 'embed' });
      });
      return;
    }

    // 5. Pornhub stream extractor
    if (/pornhub/i.test(trimmed)) {
      fetchPageHtml(trimmed, 0, 5000).then(html => {
        let title = 'Pornhub Video';
        const titleMatch = html.match(/<h1[^>]*class="[^"]*title[^"]*"[^>]*>([^<]+)<\/h1>/i) ||
                           html.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch) title = titleMatch[1].replace(/ - Pornhub\.com/i, '').trim();

        const mediaMatch = html.match(/"videoUrl"\s*:\s*"([^"]+)"/i) ||
                           html.match(/quality_720p\s*=\s*['"]([^'"]+)['"]/i) ||
                           html.match(/quality_480p\s*=\s*['"]([^'"]+)['"]/i);
        if (mediaMatch && mediaMatch[1]) {
          const direct = mediaMatch[1].replace(/\\/g, '');
          const proxyUrl = `/api/stream?url=${encodeURIComponent(direct)}`;
          return resolve({ url: proxyUrl, directUrl: direct, title, engine: 'html5' });
        }
        return resolve({ url: trimmed, title, engine: 'embed' });
      }).catch(() => {
        return resolve({ url: trimmed, title: 'Pornhub Video', engine: 'embed' });
      });
      return;
    }

    // Fallback: direct embed
    return resolve({ url: trimmed, title: trimmed.split('/').pop().split('?')[0] || 'Video', engine: 'embed' });
  });
}

// ─── HTTP server (serves static files & video stream proxy) ────────────────────
const MIME = {
  '.html': 'text/html',
  '.js'  : 'application/javascript',
  '.css' : 'text/css',
  '.ico' : 'image/x-icon',
  '.svg' : 'image/svg+xml',
  '.png' : 'image/png',
  '.jpg' : 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.mp4' : 'video/mp4',
};

console.log(`📁 Serving static files from: ${PUBLIC_DIR}`);

function getLanIps() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push(net.address);
      }
    }
  }
  return results;
}

async function getOrCreateSslCert() {
  if (!selfsigned) return null;
  const certPath = path.join(PERSIST_DIR, 'ssl-cert.json');
  try {
    if (fs.existsSync(certPath)) {
      const data = JSON.parse(fs.readFileSync(certPath, 'utf8'));
      if (data && data.key && data.cert) return data;
    }
  } catch (e) {}

  const lanIps = getLanIps();
  const attrs = [{ name: 'commonName', value: 'CollaborativeWhiteboard' }];
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...lanIps.map(ip => ({ type: 7, ip })),
  ];

  try {
    const pems = await selfsigned.generate(attrs, {
      days: 365,
      algorithm: 'sha256',
      extensions: [{ name: 'subjectAltName', altNames }],
    });
    const certData = { key: pems.private, cert: pems.cert };
    try {
      fs.writeFileSync(certPath, JSON.stringify(certData, null, 2), 'utf8');
    } catch (e) {}
    return certData;
  } catch (err) {
    console.warn('⚠️ Could not generate self-signed cert:', err.message);
    return null;
  }
}

// ─── AI Generation Core Engine ────────────────────────────────────────────────
function generateIntelligentResponse(prompt, mode) {
  const pLower = (prompt || '').toLowerCase();
  if (mode === 'task') {
    return `### 📋 Action Plan & Task Breakdown: "${prompt || 'New Task'}"\n\n` +
      `**Status:** In Progress · **Priority:** High · **Target Canvas:** Collaborative Whiteboard\n\n` +
      `#### Key Milestones & Action Items:\n` +
      `- [ ] **Phase 1: Discovery & Architecture**\n` +
      `  - Outline core project scope and verify stakeholder deliverables.\n` +
      `  - Draft initial wireframes and interactive sticky notes on the whiteboard.\n` +
      `- [ ] **Phase 2: Execution & Implementation**\n` +
      `  - Build foundational components and setup testing benchmarks.\n` +
      `  - Sync progress across room participants in real time.\n` +
      `- [ ] **Phase 3: Review & Finalization**\n` +
      `  - Conduct group whiteboard walk-through and verify QA acceptance criteria.\n` +
      `  - Export final notes or snapshot to your project repository.\n\n` +
      `💡 *Tip: Click "Add to Whiteboard" below to pin these actionable items directly to your canvas as sticky notes!*`;
  }

  if (pLower.includes('listening history') || pLower.includes('art')) {
    return `### 🎨 Visualizing Your Listening History as Generative Art\n\n` +
      `Here is an inspiring conceptual framework to transform your acoustic footprint into visual canvas art:\n\n` +
      `1. **Tempo & Rhythm to Geometry:**\n` +
      `   - High-BPM energetic tracks (120-140+ BPM) translate to sharp, geometric polygons and vibrant amber/violet gradients.\n` +
      `   - Ambient, lo-fi, and acoustic tracks manifest as undulating sine-wave ribbons with smooth pastel indigo blends.\n\n` +
      `2. **Frequency Spectrum Color Palettes:**\n` +
      `   - **Deep Bass (20-150Hz):** Rich obsidian blacks and midnight indigos anchoring the lower canvas.\n` +
      `   - **Mid Vocals (500-2kHz):** Radiant cyan and coral blooms reflecting emotional lyrical peaks.\n` +
      `   - **High Treble (6k-16kHz):** Shimmering starlight particles and gold speckles.\n\n` +
      `3. **Collaborative Whiteboard Palette:**\n` +
      `   You can sketch concentric radial harmonic rings directly on this whiteboard to represent monthly top artists!\n\n` +
      `Would you like me to generate a specific SVG color palette or layout schema for your board?`;
  }

  if (pLower.includes('difficult conversation')) {
    return `### 🤝 Navigating a Difficult Conversation with Clarity and Empathy\n\n` +
      `Navigating high-stakes discussions successfully requires preparation, emotional regulation, and structured communication.\n\n` +
      `#### 1. Ground Yourself Before the Conversation\n` +
      `- **Define the Core Outcome:** What is the single mutual goal you want to achieve?\n` +
      `- **Separate Intent from Impact:** Acknowledge that misunderstandings often arise from perceived intent rather than malice.\n\n` +
      `#### 2. The 4-Step Communication Framework\n` +
      `1. **Objective Observation:** State the specific observable facts without evaluation or judgment.\n` +
      `2. **Express Feeling / Perspective:** *"When this happened, I felt concerned about our project timeline."*\n` +
      `3. **Clarify the Need:** *"I need us to have transparent communication so we can hit our targets comfortably."*\n` +
      `4. **Actionable Request:** *"Can we agree on a 10-minute daily check-in for the next two weeks?"*\n\n` +
      `#### 3. Active Listening & De-escalation\n` +
      `- Pause 3 seconds before responding.\n` +
      `- Mirror their words: *"What I'm hearing is that you feel overloaded by the recent changes..."*\n` +
      `- Aim for resolution, not victory.`;
  }

  if (pLower.includes('storage space') || pLower.includes('troubleshoot')) {
    return `### 🛠️ Step-by-Step Storage Space Troubleshooting Guide\n\n` +
      `Here is a rapid, systematic approach to recovering disk space safely on your system:\n\n` +
      `#### 1. Fast Wins (Zero Risk)\n` +
      `- **Empty Recycle Bin / Trash:** Often holds tens of gigabytes of forgotten media.\n` +
      `- **Clear Browser Caches:** Clear cached images and temporary files in Chrome/Edge.\n` +
      `- **Windows Disk Cleanup:** Run \`cleanmgr\` and check "Temporary Files" and "System Error Memory Dumps".\n\n` +
      `#### 2. Developer & Project Cache Purging\n` +
      `- **Node.js:** Check for redundant \`node_modules\` directories in inactive projects.\n` +
      `- **Package Manager Caches:** Run \`npm cache clean --force\` or prune unused Docker images with \`docker system prune -a\`.\n` +
      `- **Temp Folders:** Check \`%temp%\` and remove obsolete installer packages.\n\n` +
      `#### 3. Deep Analysis Tools\n` +
      `Use visual tree tools like **TreeSize Free** or **WizTree** to immediately spot rogue video files or forgotten VM images.`;
  }

  if (pLower.includes('rest') || pLower.includes('api')) {
    return `### 🌐 REST APIs: Architecture & Core Principles\n\n` +
      `**REST (Representational State Transfer)** is an architectural pattern for network communications based on stateless, client-server resource representation.\n\n` +
      `#### 1. Fundamental Principles\n` +
      `- **Statelessness:** Every request contains all information needed to understand and process it. No session state is held on the server between requests.\n` +
      `- **Uniform Interface:** Resources are identified by standard URIs (e.g., \`/api/users/123\`) using standard HTTP verbs:\n` +
      `  - \`GET\`: Retrieve a representation of a resource.\n` +
      `  - \`POST\`: Create a new resource.\n` +
      `  - \`PUT\` / \`PATCH\`: Replace or partially update a resource.\n` +
      `  - \`DELETE\`: Remove a resource.\n` +
      `- **Standard Response Codes:** 200 (OK), 201 (Created), 400 (Bad Request), 401 (Unauthorized), 404 (Not Found), 500 (Server Error).\n\n` +
      `#### 2. Why Teams Choose REST\n` +
      `- High interoperability across mobile apps, frontend clients, and cloud microservices.\n` +
      `- Built-in HTTP caching mechanisms to maximize throughput.\n\n` +
      `Would you like to explore authentication (JWT/OAuth2), request validation, or compare REST with GraphQL?`;
  }

  return `### ✨ Insights on: "${prompt}"\n\n` +
    `Here is a comprehensive overview to help you explore and tackle this:\n\n` +
    `1. **Core Concept:**\n` +
    `   Exploring this topic unlocks great potential for creative collaboration, clear architectural planning, and real-time execution.\n\n` +
    `2. **Strategic Recommendations:**\n` +
    `   - Break complex ideas into distinct components or modules.\n` +
    `   - Leverage visual mapping and sticky notes on the Whiteboard to align team members.\n` +
    `   - Iterate rapidly with quick feedback loops.\n\n` +
    `3. **Next Steps:**\n` +
    `   - Switch to **Task Mode** if you want a granular checklist.\n` +
    `   - Click **Add to Whiteboard** to turn key takeaways into interactive sticky notes!\n\n` +
    `Feel free to ask follow-up questions, request code, or explore alternative angles!`;
}

// ─── Real AI Provider Helpers ──────────────────────────────────────────────
// Pasted keys often carry stray spaces, line breaks or quotes
function cleanEnvValue(v) {
  return String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

// Why the last real AI attempt failed (never includes the key), shown by /api/ai/status
const lastAiIssue = { groq: null, free: null };
function noteAiIssue(provider, err) {
  lastAiIssue[provider] = {
    status: err && err.status,
    message: String((err && err.message) || err || 'unknown error').slice(0, 200),
    at: new Date().toISOString(),
  };
}

function describeGroqKey(key) {
  if (!key) return 'missing';
  if (!/^gsk_/.test(key)) return `unexpected (${key.length} characters; Groq keys start with "gsk_")`;
  if (/\s/.test(key)) return 'contains spaces or line breaks';
  return `ok (${key.length} characters)`;
}

const GROQ_BACKUP_MODEL = 'llama-3.1-8b-instant';

// Groq retires models over time, so ask which chat models this key can use
// and pick the best one we know, instead of trusting a hard-coded name.
const GROQ_PREFERRED_MODELS = [
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-120b',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'moonshotai/kimi-k2-instruct',
  'qwen/qwen3-32b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
];
const NOT_CHAT_MODEL = /whisper|tts|guard|playai|orpheus|prompt-guard|safeguard|compound|distil|embed/i;
let groqModelCache = { key: '', at: 0, models: [] };

function listGroqModels(apiKey) {
  if (groqModelCache.key === apiKey && Date.now() - groqModelCache.at < 6 * 3600 * 1000 && groqModelCache.models.length) {
    return Promise.resolve(groqModelCache.models);
  }
  return new Promise((resolve, reject) => {
    const req = https.request('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'User-Agent': 'CollabSpace-AI/1.0' },
    }, (res) => {
      let b = '';
      res.on('data', (c) => b += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(b);
          if (res.statusCode >= 200 && res.statusCode < 300 && Array.isArray(parsed.data)) {
            const models = parsed.data
              .filter((m) => m && m.id && m.active !== false && !NOT_CHAT_MODEL.test(m.id))
              .map((m) => m.id);
            groqModelCache = { key: apiKey, at: Date.now(), models };
            return resolve(models);
          }
          reject({ message: parsed.error?.message || `Groq model list returned HTTP ${res.statusCode}`, status: res.statusCode });
        } catch (e) {
          reject({ message: `Unreadable Groq model list (HTTP ${res.statusCode})`, status: res.statusCode });
        }
      });
    });
    req.on('error', (err) => reject({ message: `Network error listing Groq models: ${err.message}`, status: 502 }));
    req.setTimeout(10000, () => { req.destroy(); reject({ message: 'Groq model list timed out', status: 504 }); });
    req.end();
  });
}

// Best model for this key: the one asked for if available, else our preference order.
async function pickGroqModel(apiKey, wanted) {
  try {
    const models = await listGroqModels(apiKey);
    if (wanted && models.includes(wanted)) return wanted;
    return GROQ_PREFERRED_MODELS.find((m) => models.includes(m)) || models[0] || wanted;
  } catch {
    return wanted;
  }
}

function queryGroqChat({ apiKey, model, messages, maxTokens = 2048 }) {
  const chosenModel = model || 'llama-3.3-70b-versatile';
  const postData = JSON.stringify({
    model: chosenModel,
    messages,
    temperature: 0.7,
    max_tokens: maxTokens,
  });

  return new Promise((resolve, reject) => {
    const req = https.request('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(postData),
        'User-Agent': 'CollabSpace-AI/1.0'
      }
    }, (res) => {
      let b = '';
      res.on('data', chunk => b += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(b);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const text = parsed.choices?.[0]?.message?.content;
            if (text) {
              return resolve({ text, model: chosenModel, provider: 'groq' });
            }
          }
          const errMsg = parsed.error?.message || `Groq returned HTTP ${res.statusCode}: ${b.slice(0, 200)}`;
          const errCode = parsed.error?.code || res.statusCode;
          reject({ message: errMsg, code: errCode, status: res.statusCode });
        } catch (e) {
          reject({ message: `Failed to parse Groq response (HTTP ${res.statusCode})`, status: res.statusCode });
        }
      });
    });

    req.on('error', (err) => reject({ message: `Network error connecting to Groq: ${err.message}`, status: 502 }));
    req.setTimeout(25000, () => {
      req.destroy();
      reject({ message: 'Groq API request timed out after 25s', status: 504 });
    });
    req.write(postData);
    req.end();
  });
}

function queryFreePollinationsChat({ messages }) {
  const postData = JSON.stringify({
    messages,
    model: 'openai',
    seed: Math.floor(Math.random() * 100000)
  });

  return new Promise((resolve, reject) => {
    const req = https.request('https://text.pollinations.ai/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        'User-Agent': 'CollabSpace-AI/1.0'
      }
    }, (res) => {
      let b = '';
      res.on('data', chunk => b += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300 && b.trim()) {
          if (b.includes('Free limit reached') || b.includes('rate limit')) {
            return reject({ message: 'Free tier rate limit reached. Please wait or set GROQ_API_KEY in .env.', status: 429 });
          }
          return resolve({ text: b.trim(), model: 'openai', provider: 'free-tier' });
        }
        reject({ message: `Free provider returned HTTP ${res.statusCode}`, status: res.statusCode });
      });
    });

    req.on('error', (err) => reject({ message: `Free provider network error: ${err.message}`, status: 502 }));
    req.setTimeout(18000, () => {
      req.destroy();
      reject({ message: 'Free provider request timed out', status: 504 });
    });
    req.write(postData);
    req.end();
  });
}

function runAiGeneration({ messages = [], prompt = '', model = 'llama-3.3-70b-versatile', mode = 'chat', apiKey = null }) {
  return new Promise((resolve) => {
    const userPrompt = prompt || (messages.length ? messages[messages.length - 1].content : '');
    const cleanModel = (model || 'llama-3.3-70b-versatile').toLowerCase();
    const cleanMode = (mode || 'chat').toLowerCase();
    const groqKey = cleanEnvValue(apiKey) || cleanEnvValue(process.env.GROQ_API_KEY);

    const systemInstruction = cleanMode === 'task'
      ? 'You are an expert AI Workspace Productivity Agent for CollabSpace. Provide structured, actionable task breakdowns, checklist items, milestones, and step-by-step whiteboard recommendations. Format with clean Markdown, checkboxes [ ], clear headers, and concise bullet points.'
      : 'You are the AI Assistant in CollabSpace AI Workspace. Provide insightful, friendly, articulate, and beautifully formatted answers with markdown, headings, bullet points, and code blocks where relevant.';

    let isDone = false;
    function finish(result) {
      if (isDone) return;
      isDone = true;
      resolve(result);
    }

    function deliverFallback() {
      const text = generateIntelligentResponse(userPrompt, cleanMode);
      finish({
        text,
        model: `${cleanModel} (Local Intelligent Engine)`,
        provider: 'local-free-engine'
      });
    }

    // ── Strategy 1: GroqCloud AI Provider (Fast & Accurate) ───────────────
    if (groqKey) {
      const formattedMessages = [{ role: 'system', content: systemInstruction }];
      const recentHistory = messages.slice(-14);
      recentHistory.forEach(m => {
        if (m && m.role && m.content) {
          formattedMessages.push({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: String(m.content).trim()
          });
        }
      });
      if (formattedMessages[formattedMessages.length - 1]?.role !== 'user' && userPrompt) {
        formattedMessages.push({ role: 'user', content: userPrompt });
      }

      const wantedModel = (cleanModel.includes('llama') || cleanModel.includes('groq')) ? cleanModel : (cleanEnvValue(process.env.GROQ_MODEL) || 'llama-3.3-70b-versatile');
      (async () => {
        const firstModel = await pickGroqModel(groqKey, wantedModel);
        try {
          return finish(await queryGroqChat({ apiKey: groqKey, model: firstModel, messages: formattedMessages }));
        } catch (err) {
          noteAiIssue('groq', err);
          console.warn(`Groq query error (${firstModel}):`, err.message);
          // A wrong key won't work with any model; anything else (busy or
          // retired model, rate limit) gets one try on another model.
          if (err.status === 401) return queryPollinations();
          groqModelCache.at = 0; // refresh the list in case models changed
          let models = [];
          try { models = await listGroqModels(groqKey); } catch {}
          const nextModel = GROQ_PREFERRED_MODELS.find((m) => m !== firstModel && models.includes(m))
            || models.find((m) => m !== firstModel)
            || (firstModel !== GROQ_BACKUP_MODEL ? GROQ_BACKUP_MODEL : null);
          if (!nextModel) return queryPollinations();
          try {
            return finish(await queryGroqChat({ apiKey: groqKey, model: nextModel, messages: formattedMessages }));
          } catch (err2) {
            noteAiIssue('groq', err2);
            console.warn(`Groq second model error (${nextModel}):`, err2.message);
            queryPollinations();
          }
        }
      })();
      return;
    }

    // ── Strategy 2: 100% Free Public Pollinations AI (Zero Key Required) ────
    function queryPollinations() {
      if (isDone) return;
      const pollMessages = [
        { role: 'system', content: systemInstruction },
        ...messages.map(m => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content || ''
        }))
      ];
      if (userPrompt && (!messages.length || messages[messages.length - 1].content !== userPrompt)) {
        pollMessages.push({ role: 'user', content: userPrompt });
      }

      queryFreePollinationsChat({ messages: pollMessages })
        .then(res => finish(res))
        .catch((err) => {
          noteAiIssue('free', err);
          console.warn('Free AI provider error:', err && err.message);
          deliverFallback();
        });
    }

    queryPollinations();
  });
}

function handleHttpRequest(req, res) {
  // CORS Preflight handler for API endpoints
  if (req.method === 'OPTIONS' && req.url.startsWith('/api/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }
  // Enforce HTTPS when deployed on Render / Cloud proxies to ensure camera permissions are allowed
  if (req.headers['x-forwarded-proto'] === 'http') {
    res.writeHead(301, {
      Location: `https://${req.headers.host}${req.url}`,
    });
    return res.end();
  }

  // Server discovery & network diagnostics for mobile / PC clients
  if (req.url === '/api/server-info') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    return res.end(JSON.stringify({
      httpPort: PORT,
      httpsPort: HTTPS_PORT,
      lanIps: getLanIps(),
    }));
  }
  // Video Streaming Proxy route (supports Range byte headers & CORS for synchronized playback)
  if (req.url.startsWith('/api/stream?')) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost:3000'}`);
    } catch (e) {
      res.writeHead(400); return res.end('Invalid URL');
    }
    const targetUrl = parsedUrl.searchParams.get('url');
    if (!targetUrl) {
      res.writeHead(400); return res.end('Missing url parameter');
    }

    let parsedTarget;
    try { parsedTarget = new URL(targetUrl); } catch (e) {
      res.writeHead(400); return res.end('Invalid target URL');
    }
    const client = parsedTarget.protocol === 'http:' ? http : https;

    const proxyHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
    };
    if (req.headers.range) {
      proxyHeaders['Range'] = req.headers.range;
    }
    if (/xvideos|xnxx/i.test(targetUrl)) {
      proxyHeaders['Referer'] = 'https://www.xvideos.com/';
    } else if (/pornhub/i.test(targetUrl)) {
      proxyHeaders['Referer'] = 'https://www.pornhub.com/';
    }

    const proxyReq = client.get(targetUrl, { headers: proxyHeaders }, (proxyRes) => {
      if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
        let redirectTarget = proxyRes.headers.location;
        if (!redirectTarget.startsWith('http')) {
          redirectTarget = new URL(redirectTarget, targetUrl).href;
        }
        res.writeHead(302, { 'Location': `/api/stream?url=${encodeURIComponent(redirectTarget)}` });
        return res.end();
      }

      const outHeaders = { ...proxyRes.headers };
      outHeaders['access-control-allow-origin'] = '*';
      outHeaders['access-control-allow-headers'] = '*';
      outHeaders['access-control-expose-headers'] = 'Content-Range, Content-Length, Accept-Ranges';
      res.writeHead(proxyRes.statusCode, outHeaders);
      proxyRes.pipe(res);
    });

    req.on('close', () => {
      proxyReq.destroy();
    });

    proxyReq.on('error', (err) => {
      console.warn('Proxy streaming error:', err.message);
      if (!res.headersSent) {
        res.writeHead(502); res.end('Streaming error');
      }
    });

    req.on('close', () => {
      proxyReq.destroy();
    });
    return;
  }

  // ─── Dynamic ICE / TURN Server Provisioning (Cross-Network WebRTC) ─────────
  // AI health check: is a key set, does Groq accept it right now, and why did
  // the last real attempt fail. Never reveals the key itself.
  if (req.url.split('?')[0] === '/api/ai/status' && req.method === 'GET') {
    const key = cleanEnvValue(process.env.GROQ_API_KEY);
    const model = cleanEnvValue(process.env.GROQ_MODEL) || 'llama-3.3-70b-versatile';
    const reply = (live) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ groqKey: describeGroqKey(key), model, live, lastIssue: lastAiIssue }));
    };
    if (!key) return reply({ ok: false, message: 'GROQ_API_KEY is not set on the server' });
    (async () => {
      let models = null;
      try { models = await listGroqModels(key); } catch (err) { models = 'could not list: ' + String(err.message || '').slice(0, 120); }
      const using = await pickGroqModel(key, model);
      try {
        await queryGroqChat({ apiKey: key, model: using, messages: [{ role: 'user', content: 'Reply with: ok' }], maxTokens: 256 });
        reply({ ok: true, using, message: 'Groq accepted the key and answered', availableModels: models });
      } catch (err) {
        noteAiIssue('groq', err);
        reply({ ok: false, using, status: err.status, message: String(err.message || '').slice(0, 200), availableModels: models });
      }
    })();
    return;
  }

  if (req.url === '/api/ice-servers' && req.method === 'GET') {
    // STUN alone only connects people whose networks allow a direct link
    // (often the same Wi-Fi). Calls between different networks need a TURN
    // relay, configured with one of the env options below. (The old free
    // OpenRelay service has shut down, so it is no longer listed here.)
    const defaultIceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ];

    const hasTurnServer = (servers) => servers.some((srv) =>
      [].concat(srv.urls || srv.url || []).some((u) => /^turns?:/i.test(u)));

    // relayIssue explains (without revealing any key) why no relay could be set up
    const sendIceJson = (servers, source = 'default', relayIssue = null) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, max-age=300',
      });
      const payload = { iceServers: servers, hasTurn: hasTurnServer(servers), source };
      if (relayIssue) payload.relayIssue = relayIssue;
      res.end(JSON.stringify(payload));
    };

    // Pasted keys often carry stray spaces, line breaks or quotes
    const cleanEnv = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();

    // 0. Cloudflare TURN (free tier): short-lived credentials, cached for 6 hours
    const cfKeyId = cleanEnv(process.env.CLOUDFLARE_TURN_KEY_ID);
    const cfToken = cleanEnv(process.env.CLOUDFLARE_TURN_API_TOKEN);
    if (cfKeyId && cfToken) {
      const keyIdShape = /^[a-f0-9]{32}$/i.test(cfKeyId) ? 'ok' : `unexpected (${cfKeyId.length} characters; a TURN key ID is 32 letters/numbers)`;
      const tokenShape = /\s/.test(cfToken) ? 'contains spaces' : `${cfToken.length} characters`;
      if (global._cfIceCache && (Date.now() - global._cfIceCache.ts) < 6 * 3600 * 1000) {
        return sendIceJson(global._cfIceCache.servers, 'cloudflare-cache');
      }
      const body = JSON.stringify({ ttl: 86400 });
      const cfReq = https.request({
        method  : 'POST',
        host    : 'rtc.live.cloudflare.com',
        path    : `/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`,
        headers : {
          Authorization   : `Bearer ${cfToken}`,
          'Content-Type'  : 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout : 4000,
      }, (cfRes) => {
        let data = '';
        cfRes.on('data', (chunk) => data += chunk);
        cfRes.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            let list = parsed.iceServers;
            if (list && !Array.isArray(list)) list = [list];
            if (Array.isArray(list) && list.length) {
              // Browsers block port 53, so drop those URLs (as Cloudflare recommends)
              const servers = list.map((srv) => ({
                ...srv,
                urls: [].concat(srv.urls || []).filter((u) => !/:53(\?|$)/.test(u)),
              })).filter((srv) => srv.urls.length);
              global._cfIceCache = { ts: Date.now(), servers };
              return sendIceJson(servers, 'cloudflare');
            }
            console.warn('[ice] Cloudflare TURN returned no servers:', cfRes.statusCode, data.slice(0, 200));
            const cfMsg = (parsed && (parsed.error || (parsed.errors && parsed.errors[0] && parsed.errors[0].message))) || 'no details';
            return sendIceJson(defaultIceServers, 'stun-only', {
              provider: 'cloudflare', status: cfRes.statusCode, message: String(cfMsg).slice(0, 160), keyId: keyIdShape, token: tokenShape,
            });
          } catch (e) {
            console.warn('[ice] Cloudflare TURN response could not be read:', e.message);
            return sendIceJson(defaultIceServers, 'stun-only', {
              provider: 'cloudflare', status: cfRes.statusCode, message: 'unreadable reply: ' + data.slice(0, 120), keyId: keyIdShape, token: tokenShape,
            });
          }
        });
      });
      cfReq.on('error', (e) => {
        console.warn('[ice] Cloudflare TURN error:', e.message);
        sendIceJson(defaultIceServers, 'stun-only', { provider: 'cloudflare', message: 'could not reach Cloudflare: ' + e.message, keyId: keyIdShape, token: tokenShape });
      });
      cfReq.on('timeout', () => { cfReq.destroy(); });
      cfReq.end(body);
      return;
    }

    // 1. Custom JSON list via env
    if (process.env.ICE_SERVERS_JSON) {
      try {
        const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return sendIceJson(parsed, 'env-json');
        }
      } catch (e) {}
    }

    // 2. Custom single TURN server via env
    if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      const customTurn = {
        urls: process.env.TURN_URL.split(',').map(s => s.trim()).filter(Boolean),
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      };
      return sendIceJson([...defaultIceServers, customTurn], 'env-turn');
    }

    // 3. Metered.ca dynamic TURN credentials (cached 10 mins)
    const meteredKey = process.env.METERED_API_KEY;
    const meteredDomain = process.env.METERED_DOMAIN;
    if (meteredKey && meteredDomain) {
      if (global._meteredIceCache && (Date.now() - global._meteredIceCache.ts) < 600000) {
        return sendIceJson(global._meteredIceCache.servers, 'metered-cache');
      }
      const mReq = https.get(`https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`, { timeout: 2500 }, (mRes) => {
        let body = '';
        mRes.on('data', chunk => body += chunk);
        mRes.on('end', () => {
          try {
            const list = JSON.parse(body);
            if (Array.isArray(list) && list.length > 0) {
              global._meteredIceCache = { ts: Date.now(), servers: list };
              return sendIceJson(list, 'metered');
            }
          } catch (e) {}
          sendIceJson(defaultIceServers, 'stun-only');
        });
      });
      mReq.on('error', () => sendIceJson(defaultIceServers, 'stun-only'));
      mReq.on('timeout', () => { mReq.destroy(); sendIceJson(defaultIceServers, 'stun-only'); });
      return;
    }

    return sendIceJson(defaultIceServers, 'stun-only', { message: 'no relay keys are set on the server' });
  }

  // ─── Daily.co Route 1 SFU Room Provisioning Endpoint ────────────────────────
  if (req.url.startsWith('/api/daily-room')) {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const roomParam = (urlObj.searchParams.get('room') || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanRoomName = `collab-${roomParam.toLowerCase()}`.slice(0, 40);

    const apiKey = process.env.DAILY_API_KEY;
    const customDomain = process.env.DAILY_DOMAIN;

    if (apiKey) {
      // Call Daily REST API to create or get room
      const postData = JSON.stringify({
        name: cleanRoomName,
        properties: {
          enable_screenshare: true,
          enable_chat: false,
          exp: Math.floor(Date.now() / 1000) + 7200,
        }
      });
      const dReq = https.request({
        hostname: 'api.daily.co',
        port: 443,
        path: '/v1/rooms',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'Content-Length': Buffer.byteLength(postData),
        }
      }, (dRes) => {
        let body = '';
        dRes.on('data', chunk => body += chunk);
        dRes.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const roomUrl = parsed.url || `https://${customDomain || 'collabspace'}.daily.co/${cleanRoomName}`;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ roomUrl, configured: true, domain: customDomain }));
          } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ roomUrl: `https://${customDomain || 'collabspace'}.daily.co/${cleanRoomName}`, configured: false }));
          }
        });
      });
      dReq.on('error', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ roomUrl: `https://${customDomain || 'collabspace'}.daily.co/${cleanRoomName}`, configured: false }));
      });
      dReq.write(postData);
      dReq.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      roomUrl: null,
      configured: false,
      domain: customDomain || null,
      message: 'Daily API key not configured. Using native high-performance WebRTC mesh calling.'
    }));
    return;
  }

  // ─── Real Free AI Workspace Chat API Endpoint (Groq / Free Provider) ──────
  if (req.url === '/api/ai/chat' && req.method === 'POST') {
    let rawBody = '';
    req.on('data', chunk => { rawBody += chunk; });
    req.on('end', async () => {
      let bodyData;
      try {
        bodyData = JSON.parse(rawBody || '{}');
      } catch (e) {
        res.writeHead(400, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
      }

      let hasResponded = false;
      function sendJsonResponse(statusCode, data) {
        if (hasResponded || res.headersSent) return;
        hasResponded = true;
        res.writeHead(statusCode, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key'
        });
        res.end(JSON.stringify(data));
      }

      const rawMessages = Array.isArray(bodyData.messages) ? bodyData.messages : [];
      const userPrompt = (bodyData.prompt || (rawMessages.length ? rawMessages[rawMessages.length - 1].content : '') || '').trim();
      const model = (bodyData.model || 'llama-3.3-70b-versatile').toLowerCase();
      const mode = (bodyData.mode || 'chat').toLowerCase();
      
      if (!userPrompt && rawMessages.length === 0) {
        return sendJsonResponse(400, { success: false, error: 'Message content cannot be empty.' });
      }

      const clientKey = (bodyData.apiKey || req.headers['x-api-key'] || '').trim();

      try {
        const result = await runAiGeneration({
          messages: rawMessages,
          prompt: userPrompt,
          model,
          mode,
          apiKey: clientKey
        });

        return sendJsonResponse(200, {
          success: true,
          text: result.text,
          model: result.model,
          mode,
          provider: result.provider
        });
      } catch (err) {
        const fallbackText = generateIntelligentResponse(userPrompt, mode);
        return sendJsonResponse(200, {
          success: true,
          text: fallbackText,
          model: `${model} (Local Engine)`,
          mode,
          provider: 'local-fallback'
        });
      }
    });
    return;
  }

  // Strip query strings from URL
  const urlPath  = req.url.split('?')[0];

  if (urlPath === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  const filePath = path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath);

  // Prevent path traversal attacks
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  const ext = path.extname(filePath).toLowerCase();

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      console.error(`❌ 404 – file not found: ${filePath}`);
      res.writeHead(404); res.end('Not found'); return;
    }

    const fileSize = stats.size;
    const range = req.headers.range;

    // Support HTTP 206 Partial Content (critical for seamless, gapless MP4 streaming and looping across Chrome, Safari & iOS)
    if (range && ext === '.mp4') {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

      if (start >= fileSize || end >= fileSize) {
        res.writeHead(416, {
          'Content-Range': `bytes */${fileSize}`,
          'Accept-Ranges': 'bytes'
        });
        return res.end();
      }

      const chunkSize = (end - start) + 1;
      const fileStream = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': MIME[ext] || 'video/mp4',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Permissions-Policy': 'camera=*, microphone=*, display-capture=*',
      });
      fileStream.pipe(res);
      req.on('close', () => fileStream.destroy());
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': MIME[ext] || 'text/plain',
        'Accept-Ranges': 'bytes',
        'Cache-Control': ext === '.mp4' ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        'Permissions-Policy': 'camera=*, microphone=*, display-capture=*',
      });
      const fileStream = fs.createReadStream(filePath);
      fileStream.pipe(res);
      req.on('close', () => fileStream.destroy());
    }
  });
}

const httpServer = http.createServer(handleHttpRequest);
let httpsServer  = null;
const wss        = new WebSocket.Server({ noServer: true });

function handleUpgrade(req, socket, head) {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
}
httpServer.on('upgrade', handleUpgrade);

// ─── Whiteboard shape sanitizer ───────────────────────────────────────────────
// Keeps only known shape fields so clients can't store arbitrary payloads.
const SHAPE_TYPES = new Set(['draw', 'highlight', 'geo', 'arrow', 'line', 'text', 'sticky', 'image']);
const SHAPE_ENUMS = {
  fill : new Set(['none', 'semi', 'solid', 'pattern']),
  dash : new Set(['draw', 'dashed', 'dotted', 'solid']),
  size : new Set(['s', 'm', 'l', 'xl']),
  geo  : new Set(['rect', 'ellipse', 'triangle', 'diamond', 'star']),
};
const MAX_POINTS = 20000;
const MAX_IMAGE_CHARS = 3 * 1024 * 1024;

function sanitizeShape(src, base) {
  if (!src || typeof src !== 'object') return null;
  const out = { ...base };
  if (src.type !== undefined) {
    if (!SHAPE_TYPES.has(src.type)) return null;
    out.type = src.type;
  }
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);

  for (const k of ['x', 'y', 'w', 'h', 'width']) {
    const v = num(src[k]);
    if (v !== undefined) out[k] = v;
  }
  const opacity = num(src.opacity);
  if (opacity !== undefined) out.opacity = Math.min(1, Math.max(0.05, opacity));
  for (const k of Object.keys(SHAPE_ENUMS)) {
    if (SHAPE_ENUMS[k].has(src[k])) out[k] = src[k];
  }
  // Size can also be any number from the size slider (stroke width in px)
  const size = num(src.size);
  if (size !== undefined) out.size = Math.min(200, Math.max(0.5, size));
  const color = str(src.color, 32);
  if (color && /^(#[0-9a-fA-F]{3,8}|[a-z-]{3,20})$/.test(color)) out.color = color;
  const bg = str(src.bgColor, 32);
  if (bg && /^#[0-9a-fA-F]{3,8}$/.test(bg)) out.bgColor = bg;
  const text = str(src.text, 4000);
  if (text !== undefined) out.text = text;

  if (Array.isArray(src.points)) {
    out.points = src.points.slice(0, MAX_POINTS)
      .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map((p) => [p[0], p[1]]);
  }
  if (out.type === 'image') {
    if (typeof src.src !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(src.src) || src.src.length > MAX_IMAGE_CHARS) return null;
    out.src = src.src;
  }
  return out;
}

// ─── Shared AI chat history ────────────────────────────────────────────────────
// When someone starts a new AI chat, the old one is kept in the room's history
// so anyone can reopen it. It lives as long as the room: once everyone has
// left, the room (and its history) is deleted.
const AI_HISTORY_MAX = 30;

function archiveAiChat(room) {
  const ai = room.aiWorkspace;
  if (!Array.isArray(ai.history)) ai.history = [];
  const messages = (ai.messages || []).filter(m => m && m.content !== undefined);
  const firstUser = messages.find(m => m.role === 'user' && (m.content || '').trim());
  if (!firstUser) return;
  const title = firstUser.content.trim().replace(/\s+/g, ' ');
  ai.history.unshift({
    id        : generateId(),
    title     : title.length > 60 ? title.slice(0, 57) + '…' : title,
    createdAt : firstUser.timestamp || firstUser.createdAt || Date.now(),
    messages,
  });
  ai.history = ai.history.slice(0, AI_HISTORY_MAX);
}

function broadcast(room, message, excludeWs = null) {
  const raw = JSON.stringify(message);
  for (const [, user] of room.users) {
    if (user.ws !== excludeWs && user.ws.readyState === WebSocket.OPEN) {
      user.ws.send(raw);
    }
  }
}

function addSystemChatMessage(room, text) {
  if (!room) return;
  const chatItem = {
    id       : generateId(),
    userId   : 'system',
    name     : 'System',
    color    : '#888888',
    text     : text,
    ts       : Date.now(),
    isSystem : true,
  };
  room.chat.push(chatItem);
  if (room.chat.length > 100) room.chat.shift();
  broadcast(room, { type: 'chat_message', message: chatItem });
}

wss.on('connection', (ws) => {
  let userId  = null;
  let roomId  = null;
  let room    = null;
  let hasLeft = false;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function leave() {
    if (hasLeft || !room || !userId) return;
    hasLeft = true;

    const leavingUser = room.users.get(userId);
    const userName = leavingUser ? leavingUser.name : userId;
    const currentRoomId = roomId;
    const currentRoom = room;

    currentRoom.users.delete(userId);

    if (currentRoom.users.size > 0) {
      // Room still has remaining users: notify them and keep active state
      broadcast(currentRoom, { type: 'user_left', userId, name: userName });
      addSystemChatMessage(currentRoom, `🚪 ${userName} left the room`);
      debounceSave(currentRoomId);
    } else {
      // ALL users have closed/left the room: completely wipe all blackboard, chat and video history!
      console.log(`[room] All users left room "${currentRoomId}". Clearing all history.`);
      clearRoomHistory(currentRoomId);
    }

    room   = null;
    userId = null;
    roomId = null;
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {

      case 'join': {
        if (room) leave();
        hasLeft = false;
        userId = msg.userId || generateId();
        roomId = msg.roomId || 'default';
        room   = getRoom(roomId);
        const color = msg.color || randomColor();
        const userName = msg.name || userId.slice(0, 6);
        room.users.set(userId, { ws, color, name: userName });

        send({
          type    : 'init',
          userId,
          color,
          name    : userName,
          roomId,
          strokes : [...room.strokes.values()],
          deleted : [...room.deleted],
          users   : [...room.users.entries()].map(([id, u]) => ({
            id, color: u.color, name: u.name, isMuted: !!u.isMuted, isCamOff: !!u.isCamOff,
          })),
          video   : room.video ? {
            url         : room.video.url,
            originalUrl : room.video.originalUrl,
            title       : room.video.title,
            engine      : room.video.engine,
            isPlaying   : room.video.isPlaying,
            currentTime : calculateCurrentTime(room.video),
            updatedBy   : room.video.updatedBy,
          } : null,
          chat    : room.chat.slice(-50),
          aiWorkspace : {
            messages     : (room.aiWorkspace?.messages || []).slice(-100),
            mode         : room.aiWorkspace?.mode || 'chat',
            model        : room.aiWorkspace?.model || 'flash-lite',
            isGenerating : !!room.aiWorkspace?.isGenerating,
            history      : room.aiWorkspace?.history || [],
          },
        });

        broadcast(room, {
          type     : 'user_joined',
          userId,
          color,
          name     : userName,
          isMuted  : false,
          isCamOff : false,
        }, ws);

        addSystemChatMessage(room, `👋 ${userName} joined the room`);
        console.log(`[join] user=${userId} (${userName}) room=${roomId} (${room.users.size} connected)`);
        break;
      }

      // ── Whiteboard drawing actions ──
      case 'stroke': {
        if (!room) return;
        // New clients send the shape in msg.stroke; older ones spread a plain stroke into msg
        const src = msg.stroke && typeof msg.stroke === 'object' ? msg.stroke : { ...msg, type: undefined };
        const stroke = sanitizeShape(src, {
          id     : src.id || msg.id || generateId(),
          userId,
          ts     : Date.now(),
        });
        if (!stroke) return;
        room.strokes.set(stroke.id, stroke);
        debounceSave(roomId);
        broadcast(room, { type: 'stroke', stroke });
        break;
      }

      case 'update_stroke': {
        if (!room || !msg.stroke || !msg.stroke.id) return;
        const existing = room.strokes.get(msg.stroke.id);
        if (!existing || room.deleted.has(existing.id)) return;
        const stroke = sanitizeShape(msg.stroke, {
          id     : existing.id,
          userId : existing.userId,
          ts     : existing.ts,
        });
        if (!stroke) return;
        room.strokes.set(stroke.id, stroke);
        debounceSave(roomId);
        broadcast(room, { type: 'stroke', stroke });
        break;
      }

      case 'delete_strokes': {
        if (!room || !Array.isArray(msg.ids)) return;
        for (const id of msg.ids.slice(0, 2000)) {
          if (!room.strokes.has(id) || room.deleted.has(id)) continue;
          room.deleted.add(id);
          broadcast(room, { type: 'delete_stroke', strokeId: id });
        }
        debounceSave(roomId);
        break;
      }

      case 'laser': {
        if (!room) return;
        const x = Number(msg.x), y = Number(msg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        broadcast(room, { type: 'laser', userId, x, y }, ws);
        break;
      }

      case 'cursor': {
        if (!room) return;
        broadcast(room, {
          type   : 'cursor',
          userId,
          x      : msg.x,
          y      : msg.y,
          color  : room.users.get(userId)?.color,
        }, ws);
        break;
      }

      case 'undo': {
        if (!room) return;
        const candidates = [...room.strokes.values()]
          .filter(s => s.userId === userId && !room.deleted.has(s.id))
          .sort((a, b) => b.ts - a.ts);
        if (candidates.length === 0) return;
        const target = candidates[0];
        room.deleted.add(target.id);
        debounceSave(roomId);
        broadcast(room, { type: 'delete_stroke', strokeId: target.id });
        break;
      }

      case 'redo': {
        if (!room) return;
        const candidates = [...room.strokes.values()]
          .filter(s => s.userId === userId && room.deleted.has(s.id))
          .sort((a, b) => b.ts - a.ts);
        if (candidates.length === 0) return;
        const target = candidates[0];
        room.deleted.delete(target.id);
        debounceSave(roomId);
        broadcast(room, { type: 'restore_stroke', stroke: target });
        break;
      }

      case 'clear_all': {
        if (!room) return;
        for (const [id] of room.strokes) room.deleted.add(id);
        debounceSave(roomId);
        broadcast(room, { type: 'clear_all' });
        break;
      }

      // ── Watch Party Video Sync actions ──
      case 'video_load': {
        if (!room) return;
        const userName = room.users.get(userId)?.name || userId.slice(0, 6);
        const url = (msg.url || '').trim();
        if (!url) return;

        const vRoom = room, vRoomId = roomId; // room may be gone by the time this resolves
        resolveVideoStream(url).then(resolved => {
          const finalTitle = msg.title || resolved.title || 'Video';
          vRoom.video = {
            url         : resolved.url,
            originalUrl : url,
            title       : finalTitle,
            engine      : resolved.engine,
            isPlaying   : false,
            currentTime : 0,
            lastUpdate  : Date.now(),
            updatedBy   : userName,
          };
          debounceSave(vRoomId);
          broadcast(vRoom, {
            type        : 'video_load',
            url         : vRoom.video.url,
            originalUrl : url,
            title       : finalTitle,
            engine      : resolved.engine,
            currentTime : 0,
            isPlaying   : false,
            updatedBy   : userName,
          });
          addSystemChatMessage(vRoom, `🎬 ${userName} loaded video: ${finalTitle}`);
        }).catch(err => {
          console.warn('Video stream resolution error:', err.message);
          const fallbackTitle = msg.title || 'Video';
          vRoom.video = {
            url,
            originalUrl : url,
            title       : fallbackTitle,
            engine      : 'embed',
            isPlaying   : false,
            currentTime : 0,
            lastUpdate  : Date.now(),
            updatedBy   : userName,
          };
          debounceSave(vRoomId);
          broadcast(vRoom, {
            type        : 'video_load',
            url,
            originalUrl : url,
            title       : fallbackTitle,
            engine      : 'embed',
            currentTime : 0,
            isPlaying   : false,
            updatedBy   : userName,
          });
          addSystemChatMessage(vRoom, `🎬 ${userName} loaded video: ${fallbackTitle}`);
        });
        break;
      }

      case 'video_play': {
        if (!room) return;
        if (!room.video) room.video = { ...DEFAULT_VIDEO };
        const userName = room.users.get(userId)?.name || userId.slice(0, 6);
        const time = typeof msg.currentTime === 'number' ? Math.max(0, msg.currentTime) : room.video.currentTime;
        room.video.isPlaying   = true;
        room.video.currentTime = time;
        room.video.lastUpdate  = Date.now();
        room.video.updatedBy   = userName;
        debounceSave(roomId);
        broadcast(room, {
          type        : 'video_play',
          currentTime : time,
          userId,
          userName,
        }, ws);
        break;
      }

      case 'video_pause': {
        if (!room) return;
        if (!room.video) room.video = { ...DEFAULT_VIDEO };
        const userName = room.users.get(userId)?.name || userId.slice(0, 6);
        const time = typeof msg.currentTime === 'number' ? Math.max(0, msg.currentTime) : room.video.currentTime;
        room.video.isPlaying   = false;
        room.video.currentTime = time;
        room.video.lastUpdate  = Date.now();
        room.video.updatedBy   = userName;
        debounceSave(roomId);
        broadcast(room, {
          type        : 'video_pause',
          currentTime : time,
          userId,
          userName,
        }, ws);
        break;
      }

      case 'video_seek': {
        if (!room) return;
        if (!room.video) room.video = { ...DEFAULT_VIDEO };
        const userName = room.users.get(userId)?.name || userId.slice(0, 6);
        const time = typeof msg.currentTime === 'number' ? Math.max(0, msg.currentTime) : 0;
        room.video.currentTime = time;
        room.video.lastUpdate  = Date.now();
        room.video.updatedBy   = userName;
        debounceSave(roomId);
        broadcast(room, {
          type        : 'video_seek',
          currentTime : time,
          isPlaying   : room.video.isPlaying,
          userId,
          userName,
        }, ws);
        break;
      }

      case 'video_sync_request': {
        if (!room || !room.video) return;
        send({
          type  : 'video_sync',
          video : {
            url         : room.video.url,
            originalUrl : room.video.originalUrl,
            title       : room.video.title,
            engine      : room.video.engine,
            isPlaying   : room.video.isPlaying,
            currentTime : calculateCurrentTime(room.video),
            updatedBy   : room.video.updatedBy,
          },
        });
        break;
      }

      // ── Text Chat actions ──
      case 'chat_message': {
        if (!room) return;
        const text = (msg.text || '').trim();
        if (!text) return;
        const user = room.users.get(userId);
        const chatItem = {
          id       : generateId(),
          userId,
          name     : user ? user.name : userId.slice(0, 6),
          color    : user ? user.color : '#ffffff',
          text     : text.slice(0, 500),
          ts       : Date.now(),
          isSystem : false,
        };
        room.chat.push(chatItem);
        if (room.chat.length > 100) room.chat.shift();
        debounceSave(roomId);
        broadcast(room, { type: 'chat_message', message: chatItem });
        break;
      }

      // ── WebRTC Audio Voice Chat Signaling ──
      case 'voice_signal': {
        if (!room || !msg.to) return;
        const targetUser = room.users.get(msg.to);
        if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(JSON.stringify({
            type : 'voice_signal',
            from : userId,
            data : msg.data,
          }));
        }
        break;
      }

      case 'voice_mute_status': {
        if (!room) return;
        const user = room.users.get(userId);
        if (user) user.isMuted = !!msg.isMuted;
        broadcast(room, {
          type    : 'voice_mute_status',
          userId,
          isMuted : !!msg.isMuted,
        }, ws);
        break;
      }

      case 'video_cam_status': {
        if (!room) return;
        const user = room.users.get(userId);
        if (user) user.isCamOff = !!msg.isCamOff;
        broadcast(room, {
          type     : 'video_cam_status',
          userId,
          isCamOff : !!msg.isCamOff,
        }, ws);
        break;
      }

      // ── Zoom Direct Video Calling Signaling ──
      case 'call_user': {
        if (!room || !msg.targetUserId) return;
        const targetUser = room.users.get(msg.targetUserId);
        const caller = room.users.get(userId);
        if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(JSON.stringify({
            type       : 'incoming_call',
            fromUserId : userId,
            fromName   : caller ? caller.name : userId.slice(0, 6),
            fromColor  : caller ? caller.color : '#ffffff',
          }));
        }
        break;
      }

      case 'call_accepted': {
        if (!room || !msg.targetUserId) return;
        const targetUser = room.users.get(msg.targetUserId);
        const recipient = room.users.get(userId);
        if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(JSON.stringify({
            type       : 'call_accepted',
            fromUserId : userId,
            fromName   : recipient ? recipient.name : userId.slice(0, 6),
          }));
        }
        break;
      }

      case 'call_declined': {
        if (!room || !msg.targetUserId) return;
        const targetUser = room.users.get(msg.targetUserId);
        const recipient = room.users.get(userId);
        if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(JSON.stringify({
            type       : 'call_declined',
            fromUserId : userId,
            fromName   : recipient ? recipient.name : 'User',
            reason     : msg.reason || 'declined',
          }));
        }
        break;
      }

      case 'call_cancelled': {
        if (!room || !msg.targetUserId) return;
        const targetUser = room.users.get(msg.targetUserId);
        if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(JSON.stringify({
            type       : 'call_cancelled',
            fromUserId : userId,
          }));
        }
        break;
      }

      case 'call_ended': {
        if (!room) return;
        if (msg.targetUserId) {
          const targetUser = room.users.get(msg.targetUserId);
          if (targetUser && targetUser.ws && targetUser.ws.readyState === WebSocket.OPEN) {
            targetUser.ws.send(JSON.stringify({
              type       : 'call_ended',
              fromUserId : userId,
            }));
          }
        } else {
          broadcast(room, {
            type       : 'call_ended',
            fromUserId : userId,
          }, ws);
        }
        break;
      }

      case 'ai_3d_model': {
        if (!room) return;
        broadcast(room, {
          type       : 'ai_3d_model',
          shapeType  : msg.shapeType || 'extrude',
          dimensions : msg.dimensions || null,
          confidence : msg.confidence || null,
          label      : msg.label || null,
          points     : msg.points || [],
          strokes    : msg.strokes || null,
          strokeId   : msg.strokeId,
          userName   : room.users.get(userId)?.name || 'User',
        }, ws);
        break;
      }

      case 'ai_math_graph': {
        if (!room) return;
        broadcast(room, {
          type       : 'ai_math_graph',
          expression : msg.expression,
          latex      : msg.latex,
          xMin       : typeof msg.xMin === 'number' ? msg.xMin : undefined,
          xMax       : typeof msg.xMax === 'number' ? msg.xMax : undefined,
          userName   : room.users.get(userId)?.name || 'User',
        }, ws);
        break;
      }

      // ── Collaborative AI Workspace actions ──
      case 'ai_workspace_send': {
        if (!room) return;
        const prompt = (msg.prompt || '').trim();
        if (!prompt && !msg.attachment) return;

        // Prevent duplicate concurrent requests if already generating in this room
        if (room.aiWorkspace.isGenerating) {
          send({
            type: 'ai_workspace_status',
            status: 'busy',
            message: 'AI is currently responding to another message in this room.'
          });
          return;
        }

        const messageId = msg.messageId || generateId();
        // Prevent duplicate messages
        if (room.aiWorkspace.messages.some(m => m.id === messageId)) return;

        const user = room.users.get(userId);
        const userName = user ? user.name : userId.slice(0, 6);
        const userColor = user ? user.color : '#ffffff';

        const userMsg = {
          id: messageId,
          role: 'user',
          content: prompt,
          attachment: msg.attachment || null,
          userId: userId,
          userName: userName,
          userColor: userColor,
          timestamp: Date.now(),
        };

        room.aiWorkspace.messages.push(userMsg);

        const assistantMsgId = 'ai_' + generateId();
        const targetModel = msg.model || room.aiWorkspace.model || 'flash-lite';
        const targetMode = msg.mode || room.aiWorkspace.mode || 'chat';

        const assistantPlaceholder = {
          id: assistantMsgId,
          role: 'assistant',
          content: 'Thinking…',
          status: 'generating',
          model: targetModel,
          mode: targetMode,
          timestamp: Date.now(),
        };

        room.aiWorkspace.messages.push(assistantPlaceholder);
        room.aiWorkspace.isGenerating = true;
        room.aiWorkspace.mode = targetMode;
        room.aiWorkspace.model = targetModel;

        debounceSave(roomId);

        // Broadcast user message and generating status to all participants in this room
        broadcast(room, {
          type: 'ai_workspace_update',
          userMessage: userMsg,
          assistantMessage: assistantPlaceholder,
          isGenerating: true,
        });

        // Prepare context messages for the AI: include all previous completed user/assistant messages
        const contextMessages = room.aiWorkspace.messages
          .filter(m => m.id !== assistantMsgId && m.status !== 'generating')
          .map(m => ({
            role: m.role,
            content: m.content
          }));

        // The room may empty out (and be deleted) before the AI answers
        const aiRoom = room, aiRoomId = roomId;
        runAiGeneration({
          messages: contextMessages,
          prompt: prompt,
          model: targetModel,
          mode: targetMode,
          apiKey: msg.apiKey || null
        }).then(aiResult => {
          const finalAssistantMsg = aiRoom.aiWorkspace.messages.find(m => m.id === assistantMsgId);
          if (finalAssistantMsg) {
            finalAssistantMsg.content = aiResult.text;
            finalAssistantMsg.status = 'completed';
            finalAssistantMsg.model = aiResult.model || targetModel;
          }
          aiRoom.aiWorkspace.isGenerating = false;
          debounceSave(aiRoomId);

          broadcast(aiRoom, {
            type: 'ai_workspace_response',
            assistantMessage: finalAssistantMsg || {
              id: assistantMsgId,
              role: 'assistant',
              content: aiResult.text,
              status: 'completed',
              model: aiResult.model || targetModel,
              mode: targetMode,
              timestamp: Date.now(),
            },
            isGenerating: false,
          });
        }).catch(err => {
          console.warn(`[ai_workspace] Error generating response:`, err.message);
          const fallbackText = generateIntelligentResponse(prompt, targetMode);
          const finalAssistantMsg = aiRoom.aiWorkspace.messages.find(m => m.id === assistantMsgId);
          if (finalAssistantMsg) {
            finalAssistantMsg.content = fallbackText;
            finalAssistantMsg.status = 'completed';
          }
          aiRoom.aiWorkspace.isGenerating = false;
          debounceSave(aiRoomId);

          broadcast(aiRoom, {
            type: 'ai_workspace_response',
            assistantMessage: finalAssistantMsg || {
              id: assistantMsgId,
              role: 'assistant',
              content: fallbackText,
              status: 'completed',
              model: targetModel,
              mode: targetMode,
              timestamp: Date.now(),
            },
            isGenerating: false,
          });
        });

        break;
      }

      case 'ai_workspace_regenerate': {
        if (!room || room.aiWorkspace.isGenerating) return;
        const lastUserMsg = [...room.aiWorkspace.messages].reverse().find(m => m.role === 'user');
        if (!lastUserMsg) return;

        const assistantMsgId = 'ai_' + generateId();
        const targetModel = room.aiWorkspace.model || 'flash-lite';
        const targetMode = room.aiWorkspace.mode || 'chat';

        const assistantPlaceholder = {
          id: assistantMsgId,
          role: 'assistant',
          content: 'Thinking…',
          status: 'generating',
          model: targetModel,
          mode: targetMode,
          timestamp: Date.now(),
        };

        room.aiWorkspace.messages.push(assistantPlaceholder);
        room.aiWorkspace.isGenerating = true;
        debounceSave(roomId);

        broadcast(room, {
          type: 'ai_workspace_update',
          userMessage: null,
          assistantMessage: assistantPlaceholder,
          isGenerating: true,
        });

        const contextMessages = room.aiWorkspace.messages
          .filter(m => m.id !== assistantMsgId && m.status !== 'generating')
          .map(m => ({ role: m.role, content: m.content }));

        // The room may empty out (and be deleted) before the AI answers
        const aiRoom = room, aiRoomId = roomId;
        runAiGeneration({
          messages: contextMessages,
          prompt: lastUserMsg.content,
          model: targetModel,
          mode: targetMode
        }).then(aiResult => {
          const finalAssistantMsg = aiRoom.aiWorkspace.messages.find(m => m.id === assistantMsgId);
          if (finalAssistantMsg) {
            finalAssistantMsg.content = aiResult.text;
            finalAssistantMsg.status = 'completed';
            finalAssistantMsg.model = aiResult.model || targetModel;
          }
          aiRoom.aiWorkspace.isGenerating = false;
          debounceSave(aiRoomId);

          broadcast(aiRoom, {
            type: 'ai_workspace_response',
            assistantMessage: finalAssistantMsg,
            isGenerating: false,
          });
        }).catch(() => {
          const fallbackText = generateIntelligentResponse(lastUserMsg.content, targetMode);
          const finalAssistantMsg = aiRoom.aiWorkspace.messages.find(m => m.id === assistantMsgId);
          if (finalAssistantMsg) {
            finalAssistantMsg.content = fallbackText;
            finalAssistantMsg.status = 'completed';
          }
          aiRoom.aiWorkspace.isGenerating = false;
          debounceSave(aiRoomId);

          broadcast(aiRoom, {
            type: 'ai_workspace_response',
            assistantMessage: finalAssistantMsg,
            isGenerating: false,
          });
        });
        break;
      }

      case 'ai_workspace_clear': {
        // "New chat": keep the current conversation in the room's history, then start fresh
        if (!room) return;
        if (room.aiWorkspace.isGenerating) {
          send({ type: 'ai_workspace_status', status: 'busy', message: 'Wait for the AI to finish answering, then start a new chat.' });
          return;
        }
        const user = room.users.get(userId);
        const userName = user ? user.name : 'User';
        archiveAiChat(room);
        room.aiWorkspace.messages = [];
        room.aiWorkspace.isGenerating = false;
        debounceSave(roomId);
        broadcast(room, {
          type: 'ai_workspace_clear',
          userId,
          userName,
          history: room.aiWorkspace.history,
        });
        break;
      }

      case 'ai_workspace_open': {
        // Reopen a chat from the room's history; the current one goes into history
        if (!room) return;
        if (room.aiWorkspace.isGenerating) {
          send({ type: 'ai_workspace_status', status: 'busy', message: 'Wait for the AI to finish answering, then open another chat.' });
          return;
        }
        const history = room.aiWorkspace.history || [];
        const idx = history.findIndex(h => h.id === msg.id);
        if (idx === -1) return;
        const [entry] = history.splice(idx, 1);
        room.aiWorkspace.history = history;
        archiveAiChat(room);
        room.aiWorkspace.messages = entry.messages || [];
        debounceSave(roomId);
        broadcast(room, {
          type: 'ai_workspace_open',
          userId,
          messages: room.aiWorkspace.messages,
          history: room.aiWorkspace.history,
        });
        break;
      }

      case 'ai_workspace_mode': {
        if (!room) return;
        const mode = msg.mode === 'task' ? 'task' : 'chat';
        room.aiWorkspace.mode = mode;
        debounceSave(roomId);
        broadcast(room, {
          type: 'ai_workspace_mode',
          mode,
          userId,
        }, ws);
        break;
      }

      case 'ai_workspace_model': {
        if (!room) return;
        const model = msg.model || 'flash-lite';
        room.aiWorkspace.model = model;
        debounceSave(roomId);
        broadcast(room, {
          type: 'ai_workspace_model',
          model,
          userId,
        }, ws);
        break;
      }

      default:
        console.warn('Unknown message type:', msg.type);
    }
  });

  ws.on('close', leave);
  ws.on('error', (err) => { console.error('ws error', err); leave(); });
});

// ─── Utilities ────────────────────────────────────────────────────────────────
function generateId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function randomColor() {
  const colors = [
    '#ffffff', '#f5f5f5', '#e5e5e5', '#d4d4d4', '#cccccc',
    '#b5b5b5', '#a3a3a3', '#888888', '#737373', '#525252',
  ];
  return colors[Math.floor(Math.random() * colors.length)];
}

// ─── Start Servers (HTTP + HTTPS for Mobile Camera & Mic) ─────────────────────
(async () => {
  const sslCert = await getOrCreateSslCert();
  if (sslCert) {
    try {
      httpsServer = https.createServer({ key: sslCert.key, cert: sslCert.cert }, handleHttpRequest);
      httpsServer.on('error', (err) => {
        console.warn('⚠️ HTTPS server could not bind or listen:', err.message);
      });
      httpsServer.on('upgrade', handleUpgrade);
      httpsServer.listen(HTTPS_PORT, () => {
        console.log(`🔒 HTTPS Server running at https://localhost:${HTTPS_PORT}`);
      });
    } catch (e) {
      console.warn('⚠️ Could not start HTTPS server:', e.message);
    }
  }

  httpServer.listen(PORT, () => {
    const lanIps = getLanIps();
    console.log(`\n==================================================================`);
    console.log(`✅ Collaborative Whiteboard & Video Call Server Online!`);
    if (!((process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) ||
          (process.env.METERED_API_KEY && process.env.METERED_DOMAIN) ||
          (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) ||
          process.env.ICE_SERVERS_JSON)) {
      console.warn('⚠️  No TURN relay configured: video calls may only connect on the same network.');
      console.warn('   Set CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN (free) to fix this.');
    }
    console.log(`💻 Desktop / Laptop:`);
    console.log(`   HTTP:   http://localhost:${PORT}`);
    if (httpsServer) console.log(`   HTTPS:  https://localhost:${HTTPS_PORT}`);
    if (lanIps.length > 0) {
      console.log(`\n📱 Mobile Phones & LAN Devices (Microphone & Camera require HTTPS):`);
      for (const ip of lanIps) {
        if (httpsServer) console.log(`   👉 https://${ip}:${HTTPS_PORT}`);
        console.log(`      http://${ip}:${PORT}`);
      }
    }
    console.log(`==================================================================\n`);
  });
})();
