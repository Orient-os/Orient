'use strict';
const test = require('node:test');
const { createPostgresTestContext } = require('../helpers/postgres-test-context');
const { cases } = require('../helpers/project-confirmation');

test('PostgreSQL project outcome confirmation', async t => {
  const ctx = await createPostgresTestContext({ prefix: 'confirmation' });
  try {
    await ctx.persistence.initialize();
    await cases(t, ctx.persistence, { withoutReviewStore: true });
  } finally { await ctx.close(); }
});
