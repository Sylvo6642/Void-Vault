This is Phase 2 of the VAULT discord storage app. Phase 1 is already built. Do NOT rebuild Phase 1.
Extend it in-place following the exact patterns already established.

---

## PHASE 2 OVERVIEW

Add the following to the existing VAULT app:
1. **JWT-based multi-user auth** (register + login + protected routes, access + refresh tokens)
2. **AES-256-GCM dual-layer encryption** (client-side + server-side)
3. **Dark/light mode toggle** (dark = existing Void Vault aesthetic, light = warm off-white)
4. **File rename** (on upload and after upload)
5. **Shareable download links** (public, 24hr expiry, revocable)

All Phase 1 functionality must continue to work.

---

## PART 1 — AUTH

### New ENV vars:
JWT_ACCESS_SECRET=        # min 64 char random string
JWT_REFRESH_SECRET=       # different min 64 char random string
JWT_ACCESS_EXPIRES=15m    # short-lived access token
JWT_REFRESH_EXPIRES=7d    # long-lived refresh token

### New MongoDB Schema — models/User.js:
```js
{
  userId: { type: String, unique: true, index: true },   // UUID v4
  email: { type: String, unique: true, index: true, lowercase: true, trim: true },
  username: { type: String, unique: true, index: true, trim: true },
  passwordHash: String,     // bcrypt, 12 rounds
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  createdAt: { type: Date, default: Date.now },
  lastLoginAt: Date
}
```

### New MongoDB Schema — models/RefreshToken.js:
```js
{
  token: { type: String, unique: true, index: true },   // hashed with SHA-256 before storing
  userId: { type: String, index: true },
  expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },  // MongoDB TTL auto-cleanup
  createdAt: { type: Date, default: Date.now }
}
```

### Auth Routes — server/routes/auth.js:

**POST /api/auth/register**
- Body: `{ email, username, password }`
- Validate: email format, username 3–20 chars alphanumeric+underscore, password min 8 chars
- Check email AND username uniqueness — return specific error for each conflict
- Hash password with bcrypt (12 rounds)
- Generate UUID for userId
- Save User
- Return: `{ userId, email, username }` — do NOT issue tokens on register, require explicit login

**POST /api/auth/login**
- Body: `{ identifier, password }` where `identifier` is email OR username
- Look up user by email first, then username if not found
- Verify password with bcrypt
- Update `lastLoginAt`
- Issue access token (JWT, 15m, signed with JWT_ACCESS_SECRET, payload: `{ userId, username, role }`)
- Issue refresh token (random 64-byte hex string)
- Hash refresh token with SHA-256, store in RefreshToken collection with userId + expiry
- Set refresh token as `httpOnly, secure, sameSite: 'strict'` cookie named `vault_refresh`
- Return: `{ accessToken, user: { userId, email, username, role } }`

**POST /api/auth/refresh**
- Read `vault_refresh` cookie
- Hash incoming token with SHA-256, look up in RefreshToken collection
- Verify not expired
- Issue new access token
- Rotate refresh token: delete old record, issue new refresh token, set new cookie
- Return: `{ accessToken }`

**POST /api/auth/logout**
- Read `vault_refresh` cookie
- Delete matching RefreshToken record from DB
- Clear the `vault_refresh` cookie
- Return: `{ success: true }`

**GET /api/auth/me**
- Protected route (requires valid access token)
- Return: `{ userId, email, username, role }`

### Auth Middleware — server/middleware/auth.js:
- Extract Bearer token from `Authorization` header
- Verify with JWT_ACCESS_SECRET
- If expired (TokenExpiredError): return `401 { error: 'TOKEN_EXPIRED', code: 'TOKEN_EXPIRED' }`
- If invalid: return `401 { error: 'UNAUTHORIZED', code: 'UNAUTHORIZED' }`
- Attach `req.user = { userId, username, role }` on success

### Protect all existing file routes:
- Apply auth middleware to: `POST /api/upload`, `GET /api/files`, `GET /api/download/:fileId`, `DELETE /api/files/:fileId`
- Shareable link download route (`GET /api/share/:shareToken`) is PUBLIC — no auth middleware

### Update File model:
- `userId` field already exists from Phase 1 scaffold — now enforced (required: true)
- All file queries must filter by `req.user.userId` — users can only see and access their own files

---

## PART 2 — ENCRYPTION (AES-256-GCM, DUAL LAYER)

### Strategy:
Files are encrypted twice:
1. **Client-side** (browser, before upload): user's password-derived key
2. **Server-side** (Node.js, before sending to Discord): server encryption key from env

