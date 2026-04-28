# VAULT — Phase 3

This is Phase 3 of the VAULT discord storage app. Phase 1 and Phase 2 are already built. Do NOT rebuild them. Extend in-place following the exact patterns already established.

---

## OVERVIEW

Add the following to the existing VAULT app:
1. **Dashboard enhancements** — stats bar, storage trend chart, file type breakdown chart
2. **Settings page** — account, security, storage, appearance, danger zone
3. **Profile picture** — avatar upload in settings, shadcn Avatar in TopBar with dropdown
4. **Password-protected share links** — recipients must enter a password to download
5. **Duplicate detection** — warn if same file is uploaded twice via hash comparison
6. **Bulk actions** — select multiple files, bulk delete / bulk share (1 share page listing all selected files with individual + download all buttons) / bulk download as ZIP
7. **Search bar** — fuzzy search across filenames only
8. **Google OAuth** — sign in / sign up with Google alongside existing email+password flow

All Phase 1 and Phase 2 functionality must continue to work. Use shadcn/ui components throughout. Follow the existing Void Vault aesthetic: `--bg: #05050a`, DM Mono for all UI text, Instrument Serif italic for section headings, `--accent: #5865F2`. Every new page uses the existing FloatingIcons background + grain overlay.

---

## PART 1 — BACKEND: NEW ENDPOINTS

### Stats

**GET /api/stats/overview**
Auth protected. Returns:
```json
{
  "totalFiles": 42,
  "totalStorageBytes": 4831838208,
  "activeShareLinks": 7,
  "uploadsThisMonth": 12
}
```
Four parallel MongoDB queries — `countDocuments`, `$sum totalSize`, count active non-expired non-revoked ShareLinks, count files with `uploadedAt >= start of current month`. All filtered by `req.user.userId`.

---

**GET /api/stats/uploads-over-time**
Auth protected. Query param: `?days=30` (default 30).
Returns: `[{ date: "2026-03-01", count: 4 }, ...]`
MongoDB `$group` aggregation on `uploadedAt` truncated to day, filtered by userId + status complete + within last N days. Fill missing days with count 0.

---

**GET /api/stats/storage-by-type**
Auth protected.
Returns:
```json
[
  { "type": "video", "bytes": 4500000000 },
  { "type": "image", "bytes": 1200000000 },
  { "type": "document", "bytes": 800000000 },
  { "type": "audio", "bytes": 200000000 },
  { "type": "other", "bytes": 300000000 }
]
```
MongoDB `$group` aggregation classifying mimeType into buckets using the same logic as the frontend iconMap. Filtered by userId + status complete.

---

**GET /api/health/discord**
Auth protected. Returns: `{ "connected": true, "channelId": "123***456" }` — mask channel ID showing first 3 and last 3 chars only. Check by calling `client.channels.fetch(DISCORD_CHANNEL_ID)` and catching errors.

---

### Account & Auth

**PATCH /api/auth/me**
Auth protected. Accepts: `{ username?, email? }`. Validate same rules as register. Check uniqueness. Update User record. Return updated `{ userId, email, username, role, avatarUrl }`.

---

**POST /api/auth/avatar**
Auth protected. Accepts multipart form data with a single image file field `avatar`.
- Use multer memory storage (avatar is small — no disk needed)
- Validate: image only (`image/jpeg`, `image/png`, `image/webp`, `image/gif`), max 2MB
- Resize to 256×256 using `sharp`, output as WebP
- Upload the resulting buffer as a Discord message attachment to `DISCORD_AVATAR_CHANNEL_ID` (separate channel from file chunks — hardcoded env var, value: `1487521539552182382`)
- Store the returned Discord message ID as `avatarMessageId` on the User model
- Do NOT store the CDN URL directly (it expires). Re-fetch via message ID at serve time
- Add to User model:
  ```js
  avatarMessageId: String   // Discord message ID in the avatar channel
  ```
- Return `{ avatarUrl }` — a proxied URL: `GET /api/auth/avatar/:userId`

