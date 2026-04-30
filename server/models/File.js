const mongoose = require('mongoose');

const fileSchema = new mongoose.Schema({
  fileId: { type: String, unique: true, index: true },
  userId: { type: String, required: true },
  originalName: String,
  mimeType: String,
  totalSize: Number,
  totalChunks: Number,
  chunkMessageIds: [String],
  chunkChannelIds: [String],
  status: {
    type: String,
    enum: ['pending', 'complete', 'failed'],
    default: 'pending',
  },
  isEncrypted: { type: Boolean, default: true },
  originalMimeType: String,
  thumbnail: String,
  uploadedAt: { type: Date, default: Date.now },
  fileHash: { type: String, index: true },
});

fileSchema.index({ status: 1 });
fileSchema.index({ userId: 1 });

module.exports = mongoose.model('File', fileSchema);
