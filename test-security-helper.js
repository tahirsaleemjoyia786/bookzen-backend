// Shared fake auth for assistant/laptop backend tests only.
// These are not real tokens or secrets and production never imports
// this file. server.js receives the fake verifier only when a test
// explicitly passes testOptions().

const crypto = require('crypto');

const META_TEST_SECRET = 'bookzen-local-test-meta-secret';
const PHONE_BY_TOKEN = {
  admin: '+920000000000',
  owner: '+920000000001',
  staff: '+920000000002',
  'new-owner': '+920000000200',
  'other-owner': '+920000000201',
  unknown: '+920000000999',
};

async function verifyIdToken(token) {
  const phone = PHONE_BY_TOKEN[token];
  if (!phone) throw new Error('fake test token rejected');
  return { uid: `test-${token}`, phone };
}

function testOptions(overrides = {}) {
  return {
    verifyIdToken,
    metaAppSecret: META_TEST_SECRET,
    ...overrides,
  };
}

function authHeaders(token = 'admin') {
  return { Authorization: `Bearer ${token}` };
}

function signedMetaHeaders(rawBody, secret = META_TEST_SECRET) {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Hub-Signature-256': `sha256=${signature}`,
  };
}

module.exports = {
  META_TEST_SECRET,
  testOptions,
  authHeaders,
  signedMetaHeaders,
};