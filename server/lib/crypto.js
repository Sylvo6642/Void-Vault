const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

function getKey() {
  const hex = process.env.SERVER_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('SERVER_ENCRYPTION_KEY must be exactly 64 hex chars (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

function serverEncrypt(buffer) {
  const key = getKey();
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]);
}

function serverDecrypt(buffer) {
  const key = getKey();
  const iv = buffer.subarray(0, IV_LEN);
  const authTag = buffer.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = buffer.subarray(IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

module.exports = { serverEncrypt, serverDecrypt };
