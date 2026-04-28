Build a full-stack Discord Storage App with the following structure and behavior.

---

## OVERVIEW
A personal cloud storage system that uses Discord as a file storage backend. Files are split into 25MB chunks, each uploaded as a Discord message attachment in a private server channel. Metadata (fileId, filename, chunk message IDs, size, mimetype, uploadedAt) is stored in MongoDB. A Next.js frontend lets the user upload, browse, download, and delete files.

---

## TECH STACK
- **Bot + API**: Node.js, discord.js v14, Express.js, Mongoose, multer, uuid, axios, p-retry, p-limit
- **Frontend**: Next.js 14 (App Router), Tailwind CSS, shadcn/ui, sonner

---

## PART 1 — DISCORD BOT (bot/index.js)

- Use discord.js v14
- The bot only needs to be online (no slash commands needed)
- Logs in using DISCORD_BOT_TOKEN from .env
- Export the `client` so the Express server can reuse it to send/delete messages

---

## PART 2 — EXPRESS API SERVER (server/index.js)

### ENV vars needed:
DISCORD_BOT_TOKEN=
DISCORD_CHANNEL_ID=
MONGODB_URI=
PORT=4000
FRONTEND_URL=http://localhost:3000
MAX_FILE_SIZE_MB=500
CHUNK_SIZE_MB=25
DISCORD_CONCURRENCY=2

### MongoDB Schema (models/File.js):
```js
{
  fileId: { type: String, unique: true, index: true },
  userId: { type: String, default: 'default' },   // Phase 2 auth hook
  originalName: String,
  mimeType: String,
  totalSize: Number,
  totalChunks: Number,
  chunkMessageIds: [String],
  status: {
    type: String,
    enum: ['pending', 'complete', 'failed'],
    default: 'pending'
  },
  uploadedAt: { type: Date, default: Date.now }
}
```

Add indexes: `fileId` (unique), `status`, `userId`

---

### STREAMING CHUNKED UPLOAD — POST /api/upload

**Do NOT use multer memory storage for the full file.**

Instead:
- Use multer with `disk` storage, write to temp dir `/tmp/discord-vault/`
- After file lands on disk, open a `fs.createReadStream` and read in 25MB chunks
- For each chunk:
  - Read exactly `CHUNK_SIZE_MB` bytes into a Buffer
  - Send to Discord via `channel.send({ files: [{ attachment: chunkBuffer, name: \`${fileId}_chunk_${i}\` }] })`
  - Wrap each Discord send in `p-retry` with 3 retries and exponential backoff
  - Use `p-limit` with concurrency = `DISCORD_CONCURRENCY` to avoid rate limiting
  - Collect returned message IDs in order
- Save MongoDB record with `status: 'pending'` BEFORE uploading chunks
- After all chunks succeed, update status to `'complete'`
- If any chunk fails after retries, update status to `'failed'`, attempt to delete already-uploaded chunk messages (best effort), return 500
- Delete temp file in a `finally` block (always, success or failure)
- Enforce `MAX_FILE_SIZE_MB` limit — reject early before writing to disk
- Set per-request timeout of 10 minutes for large files
- Return `{ fileId, originalName, totalSize, totalChunks }`

**Startup cleanup job**: On server start, query MongoDB for all records with `status: 'pending'` or `'failed'` older than 1 hour. For each, attempt to delete any Discord messages in `chunkMessageIds`, then delete the MongoDB record.

---

### GET /api/files

- Return only `status: 'complete'` records
- Fields: `fileId, originalName, mimeType, totalSize, totalChunks, uploadedAt, userId`
- Sort by `uploadedAt` descending

---

### STREAMING DOWNLOAD — GET /api/download/:fileId

**Do NOT buffer the whole file in memory.**

Instead:
- Fetch metadata from MongoDB (must be `status: 'complete'`)
- Set response headers: `Content-Disposition`, `Content-Type`, `Content-Length` (totalSize)
- For each chunk message ID **in order**:
  - Fetch message from Discord: `channel.messages.fetch(messageId)` with 5s timeout
  - Get the attachment URL (always re-fetch — never cache Discord CDN URLs, they expire)
  - Use `axios.get(url, { responseType: 'stream', timeout: 30000 })`
  - Pipe chunk stream directly into Express response using `await pipeline(chunkStream, res, { end: false })`
  - Do NOT move to next chunk until current chunk finishes piping
