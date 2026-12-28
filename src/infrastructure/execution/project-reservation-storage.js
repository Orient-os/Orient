'use strict';

const { isDeepStrictEqual: equal } = require('node:util');
const { bindDirectory, jsonTransaction } = require('./project-reservation-local');
const { parseRecord, requireStorage, encode } = require('./project-reservation-values');

function snapshot(rows, scope, postgres = false) {
  requireStorage(Array.isArray(rows) && rows.length <= 1);
  if (!rows.length) return null;
  const [row] = rows;
  const data = parseRecord(row.payload, postgres);
  requireStorage(row.key === scope.operationId && row.status === data.status &&
    (!postgres || row.tenant_id === scope.tenantId));
  return data;
}

function classify(row, grant, decide) {
  requireStorage(row);
  const outcome = decide(row, grant);
  return outcome.next ? { kind: 'conflict' } : outcome;
}

function sqliteTransaction(db, guard, authorize, request, decide) {
  const { scope } = request;
  const key = scope.operationId;
  return guard(verify => {
    requireStorage(db.connection.isTransaction === false && db.query('PRAGMA synchronous')[0].synchronous >= 2);
    const outcome = db.transaction(() => {
      verify();
      const grant = authorize(request);
      const select = () => db.query('SELECT key, payload, status FROM idempotency WHERE key=?', [key]);
      const rows = select();
      const row = snapshot(rows, scope);
      const decision = decide(row, grant);
      const { next } = decision;
      if (!next) return decision;
      const data = encode(next);
      const time = next.completedAt || new Date().toISOString();
      verify();
      const result = row
        ? db.run(`UPDATE idempotency SET payload=?,status=?,updated_at=?
            WHERE key=? AND status=? AND payload=?
              AND json_type(payload,'$.revision')='integer' AND json_extract(payload,'$.revision')=?`,
        [data, next.status, time, key, row.status, rows[0].payload, row.revision])
        : db.run(`INSERT INTO idempotency(key,payload,status,updated_at) VALUES(?,?,?,?)
            ON CONFLICT(key) DO NOTHING`, [key, data, next.status, time]);
      const saved = snapshot(select(), scope);
      if (result.changes === 0) return classify(saved, grant, decide);
      requireStorage(result.changes === 1 && equal(saved, next));
      verify();
      return decision;
    });
    requireStorage(db.connection.isTransaction === false);
    return outcome;
  });
}

async function postgresTransaction(db, principal, authorize, request, decide) {
  const { scope } = request;
  const params = [scope.operationId, scope.tenantId];
  return db.transactionWithPrincipal(principal, async client => {
    await client.query('SET LOCAL synchronous_commit = on');
    const grant = await authorize(request, client);
    const select = async () => {
      const result = await client.query(`SELECT key,tenant_id,status,payload::text AS payload
        FROM idempotency WHERE key=$1 AND tenant_id=$2 FOR UPDATE`, params);
      requireStorage(result.rowCount === result.rows.length);
      return snapshot(result.rows, scope, true);
    };
    const row = await select();
    const decision = decide(row, grant);
    const { next } = decision;
    if (!next) return decision;
    const values = [...params, encode(next), next.status, next.completedAt || new Date().toISOString()];
    const result = row
      ? await client.query(`UPDATE idempotency SET payload=$3::jsonb,status=$4,updated_at=$5
        WHERE key=$1 AND tenant_id=$2 AND status=$6 AND payload=$7::jsonb
          AND payload->'revision'=to_jsonb($8::bigint)
        RETURNING key,tenant_id,status,payload::text AS payload`,
      [...values, row.status, encode(row), row.revision])
      : await client.query(`INSERT INTO idempotency(key,tenant_id,payload,status,updated_at)
        VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT(tenant_id,key) DO NOTHING
        RETURNING key,tenant_id,status,payload::text AS payload`, values);
    requireStorage(result.rowCount === result.rows.length);
    if (result.rowCount === 0) return classify(await select(), grant, decide);
    requireStorage(result.rowCount === 1 && equal(snapshot(result.rows, scope, true), next));
    return decision;
  });
}

function bindStorage(source, principal, authorize) {
  requireStorage(typeof authorize === 'function');
  const guard = source.kind === 'postgres' ? null : bindDirectory(source);
  return async function transact(request, decide) {
    const outcomes = new Set();
    function evaluate(row, grant) {
      const decision = decide(row, grant);
      outcomes.add(decision);
      return decision;
    }
    let result;
    switch (source.kind) {
      case 'json':
        result = jsonTransaction(source, guard, authorize, request, evaluate);
        break;
      case 'sqlite':
        result = sqliteTransaction(source.db, guard, authorize, request, evaluate);
        break;
      case 'postgres':
        result = await postgresTransaction(source.db, principal, authorize, request, evaluate);
        break;
      default: throw new Error('Invalid storage');
    }
    requireStorage(outcomes.has(result) || result?.kind === 'conflict' && outcomes.size > 1);
    return result;
  };
}

module.exports = { bindStorage };
