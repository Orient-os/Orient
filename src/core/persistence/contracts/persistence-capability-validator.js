'use strict';

const {
  PERSISTENCE_CONTRACT_VERSION,
  CAPABILITY_STATUS,
  CORE_GUARANTEES
} = require('./persistence-capability.constants');
const PROFILE_REQUIREMENTS = require('./persistence-profile-requirements');
const { getPersistenceManifest } = require('../../../infrastructure/persistence/manifests/persistence-manifest-registry');
const PersistenceCapabilityError = require('./persistence-capability-errors');
const { getPersistenceGuaranteeEvidence, getPersistenceCapabilityGuaranteeEvidence } = require('./persistence-guarantee-evidence');

const TRUSTED_CONTRACTS = new WeakSet();

function fail(code, message, details = {}) {
  throw new PersistenceCapabilityError({ code, message, ...details });
}

function validateManifestShape(manifest, profile) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      typeof manifest.adapter !== 'string' ||
      typeof manifest.contractVersion !== 'string' ||
      !Array.isArray(manifest.guarantees) ||
      !manifest.capabilities || typeof manifest.capabilities !== 'object' ||
      Array.isArray(manifest.capabilities)) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'Persistence manifest has an invalid shape', {
      adapter: manifest?.adapter, profile, phase: 'preflight', expected: 'valid-manifest'
    });
  }

  if (manifest.contractVersion !== PERSISTENCE_CONTRACT_VERSION) {
    fail('PERSISTENCE_CONTRACT_VERSION_UNSUPPORTED', 'Persistence contract version is not supported', {
      adapter: manifest.adapter, profile, phase: 'preflight',
      expected: PERSISTENCE_CONTRACT_VERSION, actual: manifest.contractVersion
    });
  }

  if (new Set(manifest.guarantees).size !== manifest.guarantees.length ||
      manifest.guarantees.some(value => typeof value !== 'string' || !value)) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'Persistence manifest contains invalid guarantee declarations', {
      adapter: manifest.adapter, profile, phase: 'preflight', expected: 'unique-non-empty-guarantees'
    });
  }

  for (const [name, entry] of Object.entries(manifest.capabilities)) {
    if (!entry || !Object.values(CAPABILITY_STATUS).includes(entry.status) ||
        !Array.isArray(entry.guarantees) || !Array.isArray(entry.interfaces) ||
        new Set(entry.guarantees).size !== entry.guarantees.length ||
        entry.guarantees.some(value => typeof value !== 'string' || !value)) {
      fail('PERSISTENCE_MANIFEST_INVALID', 'Persistence capability declaration is invalid', {
        adapter: manifest.adapter, profile, phase: 'preflight', capability: name,
        expected: 'status-guarantees-and-interface-arrays'
      });
    }
    const validInterface = value =>
      typeof value === 'string' &&
      /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(value);
    if (new Set(entry.interfaces).size !== entry.interfaces.length ||
        entry.interfaces.some(value => !validInterface(value)) ||
        (entry.status === CAPABILITY_STATUS.SUPPORTED && entry.interfaces.length === 0)) {
      fail('PERSISTENCE_MANIFEST_INVALID', 'Persistence capability must declare unique, valid required interfaces when supported', {
        adapter: manifest.adapter, profile, phase: 'preflight', capability: name,
        expected: 'supported-capability-with-unique-repository-method-paths',
        actual: entry.interfaces
      });
    }
  }
}