- After all chunks piped, call `res.end()`
- Wrap chunk fetches in `p-retry` with 3 retries
- If any chunk fails mid-stream, destroy the response and log the error server-side

---

### DELETE — DELETE /api/files/:fileId

- Fetch metadata from MongoDB
- For each `chunkMessageId`:
  - Fetch message then call `message.delete()`
  - Wrap in `p-retry` with 3 retries
  - Use `p-limit` with concurrency 2
  - If message already deleted (Discord 404), skip silently
- Delete MongoDB record
- Return `{ success: true }`

---

### GENERAL SERVER HARDENING

- Add `express-async-errors` so unhandled promise rejections in routes return 500 instead of crashing
- Add a global error handler middleware as the last `app.use()`
- Add request timeout middleware: requests over 15 minutes get terminated with 503
- Add `helmet` for basic HTTP security headers
- Add `cors` configured to only allow `FRONTEND_URL` origin
- All API errors return consistent shape: `{ error: string, code: string }`
- Log errors with: route, fileId, error message, stack
- MongoDB: connection pooling via Mongoose defaults, retry on startup with backoff

---

## PART 3 — NEXT.JS FRONTEND

---

### DESIGN DIRECTION — "VOID VAULT"

Brutally minimal dark UI. The kind of interface that feels built for one person and doesn't explain itself. Not a SaaS product. Not a dashboard template. A personal tool that happens to look extraordinary.

The signature element: Discord SVG icons floating freely across the entire viewport background — not on rails, not in a grid, not following paths. Each one drifts with its own velocity, rotation speed, and opacity, governed by Brownian motion (random velocity drift, soft boundary bounce). They feel like particles in space — genuinely chaotic and alive.

---

### COLORS (CSS variables in globals.css):
```css
:root {
  --bg: #05050a;
  --surface: #0d0d14;
  --surface-hover: #13131e;
  --border: rgba(255,255,255,0.06);
  --accent: #5865F2;
  --accent-dim: rgba(88,101,242,0.15);
  --accent-glow: rgba(88,101,242,0.4);
  --text-primary: #e8e8f0;
  --text-muted: #4a4a6a;
  --text-dim: #2a2a3a;
  --success: #23d18b;
  --danger: #f04747;
  --warning: #faa61a;
}
```

---

### TYPOGRAPHY

- Headings / wordmark: `Instrument Serif` (Google Fonts) — italic, elegant, unexpected
- UI / body / all data: `DM Mono` (Google Fonts) — monospaced, clinical
- App name "VAULT": `Instrument Serif` italic, ~28px, accent color

Add to `layout.tsx`:
```html
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=DM+Mono:ital,wght@0,300;0,400;0,500;1,300&display=swap" rel="stylesheet" />
```

---

### FLOATING DISCORD ICONS COMPONENT — FloatingIcons.tsx

This is a `'use client'` component. It is the most important visual element of the app.

**Behavior:**
- Render 20 Discord SVG icon instances, positioned `fixed`, full viewport, `z-index: 0`, `pointer-events: none`
- Each icon has independent randomized state stored in a `useRef` array (NOT useState):
```ts
  {
    x: number,          // current x in px
    y: number,          // current y in px
    vx: number,         // velocity x (-0.3 to 0.3 px/frame)
    vy: number,         // velocity y (-0.3 to 0.3 py/frame)
    rotation: number,   // current rotation degrees
    rotationSpeed: number, // -0.05 to 0.05 deg/frame
    opacity: number,    // 0.018 to 0.055
    size: number,       // 24 to 72 px
    driftTimer: number  // frame counter for Brownian nudge
  }
```
- Animation loop via `requestAnimationFrame` stored in a `useRef`:
  - Every frame: add vx/vy to x/y, add rotationSpeed to rotation
  - Every 180 frames: nudge vx/vy by a small random delta (±0.08), clamp to ±0.4
  - Soft boundary: if icon goes beyond viewport + 80px buffer, gently reverse and dampen velocity (`vx *= -0.6`)
  - Update DOM directly via element refs — do NOT use setState per frame
