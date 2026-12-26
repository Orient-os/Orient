'use strict';
const { validId } = require('../../../core/conversations/conversation-aggregate');
const { validDraft } = require('../../../core/runtime/personal-draft');
const { workspaceKind, validCommand } = require('../../../core/runtime/personal-workspace');
const { exact } = require('./user-answer-commands');

function validate(body) {
  const invalid = 'USER_JSON_INVALID';
  if (workspaceKind(body.kind)) return validCommand(body) ? null : invalid;
  if (body.kind === 'history') {
    return exact(body, ['kind']) ||
      (exact(body, ['kind', 'cursor']) && body.cursor.length > 0 && body.cursor.length <= 2048)
      ? null
      : invalid;
  }
  if (body.kind === 'open') {
    return exact(body, ['kind', 'conversationId']) && validId(body.conversationId) ? null : invalid;
  }
  if (!exact(body, ['kind', 'input', body.kind === 'calendar' ? 'start' : 'lang'])) return invalid;
  return validDraft(body) ? null : 'CONVERSATION_INPUT_INVALID';
}

// The caller has already checked the user, CSRF token, session, init proof
// and lifecycle lease. Never take the principal from request data.
function respond({ store, p, body, personalDraft, result }) {
  if (workspaceKind(body.kind)) {
    const { status, code, ...fields } = store.workspace(p, body);
    return result(status, code, fields);
  }
  if (body.kind === 'history') {
    const page = store.listOwn(p, { limit: 50, cursor: body.cursor ?? null });
    return result(200, 'PERSONAL_HISTORY', { items: page.conversations, nextCursor: page.nextCursor });
  }
  if (body.kind === 'open') {
    const item = store.readOwn(p, body.conversationId);
    if (!item) return result(404, 'CONVERSATION_NOT_FOUND');
    const turns = item.turns.slice(-50).map((turn) => ({
      input: turn.input,
      state: turn.state,
      ...(turn.failureCode === 'LOCAL_MODEL_NOT_READY' ? { failureCode: turn.failureCode } : {}),
      ...(turn.state === 'COMPLETED' ? { answer: turn.answer } : {})
    }));
    return result(200, 'PERSONAL_CONVERSATION', { turns, truncated: item.turns.length > turns.length });
  }
  return result(200, 'PERSONAL_DRAFT', { text: personalDraft(p, body) });
}
module.exports = { validate, respond };
