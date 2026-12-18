const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const AgentService = require('../../src/application/agent/agent.service');

function jsonPrincipal(userId = 'user-a', tenantId = 'tenant-a') {
  return createPersistencePrincipal({
    tenantId,
    userId,
    role: 'user',
    sessionId: `session-${userId}`
  });
}

function withJsonPrincipal(repository, persistencePrincipal) {
  if (!repository || typeof repository !== 'object') return repository;
  const principalForTenant = tenantId => tenantId && tenantId !== persistencePrincipal.tenantId
    ? jsonPrincipal(persistencePrincipal.userId, tenantId)
    : persistencePrincipal;
  return new Proxy(repository, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      if (['withLock', 'read', 'readRaw', 'write', 'normalize'].includes(property)) {
        return method.bind(target);
      }
      return (...args) => {
        if (property === 'recordDecision') {
          return method.apply(target, [
            ...args.slice(0, 3),
            args[3] || undefined,
            principalForTenant(args[2])
          ]);
        }
        if (property === 'consume') {
          return method.apply(target, [
            ...args.slice(0, 3),
            principalForTenant(args[2])
          ]);
        }
        const records = property === 'insert' || property === 'save' || property === 'append'
          ? [args[0]]
          : property === 'appendMany'
            ? (Array.isArray(args[0]) ? args[0] : [])
            : property === 'appendMissionEvent'
              ? [args[0]]
              : [];
        for (const record of records) {
          if (!record || typeof record !== 'object') continue;
          if (property === 'append' || property === 'appendMissionEvent') {
            record.userId = record.userId || persistencePrincipal.userId;
            if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
              record.data = { ...record.data, userId: record.data.userId || persistencePrincipal.userId };
            }
          } else if (property === 'appendMany') {
            record.userId = record.userId || persistencePrincipal.userId;
            if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
              record.data = { ...record.data, userId: record.data.userId || persistencePrincipal.userId };
            }
          } else if (property === 'save' && record.snapshot) {
            record.snapshot = {
              ...record.snapshot,
              userId: record.snapshot.userId || persistencePrincipal.userId
            };
          } else if (!record.userId && !record.metadata?.userId) {
            record.userId = persistencePrincipal.userId;
          }
        }
        const last = args[args.length - 1];
        const optionKeys = [
          'tenantId', 'persistencePrincipal', 'reason', 'workerPrincipal',
          'verify', 'includeUnowned', 'limit', 'now', 'leaseDurationMs'
        ];
        const hasOptions = last && typeof last === 'object' && !Array.isArray(last) &&
          optionKeys.some(key => Object.hasOwn(last, key));
        const options = hasOptions ? { ...last } : {};
        const callArgs = hasOptions
          ? [...args.slice(0, -1), {
            ...options,
            persistencePrincipal: options.persistencePrincipal ||
              principalForTenant(options.tenantId)
          }]
          : [...args, {
            ...options,
            persistencePrincipal
          }];
        return method.apply(target, callArgs);
      };
    }
  });
}

function withJsonPersistencePrincipal(persistence, persistencePrincipal) {
  if (!persistence || typeof persistence !== 'object') return persistence;
  persistence.executions = withJsonPrincipal(persistence.executions, persistencePrincipal);
  persistence.events = withJsonPrincipal(persistence.events, persistencePrincipal);
  persistence.approvals = withJsonPrincipal(persistence.approvals, persistencePrincipal);
  persistence.checkpoints = withJsonPrincipal(persistence.checkpoints, persistencePrincipal);
  return persistence;
}

function principalizedRepository(Repository, persistencePrincipal = jsonPrincipal()) {
  return function PrincipalizedRepository(...args) {
    return withJsonPrincipal(new Repository(...args), persistencePrincipal);
  };
}

function createAgentService(runtime, persistencePrincipal = jsonPrincipal()) {
  runtime.persistence = withJsonPersistencePrincipal(runtime.persistence, persistencePrincipal);
  const service = new AgentService(runtime);
  return new Proxy(service, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function' ||
          !['getFinalAnswer', 'streamFinalAnswer'].includes(property)) return method;
      return (executionId, options = {}) => method.call(
        target,
        executionId,
        {
          ...options,
          persistencePrincipal: options.persistencePrincipal || (
            persistencePrincipal.tenantId === target.runtime.tenantId
              ? persistencePrincipal
              : jsonPrincipal(persistencePrincipal.userId, target.runtime.tenantId)
          )
        }
      );
    }
  });
}

module.exports = {
  jsonPrincipal,
  withJsonPrincipal,
  withJsonPersistencePrincipal,
  principalizedRepository,
  createAgentService
};