function resolvePersistenceCapabilities({ adapter, profile = 'local', enabledCapabilities = [] } = {}) {
  const manifest = getPersistenceManifest(adapter);
  const requirements = PROFILE_REQUIREMENTS[profile];

  if (!manifest) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'No trusted persistence manifest is registered for this adapter', {
      adapter, profile, phase: 'preflight', expected: 'registered-adapter'
    });
  }
  if (!requirements) {
    fail('PERSISTENCE_PROFILE_INCOMPATIBLE', 'Persistence profile is not registered', {
      adapter, profile, phase: 'preflight', expected: Object.keys(PROFILE_REQUIREMENTS)
    });
  }
  if (!Array.isArray(enabledCapabilities) ||
      enabledCapabilities.some(value => typeof value !== 'string' || !value) ||
      new Set(enabledCapabilities).size !== enabledCapabilities.length) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'Enabled persistence capabilities must be a list of names', {
      adapter, profile, phase: 'preflight', expected: 'unique-array-of-capability-names'
    });
  }

  validateManifestShape(manifest, profile);
  if (manifest.adapter !== adapter) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'Trusted manifest adapter identity does not match the selected adapter', {
      adapter, profile, phase: 'preflight', expected: adapter, actual: manifest.adapter
    });
  }

  for (const requested of enabledCapabilities) {
    if (!Object.prototype.hasOwnProperty.call(requirements.optionalCapabilities, requested)) {
      fail('PERSISTENCE_CAPABILITY_MISSING', 'Requested persistence capability is not defined by this profile', {
        adapter, profile, phase: 'preflight', capability: requested,
        expected: Object.keys(requirements.optionalCapabilities), actual: requested
      });
    }
  }

  for (const guarantee of requirements.requiredGuarantees) {
    if (!manifest.guarantees.includes(guarantee)) {
      fail('PERSISTENCE_GUARANTEE_UNSATISFIED', 'A required persistence guarantee is not declared', {
        adapter, profile, phase: 'preflight', guarantee,
        expected: 'declared-and-proven', actual: 'missing'
      });
    }
  }

  const guaranteeEvidence = getPersistenceGuaranteeEvidence(adapter, requirements.requiredGuarantees);
  if (!guaranteeEvidence) {
    fail('PERSISTENCE_GUARANTEE_EVIDENCE_MISSING', 'A required persistence guarantee has no adapter-specific behavioral evidence mapping', {
      adapter, profile, phase: 'preflight',
      expected: requirements.requiredGuarantees,
      actual: Object.keys(guaranteeEvidence || {})
    });
  }

  const resolved = {};
  for (const [name, policy] of Object.entries(requirements.optionalCapabilities)) {
    const declaration = manifest.capabilities[name] || {
      status: CAPABILITY_STATUS.UNSUPPORTED, guarantees: [], interfaces: []
    };
    const requested = enabledCapabilities.includes(name);

    if (requested && declaration.status === CAPABILITY_STATUS.UNSUPPORTED) {
      fail('PERSISTENCE_CAPABILITY_MISSING', 'An enabled persistence capability is unsupported', {
        adapter, profile, phase: 'preflight', capability: name,
        expected: CAPABILITY_STATUS.SUPPORTED, actual: declaration.status
      });
    }

    const requiredGuarantees = policy.requiredGuarantees;
    if (!Array.isArray(requiredGuarantees) || requiredGuarantees.length === 0 ||
        requiredGuarantees.some(value => typeof value !== 'string' || !value) ||
        new Set(requiredGuarantees).size !== requiredGuarantees.length) {
      fail('PERSISTENCE_PROFILE_INCOMPATIBLE', 'Optional capability has no valid profile guarantee requirements', {
        adapter, profile, phase: 'preflight', capability: name,
        expected: 'non-empty-unique-required-guarantees'
      });
    }

    if (requested && declaration.status === CAPABILITY_STATUS.DEGRADED && !policy.degradationAllowed) {
      fail('PERSISTENCE_GUARANTEE_UNSATISFIED', 'The profile does not permit this capability to run degraded', {
        adapter, profile, phase: 'preflight', capability: name,
        expected: CAPABILITY_STATUS.SUPPORTED, actual: declaration.status
      });
    }

    let capabilityGuaranteeEvidence = Object.freeze({});
    if (requested) {
      for (const guarantee of requiredGuarantees) {
        if (!declaration.guarantees.includes(guarantee)) {
          fail('PERSISTENCE_GUARANTEE_UNSATISFIED', 'An enabled persistence capability does not declare a profile-required guarantee', {
            adapter, profile, phase: 'preflight', capability: name, guarantee,
            expected: 'declared-and-proven', actual: 'missing'
          });
        }
      }
      capabilityGuaranteeEvidence = getPersistenceCapabilityGuaranteeEvidence(adapter, name, requiredGuarantees);
      if (!capabilityGuaranteeEvidence) {
        fail('PERSISTENCE_GUARANTEE_EVIDENCE_MISSING', 'An enabled persistence capability has no adapter-specific behavioral evidence mapping', {
          adapter, profile, phase: 'preflight', capability: name,
          expected: requiredGuarantees, actual: 'missing'
        });
      }
    }

    resolved[name] = Object.freeze({
      status: declaration.status,
      enabled: requested && (
        declaration.status === CAPABILITY_STATUS.SUPPORTED ||
        (declaration.status === CAPABILITY_STATUS.DEGRADED && policy.degradationAllowed)
      ),
      requiredGuarantees: Object.freeze([...requiredGuarantees]),
      guarantees: declaration.guarantees,
      guaranteeEvidence: capabilityGuaranteeEvidence,
      interfaces: declaration.interfaces
    });
  }

  const contract = Object.freeze({
    adapter,
    profile,
    contractVersion: manifest.contractVersion,
    guarantees: manifest.guarantees,
    guaranteeEvidence,
    capabilities: Object.freeze(resolved)
  });
  TRUSTED_CONTRACTS.add(contract);
  return contract;
}

