const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const sharp = require('sharp');
const { authenticator } = require('otplib');
const User = require('../models/User');
const RefreshToken = require('../models/RefreshToken');
const File = require('../models/File');
const ShareLink = require('../models/ShareLink');
const BulkShareLink = require('../models/BulkShareLink');
const authMiddleware = require('../middleware/auth');
const passport = require('../lib/passport');
const { client } = require('../../bot/index');
const axios = require('axios');
const pLimit = require('p-limit');

const router = express.Router();
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function issueAccessToken(user) {
  return jwt.sign(
    { userId: user.userId, username: user.username, role: user.role },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: process.env.JWT_ACCESS_EXPIRES || '15m' }
  );
}

async function issueRefreshToken(userId, res, userAgent) {
  const raw = crypto.randomBytes(64).toString('hex');
  const hashed = hashToken(raw);
  const expiresMs = parseRefreshExpiry(process.env.JWT_REFRESH_EXPIRES || '7d');
  const expiresAt = new Date(Date.now() + expiresMs);

  await RefreshToken.create({ token: hashed, userId, expiresAt, userAgent: userAgent || '' });

  res.cookie('vault_refresh', raw, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: expiresMs,
    path: '/',
  });

  return raw;
}

function parseRefreshExpiry(val) {
  const match = val.match(/^(\d+)([dhms])$/);
  if (!match) return 7 * 24 * 60 * 60 * 1000;
  const num = parseInt(match[1]);
  const unit = match[2];
  const multipliers = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
  return num * (multipliers[unit] || 86400000);
}

router.post('/register', async (req, res) => {
  const { email, username, password } = req.body;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email format', code: 'INVALID_EMAIL' });
  }
  if (!username || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 chars (alphanumeric + underscore)', code: 'INVALID_USERNAME' });
  }
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'INVALID_PASSWORD' });
  }

  const emailExists = await User.findOne({ email: email.toLowerCase().trim() });
  if (emailExists) {
    return res.status(409).json({ error: 'Email already registered', code: 'EMAIL_TAKEN' });
  }

  const usernameExists = await User.findOne({ username: username.trim() });
  if (usernameExists) {
    return res.status(409).json({ error: 'Username already taken', code: 'USERNAME_TAKEN' });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const userId = uuidv4();

  await User.create({ userId, email, username, passwordHash });

  res.status(201).json({ userId, email: email.toLowerCase().trim(), username: username.trim() });
});

router.post('/login', async (req, res) => {
  const { identifier, password } = req.body;

  if (!identifier || !password) {
    return res.status(400).json({ error: 'Identifier and password required', code: 'MISSING_FIELDS' });
  }

  let user = await User.findOne({ email: identifier.toLowerCase().trim() });
  if (!user) {
    user = await User.findOne({ username: identifier.trim() });
  }

  if (!user) {
    return res.status(401).json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
  }

  user.lastLoginAt = new Date();
  await user.save();

  const accessToken = issueAccessToken(user);
  await issueRefreshToken(user.userId, res, req.headers['user-agent']);

  res.json({
    accessToken,
    user: {
      userId: user.userId, email: user.email, username: user.username, role: user.role,
      avatarUrl: user.avatarMessageId ? `/api/auth/avatar/${user.userId}` : null,
      authProvider: user.authProvider || 'local',
      isEncryptionEnabled: user.isEncryptionEnabled !== false,
    },
  });
});

