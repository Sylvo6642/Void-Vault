const mongoose = require('mongoose');

const shareLinkSchema = new mongoose.Schema({
  shareId: { type: String, unique: true, index: true },
  shareToken: { type: String, unique: true, index: true },
  fileId: { type: String, index: true },
  userId: String,
  expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },
  revokedAt: Date,
  isRevoked: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  downloadCount: { type: Number, default: 0 },
  isPasswordProtected: { type: Boolean, default: false },
  linkPasswordHash: String,
});

module.exports = mongoose.model('ShareLink', shareLinkSchema);
