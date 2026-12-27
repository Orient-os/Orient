'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateAttachmentBatch, LIMITS } = require('../../../src/core/attachments/intake-contract');
const file = (name, content) => ({name, contentBase64: Buffer.from(content).toString('base64')});
const reject = (files, code) => assert.throws(() => validateAttachmentBatch({files}), {code});
test('batch preserves original valid UTF-8 bytes and permits the exact aggregate bound', () => {
  const exact = Buffer.alloc(12*1024, 0x61);
  const result = validateAttachmentBatch({files:[file('a.txt',exact)]});
  assert.equal(LIMITS.rawBytes, 12288);
  assert.deepEqual(result[0].bytes,exact);
  assert.equal(result[0].mediaType,'text/plain');
  assert.deepEqual(validateAttachmentBatch({files:[file('مرحبا.md','مرحبا\n') ]})[0].bytes, Buffer.from('مرحبا\n'));
});
test('count, per-file and aggregate bounds are strict before acceptance', () => {
  reject([], 'ATTACHMENT_COUNT_INVALID');
  reject(Array.from({length:6},(_,i)=>file(`${i}.txt`,'a')), 'ATTACHMENT_COUNT_INVALID');
  reject([file('a.txt',Buffer.alloc(12289,0x61))], 'ATTACHMENT_TOO_LARGE');
  reject([file('a.txt',Buffer.alloc(8192,0x61)), file('b.csv',Buffer.alloc(4097,0x61))], 'ATTACHMENT_TOTAL_TOO_LARGE');
});
test('strict encoding, content and name validation rejects bad batches atomically', () => {
  reject([file('ok.txt','ok'), {name:'bad.txt',contentBase64:' YQ=='}], 'ATTACHMENT_INVALID_ENCODING');
  reject([{name:'bad.txt',contentBase64:'YR=='}], 'ATTACHMENT_INVALID_ENCODING');
  reject([file('bad.txt',Buffer.from([0xc0,0xaf]))], 'ATTACHMENT_UNSUPPORTED_TYPE');
  reject([file('bad.txt','a\u0000b')], 'ATTACHMENT_UNSUPPORTED_TYPE');
  reject([file('bad.txt','%PDF-1.7\n')], 'ATTACHMENT_UNSUPPORTED_TYPE');
  reject([file('other.pdf','some text')], 'ATTACHMENT_UNSUPPORTED_TYPE');
  for (const name of ['../a.txt','/a.txt','C:\\a.txt','a\u0000.txt','a:b.txt','a'.repeat(121)+'.txt']) reject([file(name,'ok')], 'ATTACHMENT_INVALID_NAME');
  reject([file('empty.txt','')], 'ATTACHMENT_INVALID_ENCODING');
  assert.throws(()=>validateAttachmentBatch({files:[file('ok.txt','x')],tenantId:'untrusted'}),{code:'ATTACHMENT_INVALID_REQUEST'});
});
test('known binary signatures are rejected even where the prefix decodes as ASCII',()=>{
 for(const bytes of ['GIF89a','GIF87a','RIFFxxxxWAVE','RIFFxxxxWEBP','ID3'])reject([file('misnamed.txt',bytes)],'ATTACHMENT_UNSUPPORTED_TYPE');
});