router.post('/refresh', async (req, res) => {
  const raw = req.cookies?.vault_refresh;
  if (!raw) {
    return res.status(401).json({ error: 'No refresh token', code: 'NO_REFRESH_TOKEN' });
  }

  const hashed = hashToken(raw);
  const record = await RefreshToken.findOne({ token: hashed });

  if (!record || record.expiresAt < new Date()) {
    res.clearCookie('vault_refresh', { path: '/' });
    return res.status(401).json({ error: 'Invalid or expired refresh token', code: 'INVALID_REFRESH' });
  }

  const user = await User.findOne({ userId: record.userId });
  if (!user) {
    await RefreshToken.deleteOne({ _id: record._id });
    res.clearCookie('vault_refresh', { path: '/' });
    return res.status(401).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
  }

  await RefreshToken.deleteOne({ _id: record._id });

  const accessToken = issueAccessToken(user);
  await issueRefreshToken(user.userId, res, req.headers['user-agent']);

  res.json({
    accessToken,
    user: {
      userId: user.userId, email: user.email, username: user.username, role: user.role,
      avatarUrl: user.avatarMessageId ? `/api/auth/avatar/${user.userId}` : null,
      authProvider: user.authProvider || 'local',
      isEncryptionEnabled: user.isEncryptionEnabled !== false,
    },
  });
});

router.post('/logout', async (req, res) => {
  const raw = req.cookies?.vault_refresh;
  if (raw) {
    const hashed = hashToken(raw);
    await RefreshToken.deleteOne({ token: hashed });
  }
  res.clearCookie('vault_refresh', { path: '/' });
  res.json({ success: true });
});

router.get('/me', authMiddleware, async (req, res) => {
  const user = await User.findOne({ userId: req.user.userId });
  if (!user) {
    return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });
  }
  res.json({
    userId: user.userId, email: user.email, username: user.username, role: user.role,
    avatarUrl: user.avatarMessageId ? `/api/auth/avatar/${user.userId}` : null,
    authProvider: user.authProvider || 'local',
    isEncryptionEnabled: user.isEncryptionEnabled !== false,
    createdAt: user.createdAt,
    totpEnabled: user.totpEnabled || false,
    defaultShareExpiry: user.defaultShareExpiry || '24h',
    chunkSizeMb: user.chunkSizeMb || 25,
    showProfileOnShare: user.showProfileOnShare || false,
  });
});

router.patch('/me', authMiddleware, async (req, res) => {
  const { username, email } = req.body;
  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  if (username !== undefined) {
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-20 chars (alphanumeric + underscore)', code: 'INVALID_USERNAME' });
    }
    const taken = await User.findOne({ username: username.trim(), userId: { $ne: user.userId } });
    if (taken) return res.status(409).json({ error: 'Username already taken', code: 'USERNAME_TAKEN' });
    user.username = username.trim();
  }

  if (email !== undefined) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email format', code: 'INVALID_EMAIL' });
    }
    const taken = await User.findOne({ email: email.toLowerCase().trim(), userId: { $ne: user.userId } });
    if (taken) return res.status(409).json({ error: 'Email already registered', code: 'EMAIL_TAKEN' });
    user.email = email.toLowerCase().trim();
  }

  await user.save();
  res.json({
    userId: user.userId, email: user.email, username: user.username, role: user.role,
    avatarUrl: user.avatarMessageId ? `/api/auth/avatar/${user.userId}` : null,
  });
});

router.post('/avatar', authMiddleware, avatarUpload.single('avatar'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided', code: 'NO_FILE' });

  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (!allowed.includes(req.file.mimetype)) {
    return res.status(400).json({ error: 'Invalid image type', code: 'INVALID_TYPE' });
  }

  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  const resized = await sharp(req.file.buffer).resize(256, 256, { fit: 'cover' }).webp().toBuffer();

  try {
    const channelId = process.env.DISCORD_AVATAR_CHANNEL_ID;
    if (!channelId) return res.status(500).json({ error: 'Avatar channel not configured', code: 'NO_CHANNEL' });
    const channel = await client.channels.fetch(channelId);

    if (user.avatarMessageId) {
      try {
        const oldMsg = await channel.messages.fetch(user.avatarMessageId);
        await oldMsg.delete();
      } catch {}
    }

    const msg = await channel.send({ files: [{ attachment: resized, name: `avatar_${user.userId}.webp` }] });
    user.avatarMessageId = msg.id;
    await user.save();

    res.json({ avatarUrl: `/api/auth/avatar/${user.userId}` });
  } catch (err) {
    console.error('Avatar upload error:', err.message);
    res.status(500).json({ error: 'Failed to upload avatar', code: 'UPLOAD_FAILED' });
  }
});

