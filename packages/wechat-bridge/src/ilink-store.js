'use strict';
/**
 * 枢机 · iLink 适配器的磁盘状态库。
 *
 * 四个库都遵循同一条纪律（全部来自社区标准实现 wechat-ilink-muse-bridge
 * 踩过的坑，MIT，gfydfhcf）：
 *   - 原子写：同目录临时文件 + rename，崩溃不留半截 JSON；
 *   - 0600：会话令牌是登录凭据，权限不对等于把钥匙放在门上；
 *   - 有界：每个库都有容量上限，写时裁剪，常驻系统不允许无界增长；
 *   - 损坏降级而不崩溃：读失败按「空库」处理，呼叫方按首次写入覆盖，
 *     但发送 ledger 例外——它fail closed（见 SendLedger.load）。
 *
 * 存放位置：由调用方给一个目录（与适配器 stateFile 同目录），四个库各一个文件。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 原子写入：先写同目录临时文件再 rename。mode 固定 0600。file 为 null 时是纯内存模式（测试用）。 */
function atomicWriteJson(file, data) {
  if (!file) return;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* 文件系统不支持时尽力而为 */ }
}

/** 读 JSON；不存在/损坏都返回 null，由调用方决定降级策略。内存模式直接 null。 */
function readJsonOrNull(file) {
  if (!file) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// SeenStore：入站去重。
//
// 为什么需要它：iLink 服务端偶尔会重复投递同一条消息（社区实现确认过的
// 行为）。游标只能防「重启后重放积压」，防不了「同一轮里同一条来两遍」——
// 对命令入口，重投的一条 /dispatch 就是双倍下发任务。
// ---------------------------------------------------------------------------
class SeenStore {
  constructor(file, { cap = 500 } = {}) {
    this.file = file;
    this.cap = cap;
    this.ids = new Set();
    const data = readJsonOrNull(file);
    if (data && Array.isArray(data.ids)) {
      for (const id of data.ids) this.ids.add(String(id));
    }
  }

  has(id) { return this.ids.has(String(id)); }

  /** 记一批已投递的 id 并落盘（写时裁剪到 cap，保留最新）。 */
  mark(ids) {
    let changed = false;
    for (const id of ids || []) {
      if (id == null) continue;
      const s = String(id);
      if (!s) continue;
      if (!this.ids.has(s)) { this.ids.add(s); changed = true; }
    }
    if (changed) this.flush();
    return changed;
  }

  /** 从原始 msgs 里滤掉已见过的；返回 { fresh, newIds }。 */
  filter(msgs, idOf) {
    const fresh = [];
    const newIds = [];
    for (const m of msgs || []) {
      const id = idOf(m);
      if (id == null || id === '') { fresh.push(m); continue; } // 没有 id 无法去重，放行
      const s = String(id);
      if (this.ids.has(s)) continue;
      fresh.push(m);
      newIds.push(s);
    }
    return { fresh, newIds };
  }

  flush() {
    const ids = [...this.ids].slice(-this.cap);
    this.ids = new Set(ids);
    atomicWriteJson(this.file, { ids, updatedAt: new Date().toISOString() });
  }

  get size() { return this.ids.size; }
}

// ---------------------------------------------------------------------------
// SendLedger：发送幂等账本。
//
// 为什么需要它：服务端偶尔「收了消息但不回回执」。盲目重试 = 用户收到两条；
// 对二次确认的命令（/confirm），重投还可能把同一任务下发两遍。社区实现的
// 答案是 client_id + 幂等键：意图（含稳定 client_id）先落盘，再调
// sendmessage；同一键的二次调用直接复用第一次的 client_id 并不再发送。
// 服务端按 client_id 去重，覆盖「发送成功但没等到确认」那一窗口。
//
// fail closed：账本文件存在却读不出来时，load() 抛错——空账本会忘掉所有
// 已记录的成功，旧键的重试就会带着服务端没见过的新 client_id 发出去。
// ---------------------------------------------------------------------------
class LedgerCorruptError extends Error {
  constructor(file, cause) {
    super(`iLink 发送账本损坏：${file}（${cause}）`);
    this.name = 'LedgerCorruptError';
  }
}

class SendLedger {
  constructor(file, { ttlMs = 86400000 } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    const data = readJsonOrNull(file);
    if (data === null) {
      if (file && fs.existsSync(file)) throw new LedgerCorruptError(file, '无法解析');
      this.entries = {};
      return;
    }
    this.entries = (data.entries && typeof data.entries === 'object') ? data.entries : {};
    if (this._prune()) this._flush();
  }

  _prune() {
    const now = Date.now();
    let changed = false;
    for (const [k, v] of Object.entries(this.entries)) {
      if (!v || typeof v !== 'object' || now - Number(v.at || 0) > this.ttlMs) {
        delete this.entries[k]; changed = true;
      }
    }
    return changed;
  }

  _flush() {
    atomicWriteJson(this.file, { entries: this.entries, updatedAt: new Date().toISOString() });
  }

  /**
   * 查一个幂等键。返回：
   *   { state: 'sent', clientId }   已确认发过——调用方不得再发；
   *   { state: 'intent', clientId } 记过意图但没确认——复用同一 clientId 重发
   *                                  （服务端 client_id 去重兜底双发）；
   *   { state: 'none' }             没见过这个键。
   */
  lookup(key) {
    if (key == null || key === '') return { state: 'none' };
    const e = this.entries[String(key)];
    if (!e || typeof e !== 'object') return { state: 'none' };
    if (e.status === 'sent') return { state: 'sent', clientId: String(e.clientId || '') };
    return { state: 'intent', clientId: String(e.clientId || '') };
  }

  /** 发送前记录意图（含稳定 clientId）。同键重复调用保留最早的 clientId。 */
  recordIntent(key, clientId, meta = {}) {
    if (key == null || key === '') return;
    const k = String(key);
    const prev = this.entries[k];
    if (prev && typeof prev === 'object' && prev.clientId) {
      this._prune();
      this._flush();
      return; // 意图只能记一次
    }
    this._prune();
    this.entries[k] = {
      clientId: String(clientId), status: 'intent', at: Date.now(),
      kind: meta.kind || 'text', to: meta.to ? String(meta.to) : '',
    };
    this._flush();
  }

  /** 发送确认后把意图翻成 sent。 */
  markSent(key, meta = {}) {
    if (key == null || key === '') return;
    const k = String(key);
    const prev = this.entries[k];
    if (!prev || typeof prev !== 'object') return;
    this._prune();
    prev.status = 'sent';
    prev.sentAt = Date.now();
    if (meta.messageId != null) prev.messageId = String(meta.messageId);
    this._flush();
  }
}

// ---------------------------------------------------------------------------
// ContactCache：每个用户的 context_token + typing_ticket。
//
// context_token 是主动推送的钥匙：用户发过消息后服务端随消息下发，缓存它，
// 枢机才能在用户没说话时主动给他发告警。合并写入而不是整条覆盖——条目里还有
// typing_ticket，整条覆盖会把它抹掉，正好在最需要 typing 的时候逼一次重取。
// ---------------------------------------------------------------------------
class ContactCache {
  constructor(file) {
    this.file = file;
    const data = readJsonOrNull(file);
    this.contacts = (data && data.contacts && typeof data.contacts === 'object') ? data.contacts : {};
  }

  get(userId) {
    const e = this.contacts[String(userId)];
    return e && typeof e === 'object' ? e : null;
  }

  /** 合并更新一个用户的字段（不动条目里的其他键）。 */
  update(userId, fields) {
    const id = String(userId);
    if (!id) return;
    const prev = this.contacts[id] || {};
    this.contacts[id] = { ...prev, ...fields, updatedAt: Date.now() };
    this._flush();
  }

  /** 取（不刷新）未过期的 typing 票据；过期返回 null。 */
  typingTicket(userId, ttlMs = 540000) {
    const e = this.get(userId);
    if (!e || !e.typingTicket) return null;
    if (Date.now() - Number(e.typingTicketAt || 0) > ttlMs) return null;
    return String(e.typingTicket);
  }

  _flush() { atomicWriteJson(this.file, { contacts: this.contacts }); }
}

// ---------------------------------------------------------------------------
// QuoteCache：被引用消息的原文缓存（msg_id -> 原文，svr_id -> msg_id 映射）。
//
// 微信里「引用一条旧消息再提问」时，服务端只给引用关系不给原文；机器人
// 见过那条消息才能还原。缓存 30 天 / 1 万条，与对端文本保留口径一致。
// 对枢机：原文进审计与排障上下文，不进命令解析（命令入口的解析器只认
// 行首命令，注入引用会把 /ping 变成未知命令）。
// ---------------------------------------------------------------------------
class QuoteCache {
  constructor(file, { ttlMs = 30 * 86400000, cap = 10000 } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.cap = cap;
    const data = readJsonOrNull(file);
    this.entries = (data && data.entries && typeof data.entries === 'object') ? data.entries : {};
    this.svrMap = (data && data.svrMap && typeof data.svrMap === 'object') ? data.svrMap : {};
    this._prune();
  }

  _prune() {
    const now = Date.now();
    let changed = false;
    for (const [k, v] of Object.entries(this.entries)) {
      if (!v || typeof v !== 'object' || now - Number(v.at || 0) > this.ttlMs) {
        delete this.entries[k]; changed = true;
      }
    }
    const ids = Object.keys(this.entries);
    if (ids.length > this.cap) {
      ids.sort((a, b) => Number(this.entries[a].at || 0) - Number(this.entries[b].at || 0));
      for (const k of ids.slice(0, ids.length - this.cap)) { delete this.entries[k]; changed = true; }
    }
    if (changed) this._flush();
  }

  /** 记一条消息原文（供以后被引用时还原）。 */
  upsert(messageId, entry) {
    if (messageId == null || messageId === '') return;
    this.entries[String(messageId)] = { ...entry, at: Date.now() };
    this._prune();
  }

  /** 学一个 svr_id -> msg_id 映射（有的引用只带 svr_id）。 */
  learnSvr(svrId, messageId) {
    if (svrId == null || messageId == null) return;
    this.svrMap[String(svrId)] = String(messageId);
    this._flush();
  }

  /** 按 msg_id 或 svr_id 还原原文；没有返回 null。 */
  resolve(messageId, svrId) {
    let id = messageId != null ? String(messageId) : '';
    if (!id && svrId != null) id = this.svrMap[String(svrId)] || '';
    if (!id) return null;
    const e = this.entries[id];
    return e && typeof e === 'object' ? e : null;
  }

  _flush() {
    atomicWriteJson(this.file, { entries: this.entries, svrMap: this.svrMap });
  }
}

module.exports = {
  atomicWriteJson, readJsonOrNull,
  SeenStore, SendLedger, LedgerCorruptError, ContactCache, QuoteCache,
};