**GET /api/auth/avatar/:userId**
Public route (no auth — needed for img src). Fetch message by `avatarMessageId` from `DISCORD_AVATAR_CHANNEL_ID`, get fresh attachment URL, proxy the image bytes to the response with correct `Content-Type: image/webp`. Set `Cache-Control: public, max-age=300`.

**DELETE /api/auth/avatar**
Auth protected. Delete the Discord message from `DISCORD_AVATAR_CHANNEL_ID`. Clear `avatarMessageId` from User. Return `{ success: true }`.

Install: `npm install sharp` in server.

---

**PATCH /api/auth/password**
Auth protected. Accepts: `{ currentPassword, newPassword }`. Verify current password with bcrypt. Hash new password. Update User. Return `{ success: true }`.

---

**GET /api/auth/sessions**
Auth protected. Add `userAgent: String` to RefreshToken model if not present — populate on login from `req.headers['user-agent']`. Return all active non-expired RefreshTokens for user: `[{ id, userAgent, createdAt, expiresAt }]`.

---

**DELETE /api/auth/sessions/:id**
Auth protected. Delete a specific RefreshToken by `_id`, scoped to `req.user.userId`.

---

**DELETE /api/auth/sessions**
Auth protected. Delete all RefreshTokens for user EXCEPT the currently active one — exclude by hashing the incoming `vault_refresh` cookie and matching.

---

**PATCH /api/auth/preferences**
Auth protected. Accepts: `{ defaultShareExpiry?, chunkSizeMb? }`. Add to User model:
```js
defaultShareExpiry: { type: String, enum: ['1h','6h','24h','7d','never'], default: '24h' },
chunkSizeMb: { type: Number, enum: [8, 25], default: 25 }
```
Return updated preferences.

---

**POST /api/auth/2fa/setup**
Auth protected. Generate TOTP secret using `otplib`. Store as `totpSecret` (unverified) on User. Return `{ secret, otpauthUrl }`.

---

**POST /api/auth/2fa/verify**
Auth protected. Accepts: `{ token }`. Verify 6-digit TOTP against `totpSecret`. If valid, set `totpEnabled: true`. Return `{ success: true }`.

---

**POST /api/auth/2fa/disable**
Auth protected. Accepts: `{ token }`. Verify TOTP, then set `totpEnabled: false`, clear `totpSecret`. Return `{ success: true }`.

---

**DELETE /api/auth/account**
Auth protected. Accepts: `{ username }` — verify it matches `req.user.username`. Delete all files + Discord chunks (reuse existing delete logic), all ShareLinks, all RefreshTokens, then User record. Return `{ success: true }`.

---

### Google OAuth

Install: `npm install passport passport-google-oauth20` in server.

**New ENV vars:**
```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_CALLBACK_URL=http://localhost:4000/api/auth/google/callback
```

**Update User model** — add:
```js
googleId: { type: String, sparse: true, index: true },
authProvider: { type: String, enum: ['local', 'google'], default: 'local' },
isEncryptionEnabled: { type: Boolean, default: true }
// Google users have isEncryptionEnabled: false — server-side encryption only
```

**GET /api/auth/google**
Public. Initiates Google OAuth flow. Passport redirects to Google consent screen requesting scopes: `profile`, `email`.

**GET /api/auth/google/callback**
Public. Passport callback after Google consent.
- If Google email matches an existing local user: link accounts — set `googleId` on the existing User, update `lastLoginAt`
- If no existing user: create new User with `authProvider: 'google'`, `googleId`, email, username derived from Google display name (slugified, check uniqueness — append random suffix if taken), `isEncryptionEnabled: false`, no `passwordHash`
- If Google profile has a photo URL: fetch it, resize to 256×256 WebP using `sharp`, upload to `DISCORD_AVATAR_CHANNEL_ID`, store `avatarMessageId` — only on first account creation, not on subsequent logins
- Issue access token + refresh token same as local login flow
- Redirect to `FRONTEND_URL/?auth=success` — frontend reads this query param on mount to trigger silent refresh and restore session