On download, decryption happens in reverse: server decrypts first, then client decrypts in browser.

This means even if Discord chunks are compromised, they are server-encrypted. Even if the server is compromised, chunks are also client-encrypted.

### New ENV var:
SERVER_ENCRYPTION_KEY=    # exactly 64 hex chars (32 bytes) — generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

### Client-side encryption — frontend/lib/crypto.ts:
```ts
// Derive a 256-bit key from user's password + userId as salt using PBKDF2
async function deriveKey(password: string, userId: string): Promise<CryptoKey>

// Encrypt a File/Blob, returns: { encryptedBuffer: ArrayBuffer, iv: Uint8Array }
async function clientEncrypt(file: File, key: CryptoKey): Promise<{ encryptedBuffer: ArrayBuffer, iv: Uint8Array }>

// Decrypt an ArrayBuffer, returns decrypted ArrayBuffer
async function clientDecrypt(encryptedBuffer: ArrayBuffer, key: CryptoKey, iv: Uint8Array): Promise<ArrayBuffer>
```

Implementation details:
- Use Web Crypto API (`window.crypto.subtle`) — no external library
- Key derivation: `PBKDF2`, SHA-256, 310,000 iterations, salt = `userId` encoded as UTF-8
- Encryption: `AES-GCM`, 256-bit key, 12-byte random IV per file
- Prepend IV (12 bytes) to the encrypted buffer before sending — format: `[IV (12 bytes)][ciphertext]`
- On decrypt, slice first 12 bytes as IV, rest as ciphertext

### Server-side encryption — server/lib/crypto.js:
```js
// Encrypt a Buffer, returns Buffer with format: [IV (12 bytes)][authTag (16 bytes)][ciphertext]
function serverEncrypt(buffer) 

// Decrypt a Buffer, returns decrypted Buffer
function serverDecrypt(buffer)
```

Implementation:
- Use Node.js built-in `crypto` module — no external library
- Algorithm: `aes-256-gcm`
- Key: `Buffer.from(process.env.SERVER_ENCRYPTION_KEY, 'hex')`
- Random 12-byte IV per encryption
- Format: `[IV (12 bytes)][authTag (16 bytes)][ciphertext]`

### Upload flow with encryption:
1. Browser derives key from `password + userId` via PBKDF2
2. Browser encrypts file with AES-256-GCM → `clientEncryptedBuffer` (IV prepended)
3. Browser uploads `clientEncryptedBuffer` as the file payload (treat as opaque binary)
4. Server receives buffer, runs `serverEncrypt(buffer)` → `doubleEncryptedBuffer`
5. Server splits `doubleEncryptedBuffer` into 25MB chunks and sends to Discord
6. MongoDB stores: `{ ..., isEncrypted: true, mimeType: original mimetype }`

### Download flow with decryption:
1. Server fetches chunks from Discord, reassembles full `doubleEncryptedBuffer`
2. Server runs `serverDecrypt(doubleEncryptedBuffer)` → `clientEncryptedBuffer`
3. Server sends `clientEncryptedBuffer` to browser with header `X-Encryption: client` and `X-Original-MimeType: <mimetype>`
4. Browser receives encrypted ArrayBuffer
5. Browser derives same key (PBKDF2 with same password + userId)
6. Browser runs `clientDecrypt` → original file bytes
7. Browser constructs `Blob` with original mimetype and triggers download via object URL

### Password handling:
- User's plaintext password is NEVER sent to the server after login
- Store derived `CryptoKey` in memory (React context) for the session duration only
- On logout, clear the key from memory
- On page refresh, prompt user to re-enter password to restore key (show a subtle "re-authenticate to enable encryption" banner if key is missing)

### Update File model — add fields:
```js
isEncrypted: { type: Boolean, default: true },
originalMimeType: String    // store original before encryption
```

---

## PART 3 — FILE RENAME

### Backend:

**PATCH /api/files/:fileId/rename**
- Auth protected
- Body: `{ newName: string }`
- Validate: non-empty, max 255 chars, sanitize (trim, no path traversal chars)
- Verify file belongs to `req.user.userId`
- Update `originalName` in MongoDB
- Return: `{ fileId, originalName }`

### Frontend — two rename entry points:

**1. Rename on upload (UploadZone):**
- When a file is selected/dropped, show an editable input pre-filled with the filename (without extension)
- Extension is shown as non-editable suffix next to the input (e.g. `[video_name] .mp4`)
- User can edit name before clicking upload
- Final filename sent to server = `${editedName}.${extension}`

