'use strict';

const MIN_PASSWORD_LENGTH = 15;
const MAX_PASSWORD_LENGTH = 1024;

// Exact matches only. Normalization is used for the comparison, never for storage.
const COMMON_PASSWORDS = new Set(require('./common-passwords.json'));

function isAllowedNewPassword(password) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH ||
      Array.from(password).length < MIN_PASSWORD_LENGTH) return false;
  return !COMMON_PASSWORDS.has(password.normalize('NFKC').trim().toLowerCase());
}

const PASSWORD_POLICY_MESSAGE = `استخدم كلمة مرور غير شائعة طولها ${MIN_PASSWORD_LENGTH} حرفًا على الأقل.`;

module.exports = { isAllowedNewPassword, PASSWORD_POLICY_MESSAGE };
