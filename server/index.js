require('dotenv').config();
require('express-async-errors');

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const axios = require('axios');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');
const pLimit = require('p-limit');
const pRetry = require('p-retry');
const { client, clients, getNextClient, getNextBot } = require('../bot/index');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const File = require('./models/File');
const User = require('./models/User');
const ShareLink = require('./models/ShareLink');
const BulkShareLink = require('./models/BulkShareLink');
const authMiddleware = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const statsRoutes = require('./routes/stats');
const { serverEncrypt, serverDecrypt } = require('./lib/crypto');

const app = express();
const PORT = process.env.PORT || 4000;
const CHUNK_SIZE = (parseInt(process.env.CHUNK_SIZE_MB) || 25) * 1024 * 1024;
const DISCORD_CONCURRENCY = parseInt(process.env.DISCORD_CONCURRENCY) || 2;
const TEMP_DIR = path.join(__dirname, '..', 'tmp', 'discord-vault');

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

app.use(helmet());
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

app.use('/api/auth', authRoutes);
app.use('/api/stats', statsRoutes);

app.use((req, res, next) => {
  const timeout = 15 * 60 * 1000;
  req.setTimeout(timeout);
  res.setTimeout(timeout, () => {
    res.status(503).json({ error: 'Request timeout', code: 'REQUEST_TIMEOUT' });
  });
  next();
});

const storage = multer.diskStorage({
  destination: TEMP_DIR,
  filename: (req, file, cb) => cb(null, `${uuidv4()}_${file.originalname}`),
});

const upload = multer({ storage });

const uploadProgress = new Map();

function getChannel(c = client, channelId = process.env.DISCORD_CHANNEL_ID) {
  const channel = c.channels.cache.get(channelId);
  if (!channel) throw new Error(`Discord channel ${channelId} not found`);
  return channel;
}

