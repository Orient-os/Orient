'use strict';

const MIN_PASSWORD_LENGTH = 15;
const MIN_OWNER_PASSWORD_LENGTH = 16;
const MAX_PASSWORD_LENGTH = 1024;

// Exact matches only. Normalization is used for the comparison, never for storage.
const COMMON_PASSWORDS = new Set(require('./common-passwords.json'));

function isAllowedNewPassword(password, minimumLength = MIN_PASSWORD_LENGTH) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH ||
      Array.from(password).length < minimumLength) return false;
  return !COMMON_PASSWORDS.has(password.normalize('NFKC').trim().toLowerCase());
}

function isAllowedNewOwnerPassword(password) {
  return isAllowedNewPassword(password, MIN_OWNER_PASSWORD_LENGTH);
}

function renderPasswordPolicy(html) {
  return html.replaceAll('{{MIN_PASSWORD_LENGTH}}', String(MIN_PASSWORD_LENGTH))
    .replaceAll('{{MIN_OWNER_PASSWORD_LENGTH}}', String(MIN_OWNER_PASSWORD_LENGTH));
}

const PASSWORD_POLICY_MESSAGE = `استخدم كلمة مرور غير شائعة طولها ${MIN_PASSWORD_LENGTH} حرفًا على الأقل.`;

const OWNER_PASSWORD_POLICY_MESSAGE = `استخدم كلمة مرور غير شائعة طولها ${MIN_OWNER_PASSWORD_LENGTH} حرفًا على الأقل.`;

module.exports = {
  MIN_OWNER_PASSWORD_LENGTH,
  isAllowedNewPassword,
  isAllowedNewOwnerPassword,
  PASSWORD_POLICY_MESSAGE,
  OWNER_PASSWORD_POLICY_MESSAGE,
  renderPasswordPolicy
};
