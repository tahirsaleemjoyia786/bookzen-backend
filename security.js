// BookZen security helpers (M2, 2026-12-16).
// No secret values live in this file. META_APP_SECRET is read by
// server.js from Railway Variables only.

const crypto = require('crypto');

// Meta signs every WhatsApp webhook POST as:
//   X-Hub-Signature-256: sha256=<HMAC-SHA256 hex>
// The HMAC must be calculated over the exact raw bytes Meta sent.
// Parsing JSON and stringifying it again can change spacing/unicode
// and make a real message fail verification.
function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!Buffer.isBuffer(rawBody) || !appSecret) return false;
  if (typeof signatureHeader !== 'string') return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;

  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest();
  const received = Buffer.from(match[1], 'hex');
  return received.length === expected.length
    && crypto.timingSafeEqual(received, expected);
}

// Constant-time text comparison for Meta's GET verify token.
function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// Firebase ID tokens travel only in this header:
//   Authorization: Bearer <token>
function bearerToken(req) {
  const header = req && req.headers && req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

module.exports = { verifyMetaSignature, safeEqualText, bearerToken };