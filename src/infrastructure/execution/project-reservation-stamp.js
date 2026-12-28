'use strict';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validId = value => typeof value === 'string' && value.length === 36 && uuid.test(value);
const validRevision = value => Number.isSafeInteger(value) && value > 0;

function reservationStamp(epoch, id, revision) {
  if (!validId(epoch) || !validId(id) || !validRevision(revision)) {
    throw new Error('Invalid reservation version');
  }
  return 'r1:' + epoch + ':' + id + ':' + revision;
}

function validStamp(value) {
  if (typeof value !== 'string' || value.length < 78 || value.length > 93) return false;
  const parts = value.split(':');
  if (parts.length !== 4 || parts[0] !== 'r1') return false;
  const [, epoch, id, digits] = parts;
  const revision = Number(digits);
  return validId(epoch) && validId(id) && validRevision(revision) && String(revision) === digits;
}

module.exports = { validId, validRevision, reservationStamp, validStamp };
