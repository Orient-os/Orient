'use strict';

// No artifact from a reviewed, reproducible native build has been approved.
// This gate is deliberately NOT a user-selectable hash or a source-code digest.
// A separate reviewed change must add an exact binary digest and safe execution
// binding before a production caller can launch anything.
const PINNED_BINARY_SHA256 = null;

function launchLocalIsolationProbe() {
  if (arguments.length !== 0) {
    return Object.freeze({ status: 'UNAVAILABLE', code: 'LOCAL_ISOLATION_REQUEST_INVALID' });
  }
  if (PINNED_BINARY_SHA256 === null) {
    return Object.freeze({ status: 'UNAVAILABLE', code: 'LOCAL_ISOLATION_ARTIFACT_UNPINNED' });
  }
  // Fail closed even if a future edit changes just the constant.
  return Object.freeze({ status: 'UNAVAILABLE', code: 'LOCAL_ISOLATION_LAUNCH_DISABLED' });
}

module.exports = Object.freeze({ launchLocalIsolationProbe });