- Each icon div has a ref. Update `style.transform = \`translate(${x}px, ${y}px) rotate(${rotation}deg)\`` directly each frame
- `will-change: transform` on each icon div
- Cleanup: cancel animation frame on unmount

**Discord SVG** (inline, no external dependency):
```svg
<svg viewBox="0 0 127.14 96.36" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
  <path fill="currentColor" d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z"/>
</svg>
```

Icon color: `var(--accent)`. They are ghost-like — barely visible, floating like memory.

---

### GRAIN OVERLAY

Add a fixed full-viewport `<div>` with `z-index: 1`, `pointer-events: none`, using this CSS:
```css
.grain {
  position: fixed;
  inset: 0;
  z-index: 1;
  pointer-events: none;
  opacity: 0.032;
  background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noise'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noise)'/%3E%3C/svg%3E");
  background-repeat: repeat;
  background-size: 128px 128px;
}
```

---

### LAYOUT STRUCTURE
<body background: var(--bg)>
  <FloatingIcons />        // fixed, z-index 0
  <div class="grain" />    // fixed, z-index 1
  <main z-index: 2>
    <TopBar />
    <div class="content">
      <UploadZone />
      <FileGrid />
    </div>
  </main>
</body>
````

COMPONENTS
TopBar

Full width, sticky, backdrop-filter: blur(20px), background: rgba(5,5,10,0.85), border-bottom: 1px solid var(--border)
Left: "VAULT" in Instrument Serif italic, var(--accent) color
Right: file count e.g. 12 objects in DM Mono muted + manual refresh icon button (rotates 360° on click with CSS transition)
Height: 56px, padding horizontal 32px

UploadZone

Max-width 560px, centered, margin: 0 auto 48px
border: 1px dashed rgba(88,101,242,0.2), border-radius: 16px, padding 40px
Hover: border → rgba(88,101,242,0.5), box-shadow: 0 0 24px var(--accent-glow) subtle
Drag-over state: background: var(--accent-dim), border → var(--accent)
Content (centered column):

Discord icon 28px in accent color
"drop files here" — DM Mono 14px, var(--text-muted)
"or click to browse" — DM Mono 11px, var(--text-dim)


Upload in progress — below the text area:

Filename truncated (max 32 chars) left-aligned, percentage right-aligned, both DM Mono 11px muted
Progress bar: 3px height, border-radius: 99px, background var(--border), fill var(--accent) with shimmer sweep animation
On success: fill → var(--success), fades out after 1200ms
On error: fill → var(--danger)



FileGrid

CSS grid: repeat(auto-fill, minmax(280px, 1fr)), gap 12px
Staggered mount animation: each card fades in with animation-delay: calc(${index} * 50ms)

FileCard

background: var(--surface), border: 1px solid var(--border), border-radius: 12px, padding 16px
Hover: background: var(--surface-hover), border → rgba(255,255,255,0.1)
Top row: file type icon (lucide-react, 18px, muted) + filename (DM Mono 13px, primary, truncated with ellipsis)
Bottom row: size · chunks · date all in DM Mono 10px var(--text-muted), separated by ·
Actions: two icon buttons bottom-right

Download: ArrowDown icon, hover → var(--accent)
Delete: Trash2 icon, hover → var(--danger)


Transition: all 0.15s ease

File type icon mapping (lucide-react):
tsconst iconMap: Record<string, LucideIcon> = {
  'image/':       ImageIcon,
  'video/':       Video,
  'audio/':       Music,
  'application/pdf': FileText,
  'application/zip': Archive,
  'application/x-rar': Archive,
  'text/':        Code,
  'application/json': Code,
}
// default: File icon
Delete confirmation (shadcn AlertDialog)

Dark themed to match
Title: "delete file?" — lowercase, Instrument Serif italic
Description: "this will permanently remove all chunks from discord and cannot be undone." — DM Mono small muted

Empty state (shown when file list is empty)

