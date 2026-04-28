const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  userId: { type: String, unique: true, index: true },
  email: { type: String, unique: true, index: true, lowercase: true, trim: true },
  username: { type: String, unique: true, index: true, trim: true },
  passwordHash: String,
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  createdAt: { type: Date, default: Date.now },
  lastLoginAt: Date,
  avatarMessageId: String,
  googleId: { type: String, sparse: true, index: true },
  authProvider: { type: String, enum: ['local', 'google'], default: 'local' },
  isEncryptionEnabled: { type: Boolean, default: true },
  totpSecret: String,
  totpEnabled: { type: Boolean, default: false },
  defaultShareExpiry: { type: String, enum: ['1h', '6h', '24h', '7d', 'never'], default: '24h' },
  showProfileOnShare: { type: Boolean, default: false },
});

module.exports = mongoose.model('User', userSchema);