**2. Rename after upload (FileCard):**
- Clicking the filename text in FileCard switches it to an inline editable input
- On blur or Enter: call PATCH /api/files/:fileId/rename and update UI optimistically
- On Escape: cancel and revert
- Show subtle pencil icon on filename hover to hint it's editable

---

## PART 4 — SHAREABLE LINKS

### New MongoDB Schema — models/ShareLink.js:
```js
{
  shareId: { type: String, unique: true, index: true },  // UUID v4
  shareToken: { type: String, unique: true, index: true }, // 32-byte random hex — this is in the URL
  fileId: { type: String, index: true },
  userId: String,           // owner who created the link
  expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },  // MongoDB TTL, default 24hr from creation
  revokedAt: Date,          // set when revoked
  isRevoked: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  downloadCount: { type: Number, default: 0 }
}
```

### Routes:

**POST /api/files/:fileId/share**
- Auth protected
- Verify file belongs to req.user.userId
- Generate 32-byte random hex shareToken
- Create ShareLink with `expiresAt = now + 24 hours`
- Return: `{ shareToken, shareUrl: \`${FRONTEND_URL}/share/${shareToken}\`, expiresAt }`

**DELETE /api/files/:fileId/share**
- Auth protected
- Set `isRevoked: true`, `revokedAt: now` on all active ShareLinks for this fileId + userId
- Return: `{ success: true }`

**GET /api/share/:shareToken** (PUBLIC — no auth)
- Look up ShareLink by shareToken
- Check: not revoked, not expired
- Fetch file metadata (for filename, size, mimeType)
- Return file metadata only: `{ originalName, totalSize, originalMimeType, expiresAt }`
- Do NOT stream the file here — just metadata for the share page to display

**GET /api/share/:shareToken/download** (PUBLIC — no auth)
- Look up ShareLink, check valid + not revoked + not expired
- Increment `downloadCount`
- Fetch chunks from Discord, server-decrypt only
- Stream reassembled `clientEncryptedBuffer` to browser
- Set header `X-Encryption: client` and `X-Original-MimeType`
- NOTE: client-side decryption is NOT possible for public share links (no user password available)
- Therefore: for shared downloads, only server-layer encryption is removed. The file downloads as-is (still client-encrypted). Add a note in the UI: "file is end-to-end encrypted — open in VAULT to decrypt"
- Alternative simpler approach: if `isEncrypted: false` serve normally. If encrypted, show "encrypted file — sign in to decrypt"

**GET /api/files/:fileId/share/status** (auth protected)
- Return active share link info for a file: `{ hasActiveShare, shareToken, expiresAt, downloadCount }` or null

### Frontend — Share UI:

**FileCard additions:**
- Share icon button (lucide `Share2`) alongside download + delete
- On click: call POST /api/files/:fileId/share → show share URL in a modal
- Modal contains:
  - Full share URL in a monospaced input (read-only, click to copy)
  - Copy button with "copied!" feedback
  - Expiry time shown: `"expires in 24 hours"`
  - Revoke button (red, with confirmation)
  - Download count if link exists: `"downloaded 3 times"`
- If active share already exists, show existing link instead of generating new one

**Public share page — /share/[shareToken]/page.tsx:**
- Same FloatingIcons background + grain overlay (no auth required)
- Show: VAULT wordmark, filename, file size, file type icon, expiry countdown
- Big download button
- If file is encrypted: show lock icon + `"encrypted file — sign in to VAULT to decrypt"`
- If expired or revoked: show clean error state — `"this link is no longer valid"`

---

## PART 5 — DARK / LIGHT MODE

### CSS variables — add light mode theme to globals.css:
```css
[data-theme="light"] {
  --bg: #f5f0e8;
  --surface: #ede8dc;
  --surface-hover: #e4ddd0;
  --border: rgba(0,0,0,0.08);
  --accent: #5865F2;
  --accent-dim: rgba(88,101,242,0.1);
  --accent-glow: rgba(88,101,242,0.25);
  --text-primary: #1a1814;
  --text-muted: #6b6355;
  --text-dim: #b0a898;
  --success: #1a9e6b;
  --danger: #cc3333;
  --warning: #d4820a;
}
```

Dark mode remains default (`[data-theme="dark"]` or `:root`).

### ThemeProvider — frontend/context/ThemeContext.tsx:
- Store preference in `localStorage` key `vault_theme`
- Default: `'dark'`
- Apply `data-theme` attribute to `<html>` element
- Export `useTheme()` hook: `{ theme, toggleTheme }`

