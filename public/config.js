// ─── WebSocket Backend Configuration ───────────────────────────────────────
// When running locally, leave this empty to connect to the current host.
// When deployed on Vercel, this points to your Railway WebSocket backend.

window.WS_BACKEND_URL = 'wss://collabspace-server-l52o.onrender.com';

// ─── Usage counting (Umami Cloud) ───────────────────────────────────────────
// The Website ID from cloud.umami.is (Settings > Websites). It's public by
// design; leave empty to turn Umami off.
window.UMAMI_WEBSITE_ID = 'd6a8e299-cb06-48a9-9c46-df7d0927f3e3';