// POST /api/upload
app.post('/api/upload', authMiddleware, upload.single('file'), async (req, res) => {
  const filePath = req.file?.path;
  let fileRecord = null;

  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided', code: 'NO_FILE' });
    }

    const fileId = req.body.fileId || uuidv4();
    const { originalname, mimetype, size } = req.file;
    const totalChunks = Math.ceil(size / CHUNK_SIZE);
    const channel = getChannel();

    const thumbnail = req.body.thumbnail || null;
    const fileHash = req.body.fileHash || null;

    const uploader = await User.findOne({ userId: req.user.userId });
    const encEnabled = uploader ? uploader.isEncryptionEnabled !== false : true;

    fileRecord = await File.create({
      fileId,
      userId: req.user.userId,
      originalName: originalname,
      mimeType: mimetype,
      totalSize: size,
      totalChunks,
      chunkMessageIds: [],
      status: 'pending',
      isEncrypted: encEnabled,
      originalMimeType: mimetype,
      thumbnail,
      fileHash,
    });

    uploadProgress.set(fileId, { chunksUploaded: 0, totalChunks, status: 'uploading' });
    console.log(`[UPLOAD] Starting ${originalname} (${(size / 1024 / 1024).toFixed(1)}MB, ${totalChunks} chunks)`);

    const limit = pLimit(DISCORD_CONCURRENCY);
    const chunkMessageIds = new Array(totalChunks);
    const chunkChannelIds = new Array(totalChunks);
    let chunksUploaded = 0;
    let bytesUploaded = 0;
    const uploadStart = Date.now();
    const fd = fs.openSync(filePath, 'r');

    try {
      const tasks = [];
      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, size);
        const chunkLen = end - start;

        const chunkBot = getNextBot();
        tasks.push(
          limit(() =>
            pRetry(
              async () => {
                const chunkStart = Date.now();
                const buf = Buffer.alloc(chunkLen);
                fs.readSync(fd, buf, 0, chunkLen, start);
                const encryptMs = Date.now() - chunkStart;
                const encrypted = serverEncrypt(buf);
                const sendStart = Date.now();
                const ch = getChannel(chunkBot.client, chunkBot.channelId);
                const msg = await ch.send({
                  files: [{ attachment: encrypted, name: `${fileId}_chunk_${i}` }],
                });
                const discordMs = Date.now() - sendStart;
                const chunkMs = Date.now() - chunkStart;
                console.log(`[DISCORD] chunk ${i} | bot: ${chunkBot.client.user?.tag} | channel: ${chunkBot.channelId} | msg: ${msg.id} | encrypt: ${encryptMs}ms | discord RTT: ${discordMs}ms`);
                chunkMessageIds[i] = msg.id;
                chunkChannelIds[i] = chunkBot.channelId;
                chunksUploaded++;
                bytesUploaded += chunkLen;
                uploadProgress.set(fileId, { chunksUploaded, totalChunks, status: 'uploading' });

                const elapsedSec = (Date.now() - uploadStart) / 1000;
                const mbps = ((bytesUploaded / 1024 / 1024) / elapsedSec).toFixed(2);
                const chunkMB = (chunkLen / 1024 / 1024).toFixed(1);
                const chunkSpeed = (chunkLen / 1024 / 1024 / (chunkMs / 1000)).toFixed(2);
                const eta = elapsedSec / chunksUploaded * (totalChunks - chunksUploaded);
                console.log(
                  `[UPLOAD] ${originalname} | chunk ${chunksUploaded}/${totalChunks} (${chunkMB}MB in ${chunkMs}ms @ ${chunkSpeed}MB/s) | avg ${mbps}MB/s | ETA ${eta.toFixed(0)}s`
                );
              },
              { retries: 3, minTimeout: 500, factor: 1.5 }
            )
          )
        );
      }

      await Promise.all(tasks);
    } finally {
      fs.closeSync(fd);
    }

    const totalSec = ((Date.now() - uploadStart) / 1000).toFixed(1);
    const avgMbps = ((size / 1024 / 1024) / totalSec).toFixed(2);
    console.log(`[UPLOAD] ${originalname} — done in ${totalSec}s | avg ${avgMbps}MB/s | ${totalChunks} chunks | concurrency ${DISCORD_CONCURRENCY} | bots ${clients.length}`);

    fileRecord.chunkMessageIds = chunkMessageIds;
    fileRecord.chunkChannelIds = chunkChannelIds;
    fileRecord.status = 'complete';
    await fileRecord.save();

    uploadProgress.set(fileId, { chunksUploaded: totalChunks, totalChunks, status: 'complete' });
    console.log(`[UPLOAD] ${originalname} — complete`);
    setTimeout(() => uploadProgress.delete(fileId), 30000);

    res.json({
      fileId,
      originalName: originalname,
      totalSize: size,
      totalChunks,
    });
  } catch (err) {
    console.error('[UPLOAD ERROR]', { fileId: fileRecord?.fileId, error: err.message, stack: err.stack });
    if (fileRecord?.fileId) {
      uploadProgress.set(fileRecord.fileId, { chunksUploaded: 0, totalChunks: 0, status: 'failed' });
      setTimeout(() => uploadProgress.delete(fileRecord.fileId), 30000);
    }

    if (fileRecord) {
      fileRecord.status = 'failed';
      await fileRecord.save().catch(() => {});

      const channel = getChannel();
      for (const msgId of fileRecord.chunkMessageIds.filter(Boolean)) {
        try {
          const msg = await channel.messages.fetch(msgId);
          await msg.delete();
        } catch (_) {}
      }
    }

    res.status(500).json({ error: 'Upload failed', code: 'UPLOAD_FAILED' });
  } finally {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
});

// GET /api/upload-progress/:fileId
app.get('/api/upload-progress/:fileId', (req, res) => {
  const progress = uploadProgress.get(req.params.fileId);
  if (!progress) {
    return res.json({ chunksUploaded: 0, totalChunks: 0, status: 'unknown' });
  }
  res.json(progress);
});