### Toggle button:
- Fixed position: `top: 16px, right: 16px`, `z-index: 10`
- Sun icon (light mode) / Moon icon (dark mode) — lucide-react
- 36px circle button, `background: var(--surface)`, `border: 1px solid var(--border)`
- Smooth icon swap with CSS opacity transition
- Floating icons opacity adjusts: dark = 0.018–0.055, light = 0.06–0.12 (slightly more visible on light bg)

---

## PART 6 — AUTH FRONTEND

### Token management — frontend/lib/auth.ts:
- Store access token in memory only (React context — NOT localStorage, NOT sessionStorage)
- Refresh token lives in httpOnly cookie (handled by browser automatically)
- On app load: call `POST /api/auth/refresh` silently to restore session
  - If refresh succeeds: restore access token in memory, fetch user info
  - If refresh fails (expired/missing): treat as logged out
- Set up axios interceptor:
  - On 401 TOKEN_EXPIRED: pause request, call refresh endpoint, retry original request with new token
  - On 401 UNAUTHORIZED or refresh failure: clear auth state, redirect to /login
- This is the industry standard silent refresh pattern

### AuthContext — frontend/context/AuthContext.tsx:
```ts
{
  user: { userId, email, username, role } | null,
  accessToken: string | null,
  cryptoKey: CryptoKey | null,       // derived from password, held in memory
  login: (identifier, password) => Promise<void>,
  logout: () => Promise<void>,
  isLoading: boolean
}
```

### Route protection:
- Wrap dashboard in auth check: if no user + not loading → redirect to /login
- Use Next.js middleware (`middleware.ts`) to protect `/` route — redirect to `/login` if no `vault_refresh` cookie present (cookie existence check only — actual verification happens server-side)

### Login / Register page — /login:

**Same Void Vault aesthetic:**
- FloatingIcons background + grain overlay
- Centered card, max-width 400px, `background: var(--surface)`, `border: 1px solid var(--border)`, `border-radius: 16px`, padding 40px
- VAULT wordmark above card
- Toggle between Login and Register with animated tab switch (no page navigation)

**Login form:**
- `identifier` field: placeholder `"email or username"` — `DM Mono`
- `password` field with show/hide toggle
- Submit button: full width, `background: var(--accent)`, `DM Mono`
- Below: `"no account? register"` link-style text to switch tab

**Register form:**
- `email`, `username`, `password`, `confirm password` fields
- Inline validation: email format, username rules (3–20 chars, alphanumeric + underscore), password strength indicator (weak/fair/strong based on length + complexity), password match check
- Submit creates account then auto-redirects to login tab with success toast

**After login:**
- Derive CryptoKey from password using PBKDF2 immediately (before navigating away)
- Store in AuthContext memory
- Navigate to `/`

**Session restore (page refresh):**
- If user refreshes page, access token is gone from memory
- Silent refresh restores the JWT session
- But CryptoKey is gone — show a subtle banner in the dashboard:
[lock icon] "session restored — enter password to enable decryption"  [input + confirm button]
- User enters password → re-derive CryptoKey → banner disappears
- Downloads are blocked (show tooltip "enter password to decrypt") until key is restored

---

## GENERAL NOTES

1. **Never break Phase 1 flows.** Upload, download, delete must all continue working.

2. **Encryption is always on.** There is no unencrypted upload path in Phase 2. All new uploads are double-encrypted.

3. **Existing Phase 1 files** (uploaded before Phase 2): `isEncrypted: false`. Handle gracefully — download them normally without decryption, show an unencrypted badge on the card.

4. **Password never leaves the browser.** PBKDF2 key derivation happens only in the browser. The server never sees the plaintext password after login bcrypt check.

5. **Refresh token rotation.** Every refresh issues a new refresh token and invalidates the old one. This limits the damage of a stolen refresh token.

6. **All new file queries** must include `userId: req.user.userId` filter. No user can access another user's files via the API.

7. **Share links bypass auth** but not server-side decryption. The server decrypts its layer for all share downloads.

8. **Dark/light mode** must apply to ALL pages: dashboard, login, share page. FloatingIcons opacity adjusts per theme.

9. **DM Mono + Instrument Serif** typography carries through all new pages and components.

10. **Axios interceptor** for silent token refresh must be set up once globally (in AuthContext or a top-level component) — not per-request.

11. **README.md** — update with:
    - New env vars
    - Auth flow explanation
    - Encryption architecture explanation (two layers, what each protects)
    - How to generate SERVER_ENCRYPTION_KEY
    - Share link behavior and expiry