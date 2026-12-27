'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ExecutionContext = require('../../../../src/core/execution/execution-context');
const { createRuntimeResponseV1 } = require('../../../../src/interfaces/http/contracts/runtime-response.v1');
const {
  createReviewState, readReviewState, assertReviewStateUnchanged, reviewReplayDecision,
  isOutcomePair, isRejectionCode, isOutcomeDecision
} = require('../../../../src/core/execution/execution-review-contract');

const reasons = ['outcome_unknown', 'reconciliation_conflict'];
const review = reason => createReviewState({ currentStatus: 'running', reason });

test('only a pre-effect rejection requires a decision code and other pairs require null', () => {
  const codes = ['authorization_denied', 'policy_blocked', 'validation_rejected', 'final_check_rejected'];
  for (const code of codes) {
    assert.equal(isOutcomeDecision('failed', 'rejected_before_effect', code), true);
    assert.equal(isOutcomeDecision('completed', 'rejected_before_effect', code), false);
  }
  for (const code of [undefined, null, '', 'intent_present', 'timeout', 0]) {
    assert.equal(isOutcomeDecision('failed', 'rejected_before_effect', code), false);
  }
  for (const [status, reason] of [['completed', 'verified'], ['failed', 'rolled_back'],
    ['needs_review', 'outcome_unknown'], ['needs_review', 'reconciliation_conflict']]) {
    assert.equal(isOutcomeDecision(status, reason, null), true);
    for (const code of [...codes, undefined, false, '']) {
      assert.equal(isOutcomeDecision(status, reason, code), false);
    }
  }
  assert.equal(isOutcomeDecision('rejected', 'rejected_before_effect', codes[0]), false);
  assert.equal(isOutcomeDecision('failed', 'unknown', null), false);
});

test('review creation cannot silently discard a rejection code', () => {
  for (const reason of reasons) {
    const request = { currentStatus: 'running', reason };
    assert.deepEqual(createReviewState({ ...request, decisionCode: null }), review(reason));
    for (const decisionCode of ['final_check_rejected', 'intent_present', false, '']) {
      assert.throws(() => createReviewState({ ...request, decisionCode }), { code: 'REVIEW_STATE_INVALID' });
      assert.throws(() => readReviewState({ ...review(reason), decisionCode }), { code: 'REVIEW_STATE_INVALID' });
    }
  }
});

test('the internal module has no imports, file system, process or environment references', () => {
  const source = readFileSync(require.resolve('../../../../src/core/execution/execution-review-contract'), 'utf8');
  // Check identifiers outside comments and quoted strings in this CommonJS module.
  const code = text => text.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, ' ');
  const forbidden = /\b(?:require|import|fs|child_process|process)\b/;
  assert.doesNotMatch(code("// require('x')\n/* fs.readFile */ 'process.env'"), forbidden);
  for (const sample of ["require('x')", "import('x')", 'fs.readFile()', 'child_process.exec()', 'process.env']) {
    assert.match(code(sample), forbidden);
  }
  assert.doesNotMatch(code(source), forbidden);
});

test('only the five contract pairs are defined, and storage failures are not outcomes', () => {
  const pairs = [
    ['needs_review', 'reconciliation_conflict'], ['needs_review', 'outcome_unknown'],
    ['completed', 'verified'], ['failed', 'rolled_back'], ['failed', 'rejected_before_effect']
  ];
  for (const status of ['needs_review', 'completed', 'failed', 'running', 'toString', undefined]) {
    for (const reason of [...pairs.map(pair => pair[1]), 'final_check_rejected', 'intent_present',
      'IDENTITY_CHECK_UNAVAILABLE', 'STATUS_UNCONFIRMED', 'VERIFIER_UNAVAILABLE', null, undefined]) {
      assert.equal(isOutcomePair(status, reason), pairs.some(([s, r]) => status === s && reason === r));
    }
  }
});

