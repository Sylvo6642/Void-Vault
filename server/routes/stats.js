const express = require('express');
const File = require('../models/File');
const ShareLink = require('../models/ShareLink');
const authMiddleware = require('../middleware/auth');
const { client } = require('../../bot/index');

const router = express.Router();

router.get('/overview', authMiddleware, async (req, res) => {
  const userId = req.user.userId;
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const [totalFiles, storageAgg, activeShareLinks, uploadsThisMonth] = await Promise.all([
    File.countDocuments({ userId, status: 'complete' }),
    File.aggregate([
      { $match: { userId, status: 'complete' } },
      { $group: { _id: null, total: { $sum: '$totalSize' } } },
    ]),
    ShareLink.countDocuments({ userId, isRevoked: false, expiresAt: { $gt: now } }),
    File.countDocuments({ userId, status: 'complete', uploadedAt: { $gte: startOfMonth } }),
  ]);

  res.json({
    totalFiles,
    totalStorageBytes: storageAgg[0]?.total || 0,
    activeShareLinks,
    uploadsThisMonth,
  });
});

router.get('/uploads-over-time', authMiddleware, async (req, res) => {
  const userId = req.user.userId;
  const days = parseInt(req.query.days) || 30;
  const since = new Date();
  since.setDate(since.getDate() - days);
  since.setHours(0, 0, 0, 0);

  const agg = await File.aggregate([
    { $match: { userId, status: 'complete', uploadedAt: { $gte: since } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$uploadedAt' } },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const countMap = {};
  for (const row of agg) {
    countMap[row._id] = row.count;
  }

  const result = [];
  const cursor = new Date(since);
  const today = new Date();
  today.setHours(23, 59, 59, 999);

  while (cursor <= today) {
    const key = cursor.toISOString().slice(0, 10);
    result.push({ date: key, count: countMap[key] || 0 });
    cursor.setDate(cursor.getDate() + 1);
  }

  res.json(result);
});

router.get('/storage-by-type', authMiddleware, async (req, res) => {
  const userId = req.user.userId;

  const agg = await File.aggregate([
    { $match: { userId, status: 'complete' } },
    {
      $addFields: {
        category: {
          $switch: {
            branches: [
              { case: { $regexMatch: { input: '$mimeType', regex: /^video\// } }, then: 'video' },
              { case: { $regexMatch: { input: '$mimeType', regex: /^image\// } }, then: 'image' },
              { case: { $regexMatch: { input: '$mimeType', regex: /^audio\// } }, then: 'audio' },
              {
                case: {
                  $in: ['$mimeType', [
                    'application/pdf',
                    'application/msword',
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    'application/vnd.ms-excel',
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'application/vnd.ms-powerpoint',
                    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                    'text/plain',
                    'text/csv',
                    'text/markdown',
                  ]],
                },
                then: 'document',
              },
            ],
            default: 'other',
          },
        },
      },
    },
    { $group: { _id: '$category', bytes: { $sum: '$totalSize' } } },
    { $sort: { bytes: -1 } },
  ]);

  res.json(agg.map((r) => ({ type: r._id, bytes: r.bytes })));
});

router.get('/health/discord', authMiddleware, async (req, res) => {
  try {
    const channelId = process.env.DISCORD_CHANNEL_ID;
    await client.channels.fetch(channelId);
    const masked = channelId.slice(0, 3) + '***' + channelId.slice(-3);
    res.json({ connected: true, channelId: masked });
  } catch {
    res.json({ connected: false, channelId: null });
  }
});

module.exports = router;
