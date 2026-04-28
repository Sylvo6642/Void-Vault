const mongoose = require('mongoose');

const bulkShareLinkSchema = new mongoose.Schema({
  shareToken: { type: String, unique: true, index: true },
  userId: String,
  fileIds: [String],
  isPasswordProtected: { type: Boolean, default: false },
  linkPasswordHash: String,
  expiresAt: Date,
  isRevoked: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model('BulkShareLink', bulkShareLinkSchema);
