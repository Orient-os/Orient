const { validateTransition } = require('../project-confirmation');

class IdempotencyStore {
  constructor({ repository = null } = {}) {
    this.repository = repository;
    this.records = new Map();
  }

  buildKey({
    executionId,
    step,
    tool,
    planRevision = 1,
    operationId = null,
    tenantId = null
  } = {}) {
    if (!executionId) {
      throw new TypeError(
        'executionId is required'
      );
    }

    if (!Number.isInteger(step) || step < 1) {
      throw new TypeError(
        'step must be a positive integer'
      );
    }

    if (!tool || typeof tool !== 'string') {
      throw new TypeError(
        'tool is required'
      );
    }

    return operationId || `${executionId}:plan-${planRevision}:step-${step}:${tool}`;
  }

  has(key) {
    return Boolean(this.get(key));
  }

  get(key, tenantId = null, persistencePrincipal = null) {
    if (this.repository) {
      return this.repository.findByKey(key, { tenantId, persistencePrincipal });
    }

    return this.records.get(key) || null;
  }

  begin({
    executionId,
    step,
    tool,
    planRevision = 1,
    operationId = null,
    persistencePrincipal = null,
    tenantId = null
  } = {}) {
    const key =
      this.buildKey({
        executionId,
        step,
        tool,
        planRevision,
        operationId,
        tenantId
      });

    if (this.repository) {
      return this.repository.begin({
        executionId,
        step,
        tool,
        planRevision,
        operationId,
        tenantId,
        persistencePrincipal
      });
    }

    const existing =
      this.records.get(key);

    if (existing) {
      return {
        created: false,
        key,
        record: existing
      };
    }

    const record = {
      key,
      executionId,
      step,
      tool,
      planRevision,
      operationId,
      tenantId,
      status: 'running',
      result: null,
      error: null,
      startedAt:
        new Date().toISOString(),
      completedAt: null
    };

    this.records.set(
      key,
      record
    );

    return {
      created: true,
      key,
      record
    };
  }

  async complete(key, result, tenantId = null, expected = null, persistencePrincipal = null) {
    if (this.repository) {
      const record = await this.repository.complete(key, result, { tenantId, expected, persistencePrincipal });
      if (expected) validateTransition(record, expected, 'completed', result);
      if (!record) throw new Error('Idempotency record not found');
      return record;
    }

    const record =
      this.records.get(key);

    if (!record) {
      throw new Error(
        'Idempotency record not found'
      );
    }

    record.status = 'completed';
    record.result = result;
    record.completedAt =
      new Date().toISOString();

    return record;
  }

  async fail(key, error, tenantId = null, expected = null, persistencePrincipal = null) {
    if (this.repository) {
      const record = await this.repository.fail(key, error, { tenantId, expected, persistencePrincipal });
      if (expected) validateTransition(record, expected, 'failed', error);
      if (!record) throw new Error('Idempotency record not found');
      return record;
    }

    const record =
      this.records.get(key);

    if (!record) {
      throw new Error(
        'Idempotency record not found'
      );
    }

    record.status = 'failed';

    record.error = {
      code:
        error?.code ||
        'EXECUTION_FAILED',
      message:
        error?.message ||
        String(error || '')
    };

    record.completedAt =
      new Date().toISOString();

    return record;
  }

  delete(key, tenantId = null) {
    if (this.repository) {
      return this.repository.delete(key, { tenantId });
    }

    return this.records.delete(key);
  }

  clear() {
    if (this.repository) {
      return this.repository.clear();
    }

    this.records.clear();
  }

  size() {
    if (this.repository) {
      return this.repository.count();
    }

    return this.records.size;
  }
}

module.exports = IdempotencyStore;
