'use strict';

// A personal task must have its own persisted execution ID. A storage key,
// legacy alias or freshly generated ID cannot identify a displayed task.
function hasPersonalTaskId(record) {
  return typeof record?.executionId === 'string' && /^[a-z0-9_-]{1,200}$/i.test(record.executionId);
}

module.exports = { hasPersonalTaskId };