test('final refusal is a rejection code, while a prior intent never proves no effect', () => {
  for (const code of ['authorization_denied', 'policy_blocked', 'validation_rejected', 'final_check_rejected']) {
    assert.equal(isRejectionCode(code), true);
  }
  for (const code of ['intent_present', 'action.started', 'operation_receipt_missing',
    'rejected_before_effect', 'timeout', 'unknown', undefined, null, ['final_check_rejected']]) {
    assert.equal(isRejectionCode(code), false);
  }
});

for (const reason of reasons) {
  test('review state round-trips without authorizing retries for ' + reason, () => {
    const state = review(reason);
    assert.deepEqual(state, { version: 1, status: 'needs_review', reason, retryable: false });
    assert.ok(Object.isFrozen(state));
    const saved = JSON.parse(JSON.stringify(state));
    const restored = readReviewState(saved);
    assert.deepEqual(restored, state);
    assert.ok(Object.isFrozen(restored));
    assert.notEqual(restored, saved);
    const decision = reviewReplayDecision(saved);
    assert.deepEqual(decision, { allowed: false, retryable: false, reason: 'needs_review' });
    assert.ok(Object.isFrozen(decision));
  });
}

test('review is only defined for a running attempt with a supported reason', () => {
  for (const currentStatus of ['created', 'completed', 'failed', 'cancelled', 'needs_review', undefined]) {
    assert.throws(() => createReviewState({ currentStatus, reason: reasons[0] }),
      { code: 'REVIEW_STATE_INVALID_TRANSITION' });
  }
  for (const reason of ['verified', 'rolled_back', 'not_executed', 'conflict', null, undefined]) {
    assert.throws(() => review(reason), { code: 'REVIEW_STATE_INVALID' });
  }
});

test('only the exact persisted shape is accepted and accessors are never invoked', () => {
  const state = review(reasons[0]);
  const accessor = Object.defineProperty({ ...state }, 'reason', {
    get() { assert.fail('reader invoked an accessor'); }
  });
  const hidden = Object.defineProperty({ ...state }, 'extra', { value: true });
  const missing = { ...state };
  delete missing.retryable;
  for (const invalid of [null, [], accessor, hidden, missing, Object.create(state),
    { ...state, version: '1' }, { ...state, version: 2 }, { ...state, status: 'running' },
    { ...state, reason: 'not_executed' }, { ...state, retryable: true }, { ...state, retryable: 0 },
    { ...state, receiptRef: 'unverified' }, { ...state, [Symbol('extra')]: true }]) {
    assert.throws(() => readReviewState(invalid), { code: 'REVIEW_STATE_INVALID' });
    assert.throws(() => reviewReplayDecision(invalid), { code: 'REVIEW_STATE_INVALID' });
  }
});

test('a terminal attempt accepts an identical state but cannot change reason or outcome', () => {
  const state = review(reasons[0]);
  assert.deepEqual(assertReviewStateUnchanged(state, { ...state }), state);
  for (const next of [review(reasons[1]), { ...state, retryable: true }, { ...state, version: 2 },
    ...['running', 'completed', 'failed', 'cancelled'].map(status => ({ ...state, status }))]) {
    assert.throws(() => assertReviewStateUnchanged(state, next), { code: 'REVIEW_STATE_TERMINAL_CONFLICT' });
  }
});

test('review stays outside active execution, snapshot restore and the V1 response contract', () => {
  const status = 'needs_review';
  assert.equal(Object.values(ExecutionContext.STATUS).includes(status), false);
  const snapshot = new ExecutionContext({ requestId: 'review', input: 'fixture' }).snapshot();
  assert.throws(() => ExecutionContext.restore({ ...snapshot, status }),
    { code: 'EXECUTION_RESTORE_STATUS_UNSUPPORTED' });
  assert.throws(() => createRuntimeResponseV1({ taskId: 'review', status }),
    { code: 'RUNTIME_RESPONSE_INVALID' });
});
