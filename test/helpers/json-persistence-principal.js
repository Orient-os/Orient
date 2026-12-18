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
  return new Proxy(repository, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      if (['withLock', 'read', 'readRaw', 'write', 'normalize'].includes(property)) {
        return method.bind(target);
      }
      return (...args) => {
        if (property === 'recordDecision') {
          return method.apply(target, [...args.slice(0, 4), persistencePrincipal]);
        }
        if (property === 'consume') {
          return method.apply(target, [...args.slice(0, 3), persistencePrincipal]);
        }
        const last = args[args.length - 1];
        const options = last && typeof last === 'object' && !Array.isArray(last)
          ? { ...last, persistencePrincipal }
          : { persistencePrincipal };
        const callArgs = last && typeof last === 'object' && !Array.isArray(last)
          ? [...args.slice(0, -1), options]
          : [...args, options];
        return method.apply(target, callArgs);
      };
    }
  });
}

function withJsonPersistencePrincipal(persistence, persistencePrincipal) {
  if (!persistence || typeof persistence !== 'object') return persistence;
  return {
    ...persistence,
    executions: withJsonPrincipal(persistence.executions, persistencePrincipal),
    events: withJsonPrincipal(persistence.events, persistencePrincipal),
    approvals: withJsonPrincipal(persistence.approvals, persistencePrincipal),
    checkpoints: withJsonPrincipal(persistence.checkpoints, persistencePrincipal)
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
  createAgentService
};