Centered, takes remaining viewport height
Discord icon 72px, var(--text-dim) color
"nothing here yet" — Instrument Serif italic 24px, var(--text-muted)
"upload a file to get started" — DM Mono 12px, var(--text-dim)

Loading skeleton

Same card shape as FileCard
Background: var(--surface), inner shimmer blocks using:

css  background: linear-gradient(90deg, var(--surface) 25%, var(--surface-hover) 50%, var(--surface) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
Toasts (sonner)

Dark theme: theme="dark"
Position: bottom-right
Success messages: green
Error messages: red


GLOBAL ANIMATIONS (globals.css)
css@keyframes fadeInUp {
  from { opacity: 0; transform: translateY(10px); }
  to   { opacity: 1; transform: translateY(0); }
}

@keyframes shimmer {
  from { background-position: 200% 0; }
  to   { background-position: -200% 0; }
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

@keyframes pulseGlow {
  0%, 100% { box-shadow: 0 0 0 0 var(--accent-glow); }
  50%       { box-shadow: 0 0 20px 4px var(--accent-glow); }
}

PHASE 2 HOOKS (scaffold only — no implementation)

hooks/useAuth.ts: stub returning { user: null, login: () => {}, logout: () => {} }
/login page: same FloatingIcons background, centered "VAULT" wordmark, "authentication coming soon" in DM Mono muted below it, same grain overlay
Pass userId: 'default' in all upload request bodies


API INTEGRATION

All calls to process.env.NEXT_PUBLIC_API_URL (default http://localhost:4000)
Upload: axios.post('/api/upload', formData, { onUploadProgress: e => setProgress(Math.round(e.loaded * 100 / e.total)) })
File list: axios.get('/api/files') — triggered on mount + manual refresh button click
Download: window.location.href = \APIURL/api/download/{API_URL}/api/download/
APIU​RL/api/download/{fileId}\``

Delete: axios.delete(\/api/files/${fileId}`)`


PROJECT SETUP
Root package.json scripts:
json{
  "scripts": {
    "start:bot": "node bot/index.js",
    "start:server": "node server/index.js",
    "start:frontend": "cd frontend && next start",
    "dev": "concurrently \"nodemon bot/index.js\" \"nodemon server/index.js\" \"cd frontend && next dev\"",
    "dev:server": "nodemon server/index.js",
    "dev:bot": "nodemon bot/index.js"
  }
}
README.md must include:

Prerequisites: Node 18+, MongoDB, Discord account
Step-by-step: create Discord bot, enable Message Content + Server Members intents, invite bot with Send Messages + Manage Messages + Attach Files permissions
How to get Channel ID (Developer Mode → right-click channel)
All env vars listed and explained
How to run in dev (all three parts) and production
Known limits:

Discord CDN URLs expire — always re-fetch via message ID, never cache URLs
Max file size is configurable via MAX_FILE_SIZE_MB
Discord may rate-limit on very large files with many chunks


Phase 2 roadmap section (auth, encryption, multi-user)


CRITICAL IMPLEMENTATION NOTES

Discord CDN URL expiry: Never store or cache attachment URLs. Always re-fetch via channel.messages.fetch(messageId) at download time to get a fresh URL.
Chunk order: chunkMessageIds is an ordered array. On download, iterate strictly by index. Never parallelize chunk downloads.
Temp file cleanup: Always in a finally block. Never leave temp files behind.
Memory: No full-file buffering anywhere. Chunk reading is stream-based. Download pipes directly to response.
p-limit concurrency: Never more than 2 parallel Discord API calls. Discord will rate-limit aggressively.
FloatingIcons performance: Use useRef + direct DOM style mutations for the animation loop. Never useState inside requestAnimationFrame. Each icon div must have will-change: transform.
Error shape: All API errors return { error: string, code: string }. Frontend must handle this shape consistently.
Status filtering: File list always filters for status: 'complete' only. Pending/failed files are invisible to the user.


---

That's the complete prompt — backend hardening + production streaming + the full "Void Vault" aesthetic with freely drifting Discord icons, grain overlay, Instrument Serif + DM Mono typography, and all the Phase 2 hooks scaffolded in. Paste it directly into Claude Code and it should build the whole thing end to end.