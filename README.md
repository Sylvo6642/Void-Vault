# Void Vault

Personal cloud storage using Discord as a file storage backend with dual-layer AES-256-GCM encryption and JWT-based multi-user auth.

Files are client-encrypted in the browser, then server-encrypted on upload, split into 25MB chunks, and uploaded as Discord message attachments across up to 5 bots for parallel throughput. Metadata is stored in MongoDB. A Next.js frontend provides upload, browse, download, delete, rename, search, shareable links, a stats dashboard, and optional TOTP 2FA.

## Prerequisites

- Node.js 18+
- MongoDB (local or Atlas)
- Discord account with a server you control
- 1–5 Discord bots (more bots = higher upload throughput)

## Discord Bot Setup

1. Go to [Discord Developer Portal](https://discord.com/developers/applications)
2. Create a **New Application** → go to **Bot** tab → click **Reset Token** → copy the token
3. Under **Privileged Gateway Intents**, enable:
   - **Message Content Intent**
   - **Server Members Intent**
4. Go to **OAuth2 → URL Generator**:
   - Scopes: `bot`
   - Bot Permissions: `Send Messages`, `Manage Messages`, `Attach Files`
5. Open the generated URL and invite the bot to your server
6. **Get Channel ID**: In Discord, enable Developer Mode (Settings → Advanced → Developer Mode), then right-click the channel you want to use → **Copy Channel ID**
7. Repeat for each additional bot (up to 5 total)

## Environment Variables

Create a `.env` file in the project root (see `.env.example`):

| Variable | Description |
|---|---|
| `DISCORD_BOT_TOKEN` | Primary bot token (required) |
| `DISCORD_BOT_TOKEN_2` – `_5` | Additional bot tokens (optional) |
| `DISCORD_CHANNEL_ID` | Primary channel ID for chunk storage |
| `DISCORD_CHANNEL_ID_2` – `_5` | Dedicated channels per bot (optional, falls back to primary) |
| `DISCORD_AVATAR_CHANNEL_ID` | Channel used for user avatar storage |
| `MONGODB_URI` | MongoDB connection string |
| `PORT` | API server port (default: 4000) |
| `FRONTEND_URL` | Frontend origin for CORS (default: http://localhost:3000) |
| `CHUNK_SIZE_MB` | Chunk size in MB (default: 25 — free server limit) |
| `DISCORD_CONCURRENCY` | Parallel Discord API calls (default: 2) |
| `JWT_ACCESS_SECRET` | Min 64 char random string for access tokens |
| `JWT_REFRESH_SECRET` | Different min 64 char random string for refresh tokens |
| `JWT_ACCESS_EXPIRES` | Access token lifetime (default: 15m) |
| `JWT_REFRESH_EXPIRES` | Refresh token lifetime (default: 7d) |
| `SERVER_ENCRYPTION_KEY` | Exactly 64 hex chars (32 bytes) for server-side AES-256-GCM |
| `SHARE_PASSWORD_SECRET` | Min 64 char random string for password-protected share link tokens |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID (optional) |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret (optional) |
| `GOOGLE_CALLBACK_URL` | Google OAuth callback URL (default: http://localhost:4000/api/auth/google/callback) |

### Generating secrets

```bash
# JWT secrets and SHARE_PASSWORD_SECRET (64+ random chars)
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"

# Server encryption key (exactly 32 bytes / 64 hex chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The frontend uses `NEXT_PUBLIC_API_URL` in `frontend/.env.local` (default: http://localhost:4000).

## Multi-Bot Setup

Chunks are distributed across bots in round-robin order. Each bot uploads to its own dedicated channel, giving each bot an independent Discord rate limit bucket.

- With 1 bot and `DISCORD_CONCURRENCY=2`: 2 parallel chunk uploads
- With 5 bots and `DISCORD_CONCURRENCY=2`: effectively 10 parallel chunk uploads

Only `DISCORD_BOT_TOKEN` is required. Add `_2` through `_5` tokens and their corresponding channel IDs to scale throughput. Unused slots are silently skipped.

## Authentication

- **Register** → **Login** flow. Tokens are never issued on registration.
- **Access tokens** (JWT, 15m expiry) are stored in memory only — never localStorage.
- **Refresh tokens** (random 64-byte hex, 7d expiry) are stored as httpOnly secure cookies with SHA-256 hashing in MongoDB.
- **Refresh rotation**: every refresh issues a new token and invalidates the old one.
- **Silent refresh**: on page load, the frontend calls `/api/auth/refresh` to restore the session.
- **Google OAuth**: optional sign-in via Google if `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set.
- All file routes are protected — users can only access their own files.

## Encryption Architecture

Two independent encryption layers protect stored files:

1. **Client-side (browser)**: AES-256-GCM with a key derived from the user's password + userId via PBKDF2 (310,000 iterations, SHA-256). The password never leaves the browser after login.

2. **Server-side (Node.js)**: AES-256-GCM with `SERVER_ENCRYPTION_KEY` from env. Each chunk is encrypted before upload to Discord.

On download, the server decrypts its layer, then the browser decrypts the client layer. Even if Discord chunks are compromised, they are server-encrypted. Even if the server is compromised, chunks are also client-encrypted.

**Existing files** uploaded before encryption was added have `isEncrypted: false` and download normally without decryption.

## Shareable Links

- **Single-file shares**: public links with configurable expiry (1h / 6h / 24h / 7d), optional password protection, download count tracking, and per-link revocation.
- **Bulk shares**: share multiple files under one link with the same expiry and password options.
- Server-side decryption is applied for shared downloads.
- Client-side decryption is NOT available for public links (no user password).
- Encrypted files show a notice: "encrypted file — sign in to VAULT to decrypt".

## Running in Development

```bash
# Install dependencies
npm install
cd frontend && npm install && cd ..

# Start both services (API server + frontend)
npm run dev

# Or run individually:
npm run dev:server
cd frontend && npm run dev
```

- Frontend: http://localhost:3000
- API: http://localhost:4000

> The bot clients are started automatically by the API server — there is no separate bot process to run.

## Production

```bash
npm run start:server &
npm run start:frontend
```

## Project Structure

```
StoBot/
├── bot/
│   └── index.js              # Discord bot initialization
├── server/
│   ├── index.js              # Express server entry point
│   ├── middleware/
│   │   └── auth.js           # JWT validation middleware
│   ├── models/               # Mongoose schemas
│   │   ├── User.js
│   │   ├── File.js
│   │   ├── ShareLink.js
│   │   ├── BulkShareLink.js
│   │   └── RefreshToken.js
│   ├── routes/
│   │   ├── auth.js           # Register, login, OAuth, 2FA, avatar
│   │   └── stats.js          # Usage statistics
│   └── lib/                  # Crypto and utility helpers
└── frontend/                 # Next.js app
    └── src/
        ├── app/              # Pages and layouts
        ├── components/       # UI components
        ├── context/          # Auth and app state
        ├── hooks/            # Custom React hooks
        └── lib/              # Client-side utilities and crypto
```

## Known Limits

- **Discord file size**: Free servers cap attachments at **25MB per message** — this is the default `CHUNK_SIZE_MB`. Nitro Boost Level 2 raises it to 50MB, Level 3 to 100MB.
- **Discord CDN URL expiry**: Attachment URLs expire. The app always re-fetches via message ID at download time — never caches CDN URLs.
- **Rate limiting**: Discord may rate-limit uploads with many chunks. The app uses `p-limit` with configurable concurrency and `p-retry` with exponential backoff. Add more bots to increase effective throughput.
- **No official storage guarantee**: Discord does not officially support being used as a storage backend. Bots can be banned and content can be removed without notice.