router.get('/avatar/:userId', async (req, res) => {
  const user = await User.findOne({ userId: req.params.userId });
  if (!user || !user.avatarMessageId) {
    return res.status(404).json({ error: 'No avatar', code: 'NO_AVATAR' });
  }

  try {
    const channelId = process.env.DISCORD_AVATAR_CHANNEL_ID;
    const channel = await client.channels.fetch(channelId);
    const msg = await channel.messages.fetch(user.avatarMessageId);
    const attachment = msg.attachments.first();
    if (!attachment) return res.status(404).json({ error: 'Avatar not found', code: 'NO_AVATAR' });

    const { data } = await axios.get(attachment.url, { responseType: 'arraybuffer', timeout: 10000 });
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(data));
  } catch {
    res.status(500).json({ error: 'Failed to fetch avatar', code: 'AVATAR_FETCH_FAILED' });
  }
});

router.delete('/avatar', authMiddleware, async (req, res) => {
  const user = await User.findOne({ userId: req.user.userId });
  if (!user || !user.avatarMessageId) {
    return res.json({ success: true });
  }

  try {
    const channelId = process.env.DISCORD_AVATAR_CHANNEL_ID;
    const channel = await client.channels.fetch(channelId);
    const msg = await channel.messages.fetch(user.avatarMessageId);
    await msg.delete();
  } catch {}

  user.avatarMessageId = undefined;
  await user.save();
  res.json({ success: true });
});

router.patch('/password', authMiddleware, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Both passwords required', code: 'MISSING_FIELDS' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'INVALID_PASSWORD' });
  }

  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  if (user.authProvider === 'google') {
    return res.status(400).json({ error: 'Google users cannot change password', code: 'GOOGLE_USER' });
  }

  const valid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!valid) return res.status(401).json({ error: 'Current password incorrect', code: 'INVALID_PASSWORD' });

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  await user.save();
  res.json({ success: true });
});

router.get('/sessions', authMiddleware, async (req, res) => {
  const sessions = await RefreshToken.find({ userId: req.user.userId, expiresAt: { $gt: new Date() } })
    .select('_id userAgent createdAt expiresAt')
    .sort({ createdAt: -1 })
    .lean();

  const raw = req.cookies?.vault_refresh;
  const currentHash = raw ? hashToken(raw) : null;
  const currentRecord = currentHash ? await RefreshToken.findOne({ token: currentHash }) : null;
  const currentId = currentRecord?._id?.toString();

  res.json(sessions.map((s) => ({
    id: s._id.toString(),
    userAgent: s.userAgent || '',
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    isCurrent: s._id.toString() === currentId,
  })));
});

router.delete('/sessions/:id', authMiddleware, async (req, res) => {
  await RefreshToken.deleteOne({ _id: req.params.id, userId: req.user.userId });
  res.json({ success: true });
});

router.delete('/sessions', authMiddleware, async (req, res) => {
  const raw = req.cookies?.vault_refresh;
  const currentHash = raw ? hashToken(raw) : null;

  const filter = { userId: req.user.userId };
  if (currentHash) {
    filter.token = { $ne: currentHash };
  }

  await RefreshToken.deleteMany(filter);
  res.json({ success: true });
});

router.patch('/preferences', authMiddleware, async (req, res) => {
  const { defaultShareExpiry, chunkSizeMb, showProfileOnShare } = req.body;
  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  if (defaultShareExpiry !== undefined) {
    if (!['1h', '6h', '24h', '7d', 'never'].includes(defaultShareExpiry)) {
      return res.status(400).json({ error: 'Invalid expiry value', code: 'INVALID_EXPIRY' });
    }
    user.defaultShareExpiry = defaultShareExpiry;
  }

  if (chunkSizeMb !== undefined) {
    if (![8, 25].includes(chunkSizeMb)) {
      return res.status(400).json({ error: 'Invalid chunk size', code: 'INVALID_CHUNK_SIZE' });
    }
    user.chunkSizeMb = chunkSizeMb;
  }

  if (showProfileOnShare !== undefined) {
    user.showProfileOnShare = !!showProfileOnShare;
  }

  await user.save();
  res.json({
    defaultShareExpiry: user.defaultShareExpiry,
    chunkSizeMb: user.chunkSizeMb,
    showProfileOnShare: user.showProfileOnShare,
  });
});

