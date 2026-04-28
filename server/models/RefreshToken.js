const mongoose = require('mongoose');

const refreshTokenSchema = new mongoose.Schema({
  token: { type: String, unique: true, index: true },
  userId: { type: String, index: true },
  expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },
  createdAt: { type: Date, default: Date.now },
  userAgent: String,
});

module.exports = mongoose.model('RefreshToken', refreshTokenSchema);