async function streamFileToResponse(fileRecord, res) {
  const isEnc = fileRecord.isEncrypted !== false;
  const totalChunks = fileRecord.chunkMessageIds.length;
  const pending = new Map();
  let nextToWrite = 0;

  async function fetchChunk(i) {
    const msgId = fileRecord.chunkMessageIds[i];
    const channelId = (fileRecord.chunkChannelIds && fileRecord.chunkChannelIds[i]) || process.env.DISCORD_CHANNEL_ID;
    return pRetry(
      async () => {
        const bot = getNextBot();
        const ch = getChannel(bot.client, channelId);
        const msg = await ch.messages.fetch(msgId);
        const attachment = msg.attachments.first();
        if (!attachment) throw new Error(`No attachment on chunk ${i}`);
        const { data } = await axios.get(attachment.url, { responseType: 'arraybuffer', timeout: 60000 });
        const chunkBuf = Buffer.from(data);
        return isEnc ? serverDecrypt(chunkBuf) : chunkBuf;
      },
      { retries: 3, minTimeout: 500, factor: 1.5 }
    );
  }

  // Fetch up to DISCORD_CONCURRENCY chunks ahead, write in order as they resolve
  const limit = pLimit(DISCORD_CONCURRENCY);

  await new Promise((resolve, reject) => {
    let fetched = 0;
    let written = 0;
    let failed = false;

    function tryWrite() {
      while (pending.has(nextToWrite)) {
        const buf = pending.get(nextToWrite);
        pending.delete(nextToWrite);
        nextToWrite++;
        written++;
        res.write(buf);
        if (written === totalChunks) resolve();
      }
    }

    for (let i = 0; i < totalChunks; i++) {
      const idx = i;
      limit(async () => {
        if (failed) return;
        try {
          const buf = await fetchChunk(idx);
          fetched++;
          pending.set(idx, buf);
          tryWrite();
        } catch (err) {
          failed = true;
          reject(err);
        }
      });
    }
  });

  res.end();
}

// GET /api/files
app.get('/api/files', authMiddleware, async (req, res) => {
  const files = await File.find({ status: 'complete', userId: req.user.userId })
    .select('fileId originalName mimeType totalSize totalChunks uploadedAt userId isEncrypted originalMimeType thumbnail')
    .sort({ uploadedAt: -1 })
    .lean();
  res.json(files);
});

// GET /api/download/:fileId
app.get('/api/download/:fileId', authMiddleware, async (req, res) => {
  const fileRecord = await File.findOne({ fileId: req.params.fileId, status: 'complete', userId: req.user.userId });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  const mime = fileRecord.originalMimeType || fileRecord.mimeType || 'application/octet-stream';
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileRecord.originalName)}"`);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', fileRecord.totalSize);

  try {
    await streamFileToResponse(fileRecord, res);
  } catch (err) {
    console.error('[DOWNLOAD ERROR]', { fileId: req.params.fileId, error: err.message, stack: err.stack });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Download failed', code: 'DOWNLOAD_FAILED' });
    } else {
      res.destroy();
    }
  }
});