**GET /api/auth/google** and callback must be set up using `passport.authenticate('google', ...)` middleware. Configure `GoogleStrategy` in `server/lib/passport.js`.

**Upload flow for Google users:**
- Google users have `isEncryptionEnabled: false`
- On `POST /api/upload`: check `req.user.isEncryptionEnabled`. If false: skip client-side decrypt expectation — treat uploaded bytes as plaintext, apply server-side encryption only
- Store `isEncrypted: false` on the File record for Google user uploads (server layer still applied, but no client layer)
- On download: if `isEncrypted: false`, skip sending `X-Encryption: client` header — browser downloads directly after server decrypt

---

### Files

**GET /api/files/export-metadata**
Auth protected. Returns JSON download of all file metadata. Set `Content-Disposition: attachment; filename="vault-export.json"`. Fields: `fileId, originalName, mimeType, totalSize, totalChunks, uploadedAt, isEncrypted, fileHash`.

---

**DELETE /api/files/all**
Auth protected. Delete every file + Discord chunks for `req.user.userId`. Reuse existing single-delete logic, p-limit concurrency 2. Return `{ deleted: number }`.

---

**POST /api/files/check-duplicate**
Auth protected. Accepts: `{ fileHash }`. Query: `{ userId: req.user.userId, fileHash, status: 'complete' }`. Return `{ isDuplicate: true, existingFile: { fileId, originalName, uploadedAt } }` or `{ isDuplicate: false }`. Add `fileHash: { type: String, index: true }` to File model. Save `fileHash` on upload completion.

---

**DELETE /api/files/bulk**
Auth protected. Accepts: `{ fileIds: string[] }`. Filter by userId. Run existing single-delete logic for each using p-limit concurrency 2. Return `{ deleted: string[], failed: string[] }`.

---

**POST /api/files/bulk-share**
Auth protected. Accepts: `{ fileIds: string[], password?: string, expiresIn?: string }`.
- Create a single `BulkShareLink` document (new model) containing all fileIds
- Generate one `shareToken` (UUID v4) for the whole collection
- If `password` provided: bcrypt hash it, set `isPasswordProtected: true`
- Apply `expiresIn` using user's `defaultShareExpiry` preference if not specified
- New model `models/BulkShareLink.js`:
  ```js
  {
    shareToken: { type: String, unique: true, index: true },
    userId: String,
    fileIds: [String],
    isPasswordProtected: { type: Boolean, default: false },
    linkPasswordHash: String,
    expiresAt: Date,
    isRevoked: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
  }
  ```
- Return `{ shareUrl: "${FRONTEND_URL}/share/bulk/${shareToken}" }`

**GET /api/share/bulk/:shareToken** (PUBLIC)
- Look up BulkShareLink — check not revoked, not expired
- If `isPasswordProtected: true` and no valid share JWT in Authorization header: return `{ requiresPassword: true, fileCount: N, expiresAt }`
- Otherwise return: `{ files: [{ fileId, originalName, totalSize, mimeType, isEncrypted }], expiresAt }`

**POST /api/share/bulk/:shareToken/verify** (PUBLIC)
- Same pattern as single share verify — bcrypt compare, issue short-lived share JWT. Return `{ accessToken }`.

**GET /api/share/bulk/:shareToken/download/:fileId** (PUBLIC)
- Validate BulkShareLink (not revoked, not expired, fileId is in the list)
- If password protected: require share JWT header
- Stream server-decrypted file — same logic as single share download
- Set `X-Encryption: client` and `X-Original-MimeType` headers if encrypted

---

**GET /api/files/search**
Auth protected. Query param: `?q=searchterm`. Query using regex on `originalName`: `{ userId, status: 'complete', originalName: { $regex: q, $options: 'i' } }`. Return same shape as `GET /api/files`.

---

### Password-Protected Share Links

**Update ShareLink model** — add:
```js
isPasswordProtected: { type: Boolean, default: false },
linkPasswordHash: String   // bcrypt hash, 12 rounds
```