router.post('/2fa/setup', authMiddleware, async (req, res) => {
  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  const secret = authenticator.generateSecret();
  user.totpSecret = secret;
  user.totpEnabled = false;
  await user.save();

  const otpauthUrl = authenticator.keyuri(user.email, 'VAULT', secret);
  res.json({ secret, otpauthUrl });
});

router.post('/2fa/verify', authMiddleware, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token required', code: 'MISSING_TOKEN' });

  const user = await User.findOne({ userId: req.user.userId });
  if (!user || !user.totpSecret) {
    return res.status(400).json({ error: '2FA not set up', code: 'NO_2FA_SETUP' });
  }

  const valid = authenticator.verify({ token, secret: user.totpSecret });
  if (!valid) return res.status(401).json({ error: 'Invalid code', code: 'INVALID_TOTP' });

  user.totpEnabled = true;
  await user.save();
  res.json({ success: true });
});

router.post('/2fa/disable', authMiddleware, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token required', code: 'MISSING_TOKEN' });

  const user = await User.findOne({ userId: req.user.userId });
  if (!user || !user.totpEnabled) {
    return res.status(400).json({ error: '2FA not enabled', code: 'NO_2FA' });
  }

  const valid = authenticator.verify({ token, secret: user.totpSecret });
  if (!valid) return res.status(401).json({ error: 'Invalid code', code: 'INVALID_TOTP' });

  user.totpEnabled = false;
  user.totpSecret = undefined;
  await user.save();
  res.json({ success: true });
});

router.delete('/account', authMiddleware, async (req, res) => {
  const { username } = req.body;
  const user = await User.findOne({ userId: req.user.userId });
  if (!user) return res.status(404).json({ error: 'User not found', code: 'USER_NOT_FOUND' });

  if (username !== user.username) {
    return res.status(400).json({ error: 'Username does not match', code: 'USERNAME_MISMATCH' });
  }

  const files = await File.find({ userId: user.userId });
  const limit = pLimit(2);
  const channelId = process.env.DISCORD_CHANNEL_ID;

  for (const file of files) {
    const deleteTasks = file.chunkMessageIds.map((msgId) =>
      limit(async () => {
        try {
          const channel = await client.channels.fetch(channelId);
          const msg = await channel.messages.fetch(msgId);
          await msg.delete();
        } catch {}
      })
    );
    await Promise.all(deleteTasks);
  }

  if (user.avatarMessageId) {
    try {
      const avatarChannel = await client.channels.fetch(process.env.DISCORD_AVATAR_CHANNEL_ID);
      const msg = await avatarChannel.messages.fetch(user.avatarMessageId);
      await msg.delete();
    } catch {}
  }

  await File.deleteMany({ userId: user.userId });
  await ShareLink.deleteMany({ userId: user.userId });
  await BulkShareLink.deleteMany({ userId: user.userId });
  await RefreshToken.deleteMany({ userId: user.userId });
  await User.deleteOne({ userId: user.userId });

  res.clearCookie('vault_refresh', { path: '/' });
  res.json({ success: true });
});

router.get('/google', passport.authenticate('google', { scope: ['profile', 'email'], session: false }));

router.get('/google/callback', (req, res, next) => {
  passport.authenticate('google', { session: false }, async (err, user) => {
    if (err || !user) {
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      return res.redirect(`${frontendUrl}/login?auth=failed`);
    }

    const accessToken = issueAccessToken(user);
    await issueRefreshToken(user.userId, res, req.headers['user-agent']);

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/?auth=success`);
  })(req, res, next);
});

module.exports = router;