// PATCH /api/files/:fileId/rename
app.patch('/api/files/:fileId/rename', authMiddleware, async (req, res) => {
  const { newName } = req.body;
  if (!newName || !newName.trim() || newName.length > 255) {
    return res.status(400).json({ error: 'Invalid name', code: 'INVALID_NAME' });
  }

  const sanitized = newName.trim().replace(/[/\\:*?"<>|]/g, '');
  if (!sanitized) {
    return res.status(400).json({ error: 'Invalid name', code: 'INVALID_NAME' });
  }

  const fileRecord = await File.findOne({ fileId: req.params.fileId, userId: req.user.userId });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  fileRecord.originalName = sanitized;
  await fileRecord.save();

  res.json({ fileId: fileRecord.fileId, originalName: sanitized });
});

// DELETE /api/files/:fileId
app.delete('/api/files/:fileId', authMiddleware, async (req, res) => {
  const fileRecord = await File.findOne({ fileId: req.params.fileId, userId: req.user.userId });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  const channel = getChannel();
  const limit = pLimit(DISCORD_CONCURRENCY);

  const deleteTasks = fileRecord.chunkMessageIds.map((msgId) =>
    limit(() =>
      pRetry(
        async () => {
          try {
            const msg = await channel.messages.fetch(msgId);
            await msg.delete();
          } catch (err) {
            if (err.code === 10008) return;
            throw err;
          }
        },
        { retries: 3, minTimeout: 1000, factor: 2 }
      )
    )
  );

  await Promise.all(deleteTasks);
  await File.deleteOne({ fileId: req.params.fileId });

  res.json({ success: true });
});

function parseExpiryToMs(expiry) {
  const map = { '1h': 3600000, '6h': 21600000, '24h': 86400000, '7d': 604800000 };
  return map[expiry] || null;
}

// POST /api/files/:fileId/share
app.post('/api/files/:fileId/share', authMiddleware, async (req, res) => {
  const fileRecord = await File.findOne({ fileId: req.params.fileId, userId: req.user.userId, status: 'complete' });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  const existing = await ShareLink.findOne({ fileId: req.params.fileId, userId: req.user.userId, isRevoked: false, expiresAt: { $gt: new Date() } });
  if (existing) {
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    return res.json({
      shareToken: existing.shareToken, shareUrl: `${frontendUrl}/share/${existing.shareToken}`,
      expiresAt: existing.expiresAt, downloadCount: existing.downloadCount,
      isPasswordProtected: existing.isPasswordProtected || false,
    });
  }

  const { password, expiresIn } = req.body;
  const shareToken = crypto.randomBytes(32).toString('hex');
  const shareId = uuidv4();

  let expiresAt;
  if (expiresIn) {
    const ms = parseExpiryToMs(expiresIn);
    expiresAt = ms ? new Date(Date.now() + ms) : null;
  } else {
    const user = await User.findOne({ userId: req.user.userId });
    const pref = user?.defaultShareExpiry || '24h';
    const ms = parseExpiryToMs(pref);
    expiresAt = ms ? new Date(Date.now() + ms) : null;
  }

  const linkData = { shareId, shareToken, fileId: req.params.fileId, userId: req.user.userId };
  if (expiresAt) linkData.expiresAt = expiresAt;
  if (password) {
    linkData.isPasswordProtected = true;
    linkData.linkPasswordHash = await bcrypt.hash(password, 12);
  }

  await ShareLink.create(linkData);

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  res.json({
    shareToken, shareUrl: `${frontendUrl}/share/${shareToken}`, expiresAt,
    isPasswordProtected: !!password,
  });
});

// DELETE /api/files/:fileId/share
app.delete('/api/files/:fileId/share', authMiddleware, async (req, res) => {
  await ShareLink.updateMany(
    { fileId: req.params.fileId, userId: req.user.userId, isRevoked: false },
    { isRevoked: true, revokedAt: new Date() }
  );
  res.json({ success: true });
});

// GET /api/files/:fileId/share/status
app.get('/api/files/:fileId/share/status', authMiddleware, async (req, res) => {
  const link = await ShareLink.findOne({ fileId: req.params.fileId, userId: req.user.userId, isRevoked: false, expiresAt: { $gt: new Date() } });
  if (!link) {
    return res.json({ hasActiveShare: false });
  }
  res.json({
    hasActiveShare: true, shareToken: link.shareToken, expiresAt: link.expiresAt,
    downloadCount: link.downloadCount, isPasswordProtected: link.isPasswordProtected || false,
  });
});

// GET /api/share/:shareToken (PUBLIC)
app.get('/api/share/:shareToken', async (req, res) => {
  const link = await ShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  const fileRecord = await File.findOne({ fileId: link.fileId, status: 'complete' });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  if (link.isPasswordProtected) {
    const authHeader = req.headers.authorization;
    let authorized = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const payload = jwt.verify(authHeader.slice(7), process.env.SHARE_PASSWORD_SECRET);
        if (payload.shareToken === req.params.shareToken) authorized = true;
      } catch {}
    }
    if (!authorized) {
      return res.json({
        requiresPassword: true,
        originalName: fileRecord.originalName,
        totalSize: fileRecord.totalSize,
        originalMimeType: fileRecord.originalMimeType || fileRecord.mimeType,
        expiresAt: link.expiresAt,
      });
    }
  }

  const owner = await User.findOne({ userId: link.userId });
  const resp = {
    originalName: fileRecord.originalName,
    totalSize: fileRecord.totalSize,
    originalMimeType: fileRecord.originalMimeType || fileRecord.mimeType,
    isEncrypted: fileRecord.isEncrypted !== false,
    expiresAt: link.expiresAt,
  };

  if (owner?.showProfileOnShare) {
    resp.ownerUsername = owner.username;
    resp.ownerAvatarUserId = owner.userId;
  }

  res.json(resp);
});

