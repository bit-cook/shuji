'use strict';
/** iLink 磁盘状态库单测：seen 去重 / 发送幂等账本 / 联系人缓存 / 引用缓存。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SeenStore, SendLedger, LedgerCorruptError, ContactCache, QuoteCache,
} = require('../src/ilink-store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cardinal-ilink-store-'));
}

// ---- SeenStore --------------------------------------------------------------

test('SeenStore：重复 id 被滤掉，新 id 放行', () => {
  const s = new SeenStore(null);
  const { fresh, newIds } = s.filter(
    [{ message_id: '1' }, { message_id: '2' }, { message_id: '1' }],
    (m) => m.message_id,
  );
  assert.equal(fresh.length, 3); // 第一轮都放行（含重复的那条，由 mark 后下一轮滤）
  assert.deepEqual(newIds, ['1', '2', '1']);
  s.mark(['1', '2']);
  const second = s.filter([{ message_id: '1' }, { message_id: '3' }], (m) => m.message_id);
  assert.equal(second.fresh.length, 1);
  assert.deepEqual(second.newIds, ['3']);
});

test('SeenStore：没有 id 的消息不过滤（不因去重丢消息）', () => {
  const s = new SeenStore(null);
  const { fresh, newIds } = s.filter([{ message_id: '' }, { message_id: null }], (m) => m.message_id);
  assert.equal(fresh.length, 2);
  assert.deepEqual(newIds, []);
});

test('SeenStore：落盘后新实例读回（重启不丢去重记忆）', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'seen.json');
  const s1 = new SeenStore(file);
  s1.mark(['a', 'b', 'c']);
  assert.ok(fs.existsSync(file));
  const s2 = new SeenStore(file);
  assert.equal(s2.has('b'), true);
  assert.equal(s2.has('zzz'), false);
});

test('SeenStore：cap 裁剪只留最新', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'seen.json');
  const s = new SeenStore(file, { cap: 3 });
  s.mark(['1', '2', '3', '4', '5']);
  assert.equal(s.size, 3);
  assert.equal(s.has('1'), false);
  assert.equal(s.has('5'), true);
});

test('SeenStore：文件 0600', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'seen.json');
  new SeenStore(file).mark(['x']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

// ---- SendLedger -------------------------------------------------------------

test('SendLedger：intent → sent 生命周期', () => {
  const dir = tmpDir();
  const l = new SendLedger(path.join(dir, 'ledger.json'));
  assert.equal(l.lookup('k1').state, 'none');
  l.recordIntent('k1', 'cid-1', { to: 'wx-1' });
  assert.deepEqual(l.lookup('k1'), { state: 'intent', clientId: 'cid-1' });
  l.markSent('k1', { messageId: 'sent-9' });
  assert.deepEqual(l.lookup('k1'), { state: 'sent', clientId: 'cid-1' });
});

test('SendLedger：意图只记第一次（重试复用同一 client_id）', () => {
  const l = new SendLedger(null);
  l.recordIntent('k', 'cid-first');
  l.recordIntent('k', 'cid-second');
  assert.equal(l.lookup('k').clientId, 'cid-first');
});

test('SendLedger：已发送的键直接跳过（双发防线）', () => {
  const l = new SendLedger(null);
  l.recordIntent('k', 'cid');
  l.markSent('k');
  assert.equal(l.lookup('k').state, 'sent');
});

test('SendLedger：损坏文件 fail closed（抛错而不是当空账本）', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ledger.json');
  fs.writeFileSync(file, '{ 这不是 JSON');
  assert.throws(() => new SendLedger(file), LedgerCorruptError);
});

test('SendLedger：TTL 裁剪旧条目', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ledger.json');
  const l = new SendLedger(file, { ttlMs: 1000 });
  l.recordIntent('old', 'c1');
  // 手工把时间推到过去再触发一次裁剪
  l.entries.old.at = Date.now() - 5000;
  l.recordIntent('new', 'c2');
  assert.equal(l.lookup('old').state, 'none');
  assert.equal(l.lookup('new').state, 'intent');
});

// ---- ContactCache -----------------------------------------------------------

test('ContactCache：合并更新不抹掉 typing 票据', () => {
  const c = new ContactCache(null);
  c.update('wx-1', { context_token: 'ctx-1', typingTicket: 't-1', typingTicketAt: Date.now() });
  c.update('wx-1', { context_token: 'ctx-2' });
  const e = c.get('wx-1');
  assert.equal(e.context_token, 'ctx-2');
  assert.equal(e.typingTicket, 't-1', '整条覆盖会丢票据——必须合并写');
});

test('ContactCache：typing 票据 TTL 过期作废', () => {
  const c = new ContactCache(null);
  c.update('wx-1', { typingTicket: 't', typingTicketAt: Date.now() - 600000 });
  assert.equal(c.typingTicket('wx-1'), null);
  assert.equal(c.typingTicket('wx-1', 700000), 't');
});

// ---- QuoteCache -------------------------------------------------------------

test('QuoteCache：按 msg_id 与 svr_id 还原', () => {
  const q = new QuoteCache(null);
  q.upsert('1001', { text: '原文在此', kind: 'text', from: 'user' });
  q.learnSvr('svr-9', '1001');
  assert.equal(q.resolve('1001').text, '原文在此');
  assert.equal(q.resolve('', 'svr-9').text, '原文在此');
  assert.equal(q.resolve('999'), null);
});

test('QuoteCache：cap 裁剪最旧', () => {
  const q = new QuoteCache(null, { cap: 2 });
  q.upsert('1', { text: 'a', at: 1 });
  q.upsert('2', { text: 'b', at: 2 });
  q.upsert('3', { text: 'c', at: 3 });
  assert.equal(q.resolve('1'), null);
  assert.equal(q.resolve('3').text, 'c');
});
