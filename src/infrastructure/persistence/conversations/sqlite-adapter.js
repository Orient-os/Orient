'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { inspect, syncDirectory } = require('./private-json');
const { SecureSqliteDatabase } = require('../sqlite/sqlite-database');
const { QUOTA_BYTES, invariant, fail } = require('../../../core/conversations/conversation-aggregate');

const DEFINITION = 'CREATE TABLE conversation_aggregates (tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), payload TEXT NOT NULL, PRIMARY KEY (tenant_id,user_id)) STRICT';

class ConversationDatabase extends SecureSqliteDatabase {
  get schemaVersion(){return 2;}
  assertSupportedSchemaVersion() {
    const version=this.query('PRAGMA user_version')[0].user_version;
    const objects=this.query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
    if(version===0){ invariant(objects.length===0); return; }
    if(version!==this.schemaVersion)fail('CONVERSATION_SCHEMA_UNSUPPORTED');
    invariant(version===this.schemaVersion && objects.length===1 && objects[0].type==='table' &&
      objects[0].name==='conversation_aggregates' && objects[0].sql===DEFINITION);
  }
  initialize() {
    this.exec('PRAGMA synchronous=FULL;');
    this.assertDurability();
    this.transaction(()=>{
      const version=this.query('PRAGMA user_version')[0].user_version;
      if(version===0){
        this.assertSupportedSchemaVersion();
        this.exec(DEFINITION);
        this.exec(this.schemaVersion===3?'PRAGMA user_version=3;':'PRAGMA user_version=2;');
      }
      this.assertSupportedSchemaVersion();
    });
  }
  assertDurability() {
    invariant(this.query('PRAGMA synchronous')[0].synchronous===2 &&
      this.query('PRAGMA journal_mode')[0].journal_mode==='wal');
  }
}

class ConversationDatabaseV3 extends ConversationDatabase {
  get schemaVersion(){return 3;}
}

class SqliteConversationAdapter {
  constructor(root,verify,schemaVersion=2) {
    this.verify=verify;verify();
    const names=fs.readdirSync(root);
    invariant(names.every(name=>name==='engine'||/^conversations\.sqlite(?:-(?:wal|shm|journal))?$/.test(name)));
    // A missing canonical database with surviving sidecars is never empty.
    invariant(names.includes('conversations.sqlite')||!names.some(name=>name.startsWith('conversations.sqlite-')));
    for(const name of names.filter(name=>name!=='engine'))inspect(path.join(root,name));
    invariant(schemaVersion===2||schemaVersion===3);
    const Database=schemaVersion===3?ConversationDatabaseV3:ConversationDatabase;
    const db=new Database(path.join(root,'conversations.sqlite'));
    try {
      syncDirectory(root);
      verify();
      db.assertStorageSecure();
      this.db=db;
    } catch(error) {
      try{db.close();}catch{error.conversationCloseFailed=true;}
      throw error;
    }
  }
  read(scope) {
    this.verify();this.db.assertStorageSecure();this.db.assertDurability();
    this.db.assertSupportedSchemaVersion();
    const rows=this.db.query('SELECT revision, CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN payload ELSE NULL END AS payload FROM conversation_aggregates WHERE tenant_id=? AND user_id=?',
      [QUOTA_BYTES,scope.tenantId,scope.userId]);
    invariant(rows.length<=1 && (!rows.length || typeof rows[0].payload==='string'));
    this.verify();this.db.assertStorageSecure();
    return {raw:rows[0]?.payload??null,revision:rows[0]?.revision??null};
  }
  transact(scope,operation) {
    this.verify();
    this.db.assertStorageSecure();
    this.db.assertDurability();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.assertSupportedSchemaVersion();
      const rows=this.db.query('SELECT revision, CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN payload ELSE NULL END AS payload FROM conversation_aggregates WHERE tenant_id=? AND user_id=?',
        [QUOTA_BYTES,scope.tenantId,scope.userId]);
      invariant(rows.length<=1 && (!rows.length || typeof rows[0].payload==='string'));
      const row=rows[0];
      const decision=operation(row?.payload??null,row?.revision??null);
      if(decision.raw!==undefined) {
        const result=row
          ? this.db.run('UPDATE conversation_aggregates SET revision=?,payload=? WHERE tenant_id=? AND user_id=? AND revision=?',
            [decision.revision,decision.raw,scope.tenantId,scope.userId,row.revision])
          : this.db.run('INSERT INTO conversation_aggregates (tenant_id,user_id,revision,payload) VALUES (?,?,?,?)',
            [scope.tenantId,scope.userId,decision.revision,decision.raw]);
        invariant(Number(result.changes)===1);
      }
      this.verify();
      this.db.assertStorageSecure();
      this.db.exec('COMMIT;');
      this.verify();
      this.db.assertStorageSecure();
      return decision.result;
    } catch(error) {
      // Rollback errors (including a COMMIT that actually succeeded before
      // throwing) imply an unknown connection outcome. Never acknowledge or
      // reuse it as an ordinary request-level refusal.
      try {this.db.exec('ROLLBACK;');}catch{fail('CONVERSATION_STORAGE_UNAVAILABLE');}
      throw error;
    }
  }
  close(){this.db.close();}
}

module.exports = SqliteConversationAdapter;