// POST /api/share/:shareToken/verify (PUBLIC)
app.post('/api/share/:shareToken/verify', async (req, res) => {
  const link = await ShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  if (!link.isPasswordProtected) {
    return res.status(400).json({ error: 'Link is not password protected', code: 'NOT_PROTECTED' });
  }

  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password required', code: 'MISSING_PASSWORD' });

  const valid = await bcrypt.compare(password, link.linkPasswordHash);
  if (!valid) return res.status(401).json({ error: 'Incorrect password', code: 'WRONG_PASSWORD' });

  const accessToken = jwt.sign({ shareToken: req.params.shareToken }, process.env.SHARE_PASSWORD_SECRET, { expiresIn: '10m' });
  res.json({ accessToken });
});

// GET /api/share/:shareToken/download (PUBLIC)
app.get('/api/share/:shareToken/download', async (req, res) => {
  const link = await ShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  if (link.isPasswordProtected) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Password required', code: 'PASSWORD_REQUIRED' });
    }
    try {
      const payload = jwt.verify(authHeader.slice(7), process.env.SHARE_PASSWORD_SECRET);
      if (payload.shareToken !== req.params.shareToken) {
        return res.status(401).json({ error: 'Invalid token', code: 'PASSWORD_REQUIRED' });
      }
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token', code: 'PASSWORD_REQUIRED' });
    }
  }

  const fileRecord = await File.findOne({ fileId: link.fileId, status: 'complete' });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  link.downloadCount += 1;
  await link.save();

  const mime = fileRecord.originalMimeType || fileRecord.mimeType || 'application/octet-stream';
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileRecord.originalName)}"`);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', fileRecord.totalSize);

  try {
    await streamFileToResponse(fileRecord, res);
  } catch (err) {
    console.error('[SHARE DOWNLOAD ERROR]', { shareToken: req.params.shareToken, error: err.message });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Download failed', code: 'DOWNLOAD_FAILED' });
    } else {
      res.destroy();
    }
  }
});

// GET /api/files/search
app.get('/api/files/search', authMiddleware, async (req, res) => {
  const q = req.query.q;
  if (!q) return res.json([]);

  const files = await File.find({
    userId: req.user.userId,
    status: 'complete',
    originalName: { $regex: q, $options: 'i' },
  })
    .select('fileId originalName mimeType totalSize totalChunks uploadedAt userId isEncrypted originalMimeType thumbnail')
    .sort({ uploadedAt: -1 })
    .lean();

  res.json(files);
});

// GET /api/files/export-metadata
app.get('/api/files/export-metadata', authMiddleware, async (req, res) => {
  const files = await File.find({ userId: req.user.userId, status: 'complete' })
    .select('fileId originalName mimeType totalSize totalChunks uploadedAt isEncrypted fileHash')
    .lean();

  res.setHeader('Content-Disposition', 'attachment; filename="vault-export.json"');
  res.setHeader('Content-Type', 'application/json');
  res.json(files);
});

// POST /api/files/check-duplicate
app.post('/api/files/check-duplicate', authMiddleware, async (req, res) => {
  const { fileHash } = req.body;
  if (!fileHash) return res.json({ isDuplicate: false });

  const existing = await File.findOne({ userId: req.user.userId, fileHash, status: 'complete' });
  if (existing) {
    return res.json({
      isDuplicate: true,
      existingFile: { fileId: existing.fileId, originalName: existing.originalName, uploadedAt: existing.uploadedAt },
    });
  }
  res.json({ isDuplicate: false });
});

