# VOID VAULT

Personal cloud storage using Discord as a file storage backend with dual-layer AES-256-GCM encryption and JWT-based multi-user auth.

Files are client-encrypted in the browser, then server-encrypted on upload, split into 8MB chunks, and uploaded as Discord message attachments. Metadata is stored in MongoDB. A Next.js frontend provides upload, browse, download, delete, rename, and shareable link functionality.

## Prerequisites

- Node.js 18+
- MongoDB (local or Atlas)
- Discord account with a server you control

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

## Environment Variables

Create a `.env` file in the project root (see `.env.example`):

| Variable | Description |
|---|---|
| `DISCORD_BOT_TOKEN` | Bot token from Developer Portal |
| `DISCORD_CHANNEL_ID` | Channel ID where chunks are stored |
| `MONGODB_URI` | MongoDB connection string |
| `PORT` | API server port (default: 4000) |
| `FRONTEND_URL` | Frontend origin for CORS (default: http://localhost:3000) |
| `CHUNK_SIZE_MB` | Chunk size in MB (default: 25, use 8 for bots without Nitro) |
| `DISCORD_CONCURRENCY` | Parallel Discord API calls (default: 2) |
| `JWT_ACCESS_SECRET` | Min 64 char random string for access tokens |
| `JWT_REFRESH_SECRET` | Different min 64 char random string for refresh tokens |
| `JWT_ACCESS_EXPIRES` | Access token lifetime (default: 15m) |
| `JWT_REFRESH_EXPIRES` | Refresh token lifetime (default: 7d) |
| `SERVER_ENCRYPTION_KEY` | Exactly 64 hex chars (32 bytes) for server-side AES-256-GCM |

### Generating secrets

```bash
# JWT secrets (64+ random chars)
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"

# Server encryption key (exactly 32 bytes / 64 hex chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The frontend uses `NEXT_PUBLIC_API_URL` in `frontend/.env.local` (default: http://localhost:4000).

## Authentication

- **Register** → **Login** flow. Tokens are never issued on registration.
- **Access tokens** (JWT, 15m expiry) are stored in memory only — never localStorage.
- **Refresh tokens** (random 64-byte hex, 7d expiry) are stored as httpOnly secure cookies with SHA-256 hashing in MongoDB.
- **Refresh rotation**: every refresh issues a new token and invalidates the old one.
- **Silent refresh**: on page load, the frontend calls `/api/auth/refresh` to restore the session.
- All file routes are protected — users can only access their own files.

## Encryption Architecture

Two independent encryption layers protect stored files:

1. **Client-side (browser)**: AES-256-GCM with a key derived from the user's password + userId via PBKDF2 (310,000 iterations, SHA-256). The password never leaves the browser after login.

2. **Server-side (Node.js)**: AES-256-GCM with `SERVER_ENCRYPTION_KEY` from env. Each chunk is encrypted before upload to Discord.

On download, the server decrypts its layer, then the browser decrypts the client layer. Even if Discord chunks are compromised, they are server-encrypted. Even if the server is compromised, chunks are also client-encrypted.

**Existing Phase 1 files** (uploaded before encryption was added) have `isEncrypted: false` and download normally without decryption.

## Shareable Links

- Share links are public, 24-hour expiry, revocable
- Server-side decryption is applied for shared downloads
- Client-side decryption is NOT available for public links (no user password)
- Encrypted files show a notice: "encrypted file — sign in to VAULT to decrypt"
- Download count is tracked per share link

## Running in Development

```bash
# Install dependencies
npm install
cd frontend && npm install && cd ..

# Start all three services (bot + API + frontend)
npm run dev

# Or run individually:
npm run dev:bot
npm run dev:server
cd frontend && npm run dev
```

- Frontend: http://localhost:3000
- API: http://localhost:4000

## Production

```bash
npm run start:bot &
npm run start:server &
npm run start:frontend
```

## Known Limits

- **Discord CDN URL expiry**: Attachment URLs expire. The app always re-fetches via message ID at download time — never caches URLs.
- **Rate limiting**: Discord may rate-limit uploads with many chunks. The app uses `p-limit` with configurable concurrency and `p-retry` with exponential backoff.
- **Chunk order**: Downloads stream chunks strictly in order — never parallelized.
- **Bot upload limit**: Discord bots without Nitro have an 8MB upload limit per message. Set `CHUNK_SIZE_MB=8`.
