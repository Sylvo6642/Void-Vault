# StoBot (Void Vault) — Deployment Plan

## Goal
Host the full Void Vault app and make it accessible at `kevinsylvester.xyz/projects/stobot`.

## Architecture
| Part | What it is | Where to host |
|------|-----------|---------------|
| Frontend | Next.js app | Vercel (free) |
| Server | Express + Discord bot | Railway (free tier) |
| Database | MongoDB | MongoDB Atlas (free tier) |

The frontend will live at `kevinsylvester.xyz/projects/stobot`.  
The backend API will live at a Railway-provided URL (e.g. `stobot-api.up.railway.app`).

---

## Prerequisites
- GitHub account (Sylvo6642)
- Vercel account (already set up, project: portfolio)
- Railway account — sign up at railway.app with GitHub
- MongoDB Atlas account — sign up at mongodb.com/atlas

---

## Step 1: Push StoBot to GitHub

1. Go to github.com → **+** → **New repository** → name it `stobot` → no init options → **Create**
2. In terminal, `cd C:\Users\Sylvo\Desktop\StoBot`
3. Make sure `.env` is in `.gitignore` (never commit secrets)
4. Run:
   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin https://github.com/Sylvo6642/stobot.git
   git push -u origin main
   ```

---

## Step 2: Set up MongoDB Atlas

1. Go to mongodb.com/atlas → sign up / log in
2. Create a **free M0 cluster**
3. Create a database user (username + password — save these)
4. Under **Network Access** → Add IP Address → **Allow access from anywhere** (`0.0.0.0/0`)
5. Go to **Connect** → **Drivers** → copy the connection string  
   It looks like: `mongodb+srv://user:password@cluster.mongodb.net/?retryWrites=true`
6. Replace `<password>` with your database user password — this is your `MONGODB_URI`

---

## Step 3: Generate secrets

Run these in terminal to generate the required env var values:

```bash
# JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, SHARE_PASSWORD_SECRET (run 3 times)
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"

# SERVER_ENCRYPTION_KEY (exactly 32 bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Step 4: Deploy the backend to Railway

1. Go to railway.app → **New Project** → **Deploy from GitHub repo** → select `stobot`
2. Railway will detect Node.js automatically
3. Set the **Start Command** to: `node server/index.js`
4. Go to **Variables** tab and add all env vars:

   | Variable | Value |
   |----------|-------|
   | `MONGODB_URI` | from Step 2 |
   | `JWT_ACCESS_SECRET` | generated in Step 3 |
   | `JWT_REFRESH_SECRET` | generated in Step 3 |
   | `JWT_ACCESS_EXPIRES` | `15m` |
   | `JWT_REFRESH_EXPIRES` | `7d` |
   | `SERVER_ENCRYPTION_KEY` | generated in Step 3 |
   | `SHARE_PASSWORD_SECRET` | generated in Step 3 |
   | `DISCORD_BOT_TOKEN` | your bot token from Discord Developer Portal |
   | `DISCORD_CHANNEL_ID` | your Discord channel ID |
   | `PORT` | `4000` |
   | `FRONTEND_URL` | `https://kevinsylvester.xyz` |
   | `CHUNK_SIZE_MB` | `25` |
   | `DISCORD_CONCURRENCY` | `2` |

5. Click **Deploy** — Railway gives you a public URL like `https://stobot-production.up.railway.app`
6. Copy that URL — this is your `NEXT_PUBLIC_API_URL`

---

## Step 5: Deploy the frontend to Vercel

1. Go to vercel.com → **Add New Project** → import `Sylvo6642/stobot`
2. Set **Root Directory** to `frontend`
3. Framework: Next.js (auto-detected)
4. Add environment variable:
   | Variable | Value |
   |----------|-------|
   | `NEXT_PUBLIC_API_URL` | Railway URL from Step 4 |
5. Click **Deploy**
6. Once deployed, go to **Settings → Domains** and add: `kevinsylvester.xyz`
7. Set the domain path to `/projects/stobot`

---

## Step 6: Update CORS on the backend

Once the frontend is deployed, make sure `FRONTEND_URL` on Railway is set to:
```
https://kevinsylvester.xyz
```
Redeploy the Railway service after changing env vars.

---

## Notes
- The Discord bot starts automatically when the server starts — no separate process needed
- Free Railway tier has a usage limit — enough for personal/demo use
- MongoDB Atlas free tier (M0) gives 512MB storage
- To add more Discord bots later, add `DISCORD_BOT_TOKEN_2`, `DISCORD_CHANNEL_ID_2`, etc. on Railway