**Update POST /api/files/:fileId/share** — accept optional `password` in body. If provided: bcrypt hash it (12 rounds), set `isPasswordProtected: true`, store hash. Update `GET /api/files/:fileId/share/status` to include `isPasswordProtected` in response.

**Update GET /api/share/:shareToken** — if `isPasswordProtected: true`, return `{ requiresPassword: true, originalName, totalSize, originalMimeType, expiresAt }` without allowing download.

**POST /api/share/:shareToken/verify** — new PUBLIC route. Accepts `{ password }`. Bcrypt compare against stored hash. If valid: issue a short-lived signed JWT (`SHARE_PASSWORD_SECRET` env var, 10min expiry, payload: `{ shareToken }`). Return `{ accessToken }`. If invalid: return 401.

**Update GET /api/share/:shareToken/download** — if `isPasswordProtected: true`, require `Authorization: Bearer <shareAccessToken>` header. Verify the share JWT. If missing or invalid: return 401 `{ error: 'PASSWORD_REQUIRED' }`.

Add to `.env`: `SHARE_PASSWORD_SECRET` — min 64 char random string.

---

## PART 2 — FRONTEND: DASHBOARD ENHANCEMENTS

Extend the existing dashboard (`/`). Do NOT replace it.

---

### Stats Bar

Add above the UploadZone. Four shadcn `<Card>` in a CSS grid `repeat(4, 1fr)`, gap 12px. Mobile: `repeat(2, 1fr)`.

Each card:
- `background: var(--surface)`, `border: 1px solid var(--border)`, `border-radius: 12px`
- `<CardHeader>`: label DM Mono 11px `var(--text-muted)` + lucide icon top-right 16px `var(--text-muted)`
- `<CardContent>`: value DM Mono 24px `var(--text-primary)`
- Icons: `Files`, `HardDrive`, `Share2`, `Upload`

Loading: shadcn `<Skeleton>` matching the label + value shape.
Fetch from `GET /api/stats/overview` on mount, refresh alongside the file list.

---

### Storage Trend Chart

Below stats bar, above UploadZone. Full width, height 180px.

shadcn `<ChartContainer>` wrapping recharts `AreaChart`:
- X-axis: date labels, DM Mono 10px, `var(--text-muted)`, every 5th day
- Y-axis: hidden
- Area fill: gradient from `var(--accent)` 30% opacity to transparent
- Tooltip: shadcn `<ChartTooltip>` showing date + count in DM Mono
- No border or background

Fetch from `GET /api/stats/uploads-over-time?days=30`.

---

### File Type Breakdown Chart

Below storage trend chart. Two-column layout: radial chart left, legend right. Height 160px.

shadcn `<ChartContainer>` wrapping recharts `RadialBarChart`:
- One bar per file type
- Colors: video → `var(--accent)`, image → `var(--success)`, document → `var(--warning)`, audio → `#a78bfa`, other → `var(--text-muted)`
- Legend: shadcn `<Badge variant="outline">` per type with colored dot + formatted size

Fetch from `GET /api/stats/storage-by-type`.

---

### Search Bar

In the TopBar, between the VAULT wordmark and right-side controls.

shadcn `<Input>` with lucide `Search` icon inside left edge:
- Default width 160px, expands to 280px on focus via `transition: width 0.2s ease`
- Placeholder: `"search files..."` DM Mono
- On change: debounce 300ms
- Client-side: filter loaded files using `fuse.js` on `originalName` — instant
- Server-side: after debounce, call `GET /api/files/search?q=` to catch files not in current set
- Highlight matched substring in FileCard filename: `<mark>` styled `background: var(--accent-dim); color: var(--accent); border-radius: 2px`
- Empty results: `"no files match '${query}'"` Instrument Serif italic 18px centered
- Escape key: clears search, restores full file list

Install: `npm install fuse.js` in frontend.

---

### Bulk Actions

