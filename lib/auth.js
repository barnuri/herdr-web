'use strict';

const crypto = require('node:crypto');

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

// Optional `authToken` config: when set, every request needs `Authorization: Bearer <token>`.
// Both sides are hashed first so the constant-time compare sees equal-length buffers.
function isAuthorized(authToken, req) {
  if (!authToken) {
    return true;
  }
  const header = String(req.headers?.authorization || '');
  const match = /^Bearer (.+)$/i.exec(header);
  return match !== null && crypto.timingSafeEqual(digest(match[1]), digest(authToken));
}

module.exports = { isAuthorized };