function verifyPersistenceAdapter({ adapter, persistence, resolved, phase = 'pre-initialization' } = {}) {
  if (!TRUSTED_CONTRACTS.has(resolved)) {
    fail('PERSISTENCE_CAPABILITY_CONTRACT_REQUIRED', 'Adapter verification requires a trusted preflight contract', {
      adapter, profile: resolved?.profile, phase,
      expected: 'trusted-preflight-contract', actual: 'untrusted-or-missing'
    });
  }
  if (resolved.adapter !== adapter || resolved.contractVersion !== PERSISTENCE_CONTRACT_VERSION) {
    fail('PERSISTENCE_MANIFEST_INVALID', 'Preflight contract identity does not match the constructed adapter', {
      adapter, profile: resolved.profile, phase,
      expected: { adapter, contractVersion: PERSISTENCE_CONTRACT_VERSION },
      actual: { adapter: resolved.adapter, contractVersion: resolved.contractVersion }
    });
  }

  const requiredInterfaces = {
    executions: ['findById', 'insert', 'update'],
    events: ['append'],
    idempotency: ['begin', 'complete', 'fail']
  };

  for (const [repositoryName, methods] of Object.entries(requiredInterfaces)) {
    const repository = persistence?.[repositoryName];
    for (const method of methods) {
      if (typeof repository?.[method] !== 'function') {
        fail('PERSISTENCE_CAPABILITY_MISMATCH', 'Constructed persistence adapter does not implement its required runtime interface', {
          adapter, profile: resolved?.profile, phase,
          capability: repositoryName, guarantee: method,
          expected: 'function', actual: typeof repository?.[method]
        });
      }
    }
  }

  if (resolved.capabilities?.['execution.atomicCommit']?.status === CAPABILITY_STATUS.SUPPORTED &&
      typeof persistence?.commitExecutionAggregate !== 'function') {
    fail('PERSISTENCE_CAPABILITY_MISMATCH', 'Constructed persistence adapter does not implement atomic execution aggregate commits', {
      adapter, profile: resolved?.profile, phase,
      capability: 'execution.atomicCommit',
      guarantee: 'commitExecutionAggregate',
      expected: 'function', actual: typeof persistence?.commitExecutionAggregate
    });
  }

  const hasRuntimeInterface = interfaceName => {
    if (interfaceName.startsWith('persistence.')) {
      const method = interfaceName.slice('persistence.'.length);
      return typeof persistence?.[method] === 'function';
    }
    const [repositoryName, method] = interfaceName.split('.');
    return typeof persistence?.[repositoryName]?.[method] === 'function';
  };

  for (const [name, entry] of Object.entries(resolved?.capabilities || {})) {
    if (!entry.enabled) continue;
    for (const interfaceName of entry.interfaces || []) {
      if (!hasRuntimeInterface(interfaceName)) {
        const [repositoryName, method] = interfaceName.split('.');
        const actual = interfaceName.startsWith('persistence.')
          ? typeof persistence?.[method]
          : typeof persistence?.[repositoryName]?.[method];
        fail('PERSISTENCE_CAPABILITY_MISMATCH', 'Enabled persistence capability is missing a required runtime interface', {
          adapter, profile: resolved.profile, phase,
          capability: name, guarantee: interfaceName,
          expected: 'function', actual
        });
      }
    }
  }

  const guaranteeVerification = Object.fromEntries(
    Object.entries(resolved?.guaranteeEvidence || {}).map(([guarantee, evidence]) => [guarantee, Object.freeze({
      status: 'unverified',
      evidence,
      reason: 'behavioral-evidence-is-linked-to-strict-ci-but-not-executed-at-runtime'
    })])
  );
  for (const [capabilityName, capability] of Object.entries(resolved?.capabilities || {})) {
    if (!capability.enabled) continue;
    for (const [guarantee, evidence] of Object.entries(capability.guaranteeEvidence || {})) {
      guaranteeVerification[capabilityName + ':' + guarantee] = Object.freeze({
        status: 'unverified',
        evidence,
        reason: 'behavioral-evidence-is-linked-to-strict-ci-but-not-executed-at-runtime'
      });
    }
  }

  const verified = Object.freeze({
    ...resolved,
    interfacesVerified: true,
    guaranteesVerified: false,
    guaranteeVerification: Object.freeze(guaranteeVerification)
  });
  TRUSTED_CONTRACTS.add(verified);
  return verified;
}

function getCoreGuarantees() {
  return [...CORE_GUARANTEES];
}

module.exports = { resolvePersistenceCapabilities, verifyPersistenceAdapter, getCoreGuarantees, isTrustedPersistenceContract: contract => TRUSTED_CONTRACTS.has(contract) };