**SelectionContext — `frontend/context/SelectionContext.tsx`:**
```ts
{
  selectedIds: Set<string>,
  toggle: (fileId: string) => void,
  selectAll: () => void,
  clearAll: () => void,
  isSelected: (fileId: string) => boolean
}
```

**FileCard changes:**
- On hover: shadcn `<Checkbox>` appears top-left corner
- If any file selected: keep all checkboxes visible permanently
- Shift+click: range-select between last selected and current
- Selected state: `border-color: var(--accent)`, `background: var(--accent-dim)`

**Bulk action bar:**
Fixed bottom of viewport. `translateY(100%)` when empty, `translateY(0)` when selections exist. Transition `0.2s ease`.
- `background: var(--surface)`, `border-top: 1px solid var(--border)`, `backdrop-filter: blur(20px)`, height 56px, padding 0 24px
- Left: `"N selected"` DM Mono 13px `var(--text-muted)`
- Right buttons (shadcn `<Button variant="ghost">`):
  - `"delete"` — hover `var(--danger)`, opens shadcn `<AlertDialog>` with file count
  - `"share"` — calls `POST /api/files/bulk-share`, on success copies the single share URL to clipboard and shows a toast `"share link copied"` with the URL

**Bulk share page — `/share/bulk/[shareToken]`:**
Same FloatingIcons + grain overlay. If password protected: show password prompt first (same pattern as single share page).
Once unlocked, show:
- VAULT wordmark top
- `"N files shared"` Instrument Serif italic 24px
- Expiry countdown DM Mono muted
- A "download all as ZIP" button at the top — calls each file's download endpoint sequentially, assembles ZIP in browser using `fflate`, triggers download
- File list below: one row per file — lucide file type icon, filename, formatted size, individual download button per row
- Each individual download: `GET /api/share/bulk/:shareToken/download/:fileId`, stream to blob, trigger download
- If any file is encrypted (`isEncrypted: true`): show lock icon on that row + tooltip `"encrypted — sign in to decrypt fully"`. Server-side decryption still applies, only client layer is skipped
  - `"download zip"` — assembles ZIP client-side (see below)
- Far right: `×` clear selection button

**ZIP assembly (client-side):**
Install `fflate` in frontend: `npm install fflate`.
1. For each selected fileId: run existing decrypt flow to get raw `ArrayBuffer`
2. Show progress in bulk bar: `"zipping 3 / 7..."`
3. Feed `{ filename: Uint8Array }` map into `fflate.zipSync()`
4. Trigger download of ZIP blob via object URL
5. If CryptoKey missing: show tooltip `"enter password to decrypt"`, skip encrypted files

---

## PART 3 — FRONTEND: DUPLICATE DETECTION

In the upload handler, before sending to server:

1. Read file as `ArrayBuffer`
2. `window.crypto.subtle.digest('SHA-256', arrayBuffer)` → hex string
3. Call `POST /api/files/check-duplicate` with `{ fileHash }`
4. If `isDuplicate: true`: show shadcn `<Alert>` inside UploadZone:
   - Text: `"already in vault as {existingFile.originalName}"` DM Mono 12px
   - Two shadcn `<Button>` components: `"upload anyway"` (ghost) and `"cancel"` (ghost, danger color)
5. If proceeding: pass computed `fileHash` in upload request body
6. Server saves `fileHash` on File record after upload completes

---

## PART 4 — FRONTEND: PASSWORD-PROTECTED SHARE LINKS

**Share modal changes:**
- Add optional password `<Input type="password">` with show/hide toggle
- If password set: show lucide `Lock` badge on FileCard corner
- Existing active link: show whether it is password protected

**Public share page `/share/[shareToken]`:**
- If `requiresPassword: true`: hide download, show centered password form:
  - shadcn `<Card>` max-width 360px, Void Vault card style
  - Lucide `Lock` 28px `var(--accent)` centered above
  - `"this file is password protected"` Instrument Serif italic 18px
  - shadcn `<Input type="password">` + `<Button>` submit
  - On submit: call `POST /api/share/:shareToken/verify`, store `accessToken` in component state
  - On success: reveal file info + download button
  - On failure: shake animation on input, `"incorrect password"` in `var(--danger)`