// DELETE /api/files/all
app.delete('/api/files/all', authMiddleware, async (req, res) => {
  const files = await File.find({ userId: req.user.userId });
  const limit = pLimit(2);
  let deleted = 0;

  for (const file of files) {
    const channel = getChannel();
    const tasks = file.chunkMessageIds.map((msgId) =>
      limit(async () => {
        try {
          const msg = await channel.messages.fetch(msgId);
          await msg.delete();
        } catch {}
      })
    );
    await Promise.all(tasks);
    await File.deleteOne({ _id: file._id });
    deleted++;
  }

  res.json({ deleted });
});

// DELETE /api/files/bulk
app.delete('/api/files/bulk', authMiddleware, async (req, res) => {
  const { fileIds } = req.body;
  if (!fileIds || !Array.isArray(fileIds)) {
    return res.status(400).json({ error: 'fileIds required', code: 'MISSING_FILE_IDS' });
  }

  const deletedIds = [];
  const failedIds = [];
  const limit = pLimit(2);
  const channel = getChannel();

  for (const fid of fileIds) {
    try {
      const file = await File.findOne({ fileId: fid, userId: req.user.userId });
      if (!file) { failedIds.push(fid); continue; }

      const tasks = file.chunkMessageIds.map((msgId) =>
        limit(async () => {
          try {
            const msg = await channel.messages.fetch(msgId);
            await msg.delete();
          } catch {}
        })
      );
      await Promise.all(tasks);
      await File.deleteOne({ fileId: fid });
      deletedIds.push(fid);
    } catch {
      failedIds.push(fid);
    }
  }

  res.json({ deleted: deletedIds, failed: failedIds });
});

// POST /api/files/bulk-share
app.post('/api/files/bulk-share', authMiddleware, async (req, res) => {
  const { fileIds, password, expiresIn } = req.body;
  if (!fileIds || !Array.isArray(fileIds) || fileIds.length === 0) {
    return res.status(400).json({ error: 'fileIds required', code: 'MISSING_FILE_IDS' });
  }

  const validFiles = await File.find({ fileId: { $in: fileIds }, userId: req.user.userId, status: 'complete' });
  if (validFiles.length === 0) {
    return res.status(404).json({ error: 'No valid files found', code: 'NOT_FOUND' });
  }

  const shareToken = crypto.randomBytes(32).toString('hex');
  let expiresAt;
  if (expiresIn) {
    const ms = parseExpiryToMs(expiresIn);
    expiresAt = ms ? new Date(Date.now() + ms) : undefined;
  } else {
    const user = await User.findOne({ userId: req.user.userId });
    const pref = user?.defaultShareExpiry || '24h';
    const ms = parseExpiryToMs(pref);
    expiresAt = ms ? new Date(Date.now() + ms) : undefined;
  }

  const linkData = {
    shareToken,
    userId: req.user.userId,
    fileIds: validFiles.map((f) => f.fileId),
  };
  if (expiresAt) linkData.expiresAt = expiresAt;
  if (password) {
    linkData.isPasswordProtected = true;
    linkData.linkPasswordHash = await bcrypt.hash(password, 12);
  }

  await BulkShareLink.create(linkData);

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  res.json({ shareUrl: `${frontendUrl}/share/bulk/${shareToken}` });
});

// GET /api/share/bulk/:shareToken (PUBLIC)
app.get('/api/share/bulk/:shareToken', async (req, res) => {
  const link = await BulkShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  if (link.isPasswordProtected) {
    const authHeader = req.headers.authorization;
    let authorized = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const payload = jwt.verify(authHeader.slice(7), process.env.SHARE_PASSWORD_SECRET);
        if (payload.shareToken === req.params.shareToken) authorized = true;
      } catch {}
    }
    if (!authorized) {
      return res.json({ requiresPassword: true, fileCount: link.fileIds.length, expiresAt: link.expiresAt });
    }
  }

  const files = await File.find({ fileId: { $in: link.fileIds }, status: 'complete' })
    .select('fileId originalName totalSize mimeType isEncrypted')
    .lean();

  const owner = await User.findOne({ userId: link.userId });
  const resp = { files, expiresAt: link.expiresAt };

  if (owner?.showProfileOnShare) {
    resp.ownerUsername = owner.username;
    resp.ownerAvatarUserId = owner.userId;
  }

  res.json(resp);
});