- Download: use `fetch` with `Authorization: Bearer <accessToken>` header, stream to blob, trigger download via object URL

---

## PART 5 — FRONTEND: SETTINGS PAGE

Route: `/settings`. Link from TopBar via a shadcn `<Avatar>` in the top-right corner — clicking it opens a shadcn `<DropdownMenu>`.

**TopBar Avatar + Dropdown:**
Replace the existing Settings icon button with a shadcn `<Avatar>` component, right side of TopBar:
- `<AvatarImage src={`/api/auth/avatar/${user.userId}`} />` — proxied through the backend
- `<AvatarFallback>`: first letter of username, DM Mono, `background: var(--accent-dim)`, `color: var(--accent)`, 32px circle
- Wrap in shadcn `<DropdownMenu>`:
  ```
  [avatar image or fallback]
       ↓ click
  ┌─────────────────────┐
  │ username            │  DM Mono 13px --text-primary
  │ email               │  DM Mono 11px --text-muted
  ├─────────────────────┤
  │ ⚙ settings         │  → navigate to /settings
  ├─────────────────────┤
  │ ⎋ sign out         │  → calls logout(), redirects to /login, --danger color
  └─────────────────────┘
  ```
- Dropdown styled to match Void Vault: `background: var(--surface)`, `border: 1px solid var(--border)`, `border-radius: 12px`, DM Mono text, item hover `background: var(--surface-hover)`
- Remove the standalone Settings icon button from TopBar — the dropdown replaces it

**Settings page layout:**

Each section is a shadcn `<Card>` with `<CardHeader>` (Instrument Serif italic 18px title) and `<CardContent>`. Sections separated by 24px gap.

---

### Account

**Profile picture:**
At the top of the Account card, centered:
- shadcn `<Avatar>` 80px circle — `<AvatarImage src={`/api/auth/avatar/${user.userId}`} />`, `<AvatarFallback>` with username initial, large DM Mono, `background: var(--accent-dim)`, `color: var(--accent)`
- Below avatar: two shadcn `<Button variant="ghost" size="sm">` side by side:
  - `"upload photo"` — opens a hidden `<input type="file" accept="image/*">` on click. On file select: validate client-side (image type, max 2MB), show a shadcn `<Dialog>` crop preview (simple — just show the image and confirm), then `POST /api/auth/avatar` as multipart. On success: invalidate avatar `<img>` cache by appending `?t=${Date.now()}` to the src, update AuthContext
  - `"remove"` — only shown if avatar exists. Opens shadcn `<AlertDialog>` to confirm. Calls `DELETE /api/auth/avatar`. Resets to fallback initials.
- Loading state during upload: spinner overlay on the Avatar circle

**Edit username / email:**
shadcn `<Form>` + `react-hook-form` + `zod`. Two shadcn `<Input>` fields. `<FormMessage>` for inline errors. Save button calls `PATCH /api/auth/me`. Success toast via sonner.

**Change password:**
Separate `<Form>`. Three `<Input type="password">` fields: current, new, confirm. Show/hide toggle on each. Password strength bar on new field: 3-segment bar colored weak=`--danger`, fair=`--warning`, strong=`--success`. Calls `PATCH /api/auth/password`. On success: re-derive CryptoKey silently using existing PBKDF2 logic, update AuthContext.

**Member since:**
shadcn `<Badge variant="secondary">`. Read-only. DM Mono.

**Delete account:**
shadcn `<Button variant="destructive">`. Opens shadcn `<AlertDialog>`. Input requiring exact username match. Confirm button disabled until matched. Calls `DELETE /api/auth/account`, clears auth state, redirects to `/login`.

---

### Security