// POST /api/share/bulk/:shareToken/verify (PUBLIC)
app.post('/api/share/bulk/:shareToken/verify', async (req, res) => {
  const link = await BulkShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  if (!link.isPasswordProtected) {
    return res.status(400).json({ error: 'Link is not password protected', code: 'NOT_PROTECTED' });
  }

  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'Password required', code: 'MISSING_PASSWORD' });

  const valid = await bcrypt.compare(password, link.linkPasswordHash);
  if (!valid) return res.status(401).json({ error: 'Incorrect password', code: 'WRONG_PASSWORD' });

  const accessToken = jwt.sign({ shareToken: req.params.shareToken }, process.env.SHARE_PASSWORD_SECRET, { expiresIn: '10m' });
  res.json({ accessToken });
});

// GET /api/share/bulk/:shareToken/download/:fileId (PUBLIC)
app.get('/api/share/bulk/:shareToken/download/:fileId', async (req, res) => {
  const link = await BulkShareLink.findOne({ shareToken: req.params.shareToken });
  if (!link || link.isRevoked || (link.expiresAt && link.expiresAt < new Date())) {
    return res.status(404).json({ error: 'Link expired or invalid', code: 'INVALID_SHARE' });
  }

  if (!link.fileIds.includes(req.params.fileId)) {
    return res.status(404).json({ error: 'File not in share', code: 'NOT_IN_SHARE' });
  }

  if (link.isPasswordProtected) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Password required', code: 'PASSWORD_REQUIRED' });
    }
    try {
      const payload = jwt.verify(authHeader.slice(7), process.env.SHARE_PASSWORD_SECRET);
      if (payload.shareToken !== req.params.shareToken) {
        return res.status(401).json({ error: 'Invalid token', code: 'PASSWORD_REQUIRED' });
      }
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token', code: 'PASSWORD_REQUIRED' });
    }
  }

  const fileRecord = await File.findOne({ fileId: req.params.fileId, status: 'complete' });
  if (!fileRecord) {
    return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });
  }

  const mime = fileRecord.originalMimeType || fileRecord.mimeType || 'application/octet-stream';
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileRecord.originalName)}"`);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', fileRecord.totalSize);

  try {
    await streamFileToResponse(fileRecord, res);
  } catch (err) {
    console.error('[BULK DOWNLOAD ERROR]', { shareToken: req.params.shareToken, fileId: req.params.fileId, error: err.message });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Download failed', code: 'DOWNLOAD_FAILED' });
    } else {
      res.destroy();
    }
  }
});

// Startup cleanup
async function cleanupStaleRecords() {
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const staleRecords = await File.find({
    status: { $in: ['pending', 'failed'] },
    uploadedAt: { $lt: oneHourAgo },
  });

  for (const record of staleRecords) {
    try {
      const channel = getChannel();
      for (const msgId of record.chunkMessageIds.filter(Boolean)) {
        try {
          const msg = await channel.messages.fetch(msgId);
          await msg.delete();
        } catch (_) {}
      }
    } catch (_) {}
    await File.deleteOne({ _id: record._id });
    console.log(`[CLEANUP] Removed stale record: ${record.fileId}`);
  }
}

// Global error handler
app.use((err, req, res, _next) => {
  console.error('[SERVER ERROR]', { route: req.path, error: err.message, stack: err.stack });

  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
});

// Connect and start
async function start() {
  const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/void-vault';
  let retries = 5;

  while (retries > 0) {
    try {
      await mongoose.connect(mongoUri);
      console.log('[DB] Connected to MongoDB');
      break;
    } catch (err) {
      retries--;
      console.error(`[DB] Connection failed, ${retries} retries left...`);
      if (retries === 0) throw err;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  await new Promise((resolve) => {
    if (client.isReady()) return resolve();
    client.once('ready', resolve);
  });

  await cleanupStaleRecords();

  app.listen(PORT, () => {
    console.log(`[SERVER] Running on port ${PORT}`);
  });
}

start().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