**Active sessions:**
shadcn `<Table>` — columns: device (browser name parsed from userAgent), created, expires, action.
Per-row `"revoke"` — shadcn `<Button variant="ghost" size="sm">`, calls `DELETE /api/auth/sessions/:id`.
Above table: `"revoke all other sessions"` — shadcn `<Button variant="outline" size="sm">`, calls `DELETE /api/auth/sessions`.
Current session row: `var(--accent-dim)` background + `"current"` badge.

**Two-factor authentication:**
shadcn `<Switch>` labeled `"authenticator app"`.
- Enable: opens shadcn `<Dialog>` — calls `POST /api/auth/2fa/setup`, renders QR code to `<canvas>` using `qrcode` package, manual secret below in selectable DM Mono, shadcn `<InputOTP maxLength={6}>` to confirm. On valid code: calls `POST /api/auth/2fa/verify`.
- Disable: opens confirmation `<Dialog>` with `<InputOTP>`. Calls `POST /api/auth/2fa/disable`.

Install: `npm install qrcode otplib` in server, `npm install qrcode` in frontend.

**Encryption key info:**
shadcn `<Alert>`. Lucide `Lock` icon. Text: `"files are encrypted with a key derived from your password using PBKDF2 (310,000 iterations). your key never leaves your browser."` DM Mono 12px `var(--text-muted)`. Non-interactive.

---

### Storage

**Usage bar:**
`"X.X GB used"` DM Mono 13px. Display total storage used by the user — sum of `totalSize` across all their complete files. Show as a simple labeled stat, not a progress bar (no quota to compare against). Format: `"4.2 GB used across 42 files"` in DM Mono muted. Fetch from `GET /api/stats/overview` which already returns `totalStorageBytes` and `totalFiles`.

**File type breakdown:**
shadcn `<Badge variant="outline">` list — colored dot + type name + formatted size. No chart here, keep it minimal.

**Discord bot status:**
Row with colored dot + shadcn `<Badge>`. Fetch from `GET /api/health/discord`. Green = connected, red = disconnected. Masked channel ID in DM Mono muted.

**Default share expiry:**
shadcn `<RadioGroup>` — options: `1h`, `6h`, `24h`, `7d`, `never`. Calls `PATCH /api/auth/preferences` on change. Read this preference when creating new share links.

**Chunk size:**
shadcn `<Select>` — `8 MB` / `25 MB`. Note below: `"8MB recommended without Nitro boost"` DM Mono 11px muted. Calls `PATCH /api/auth/preferences`. Overrides global `CHUNK_SIZE_MB` for this user's uploads.

---

### Appearance

**Theme toggle:**
shadcn `<Switch>` labeled `"dark mode"`. Synced with existing `ThemeContext`, calls `toggleTheme()`.

**Show profile on public share pages:**
shadcn `<Switch>` labeled `"show my profile on share links"`. When enabled: public share pages (`/share/[shareToken]` and `/share/bulk/[shareToken]`) display the owner's shadcn `<Avatar>` (32px) + username in DM Mono muted at the top of the page. When disabled: share pages are fully anonymous — no name, no avatar. Store as `showProfileOnShare: { type: Boolean, default: false }` on User model. Update via `PATCH /api/auth/preferences`. Public share endpoints must return `{ ownerUsername, ownerAvatarUserId }` only if `showProfileOnShare: true` — otherwise omit entirely.

---

### Danger Zone

Card with `border-color: rgba(240,71,71,0.2)`.

**Export metadata:**
shadcn `<Button variant="outline" size="sm">` + lucide `Download`. Calls `GET /api/files/export-metadata`. Triggers JSON download. No confirmation.

**Delete all files:**
shadcn `<Button variant="destructive" size="sm">`. Opens shadcn `<AlertDialog>` with `<Input>` requiring `DELETE ALL`. Confirm disabled until matched. Calls `DELETE /api/files/all`. On success: navigate to `/`, refresh file list, toast `"all files deleted"`.

---

## PART 6 — FRONTEND: GOOGLE OAUTH

**Login page changes (`/login`):**
Below the existing login form and register form, add a divider and Google button. Match the shadcn authentication example at https://ui.shadcn.com/examples/authentication:

```
─────────── or continue with ───────────

[ G  Continue with Google ]
```

- Divider: `<Separator>` with `"or continue with"` label centered in DM Mono 11px `var(--text-muted)`
- Google button: shadcn `<Button variant="outline">` full width, Google SVG icon left-aligned (official Google "G" logo SVG — not lucide), label `"Continue with Google"` in DM Mono
- On click: `window.location.href = "${API_URL}/api/auth/google"` — full redirect to backend OAuth flow
- On return to `/?auth=success`: trigger silent refresh (`POST /api/auth/refresh`) to restore session, then redirect to `/`

**Google users in the app:**
- Show a `<Badge>` on the Settings Account card: `"signed in with Google"` — non-interactive
- Hide the "Change password" section entirely for Google users (`authProvider === 'google'`)
- Hide the "Change password" section in Settings for Google users
- Show a shadcn `<Alert>` in Settings → Security: `"your account uses Google sign-in. encryption is server-side only."` with lucide `Info` icon
- No password re-entry banner after page refresh (Google users have no CryptoKey — server-side only)

**Profile picture for Google users:**
- Avatar is auto-set from Google on signup — shows immediately in TopBar
- User can still upload a custom avatar in Settings to override the Google one (same upload flow)
- If they remove their custom avatar, fall back to initials (not the original Google photo — that was only fetched once on signup)

---

1. Never break Phase 1 or Phase 2 flows.
2. All new routes follow existing error shape: `{ error: string, code: string }`.
3. All new forms use shadcn `<Form>` + `react-hook-form` + `zod`.
4. All destructive actions require shadcn `<AlertDialog>` — never fire immediately.
5. All toasts use existing sonner setup — success green, error red.
6. All new pages use FloatingIcons + grain overlay.
7. DM Mono for all UI text. Instrument Serif italic for all headings.
8. Respect `isEncrypted` flag — Phase 1 files and Google user files bypass client decrypt everywhere including ZIP download.
9. `defaultShareExpiry`, `chunkSizeMb`, and `showProfileOnShare` user preferences must be read in the relevant flows, not just stored.
10. Add all new env vars to `.env.example` and README.
11. Avatar image src must always include a cache-bust query param `?t={timestamp}` after upload or removal.
12. The `<Avatar>` component must be added to `AuthContext` — store `avatarVersion: number`, increment on upload/delete to force re-render.
13. Google users (`authProvider: 'google'`) must never see the Change Password form, the password re-entry banner, or the client encryption banner. Show the Google sign-in badge and server-only encryption notice instead.
14. The `DISCORD_AVATAR_CHANNEL_ID` (`1487521539552182382`) is used exclusively for avatar storage — never mix with file chunk uploads in `DISCORD_CHANNEL_ID`.
15. Bulk share generates one `BulkShareLink` with one URL — not one URL per file. The share page lists all files with individual and "download all" options.

---

## NEW ENV VARS

| Variable | Description |
|---|---|
| `SHARE_PASSWORD_SECRET` | Min 64 char random string for share password JWTs |
| `DISCORD_AVATAR_CHANNEL_ID` | `1487521539552182382` — separate Discord channel for avatar storage |
| `GOOGLE_CLIENT_ID` | From Google Cloud Console OAuth credentials |
| `GOOGLE_CLIENT_SECRET` | From Google Cloud Console OAuth credentials |
| `GOOGLE_CALLBACK_URL` | `http://localhost:4000/api/auth/google/callback` (update for production) |

Generate secrets:
```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

### Google OAuth setup
1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select existing
3. Enable **Google+ API** / **Google Identity**
4. Go to **Credentials → Create OAuth 2.0 Client ID**
5. Application type: **Web application**
6. Authorized redirect URIs: add `http://localhost:4000/api/auth/google/callback` (and your production URL)
7. Copy **Client ID** and **Client Secret** to `.env`

## NEW PACKAGES

```bash
# Server
npm install sharp passport passport-google-oauth20

# Frontend
npm install fuse.js fflate
```
