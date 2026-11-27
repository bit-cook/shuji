'use strict';
/**
 * 枢机 · 微信（iLink）适配器。
 *
 * 定位：这是「第 N 个入口」这个模式里的一个实例。适配器只负责把某个通讯工具的
 * 私聊文本翻译成 router.handle(text, from, {channel})，再把 router 返回的字符串
 * 发回去。白名单、命令协议、危险命令二次确认、审计、限流全部在 router 里，
 * 适配器一条都不重复实现——新增通道时只需要写一个这种文件。
 *
 * 与 Telegram 适配器的同构点：出站长轮询、指数退避、优雅停机。
 * 与 Telegram 的不同点（v0.8 起按社区标准实现 wechat-ilink-muse-bridge 的
 * 实测结论补齐，MIT）：
 *   - 令牌不是环境变量给的，而是扫码登录后由服务端签发、由枢机持久化到磁盘
 *     （0600）。环境变量里仍然可以塞 WECHAT_BOT_TOKEN 直接复用已有令牌。
 *   - 有服务端同步游标 get_updates_buf，必须原样回传并持久化，否则重启后
 *     服务端会重放积压消息（表现为把用户下线期间发的命令重新执行一遍）。
 *   - 群聊判定看 group_id 是否为空串。
 *   - 服务端会偶发重复投递同一条消息：seen 库按 message_id 去重，否则重投的
 *     命令会被再执行一遍（对 /dispatch 就是双倍下发任务）。
 *   - 服务端会偶发「收了消息不回回执」：发送走幂等账本（client_id + key），
 *     重发复用同一 client_id 让服务端去重，绝不带新 id 重发。
 *   - 连发多条按一轮回复：发送前复查有没有新消息，有就并进同一轮只回一条
 *     （逐条回复的机器人显得机械，还会慢一拍答非所问）。
 *   - context_token 缓存下来，用户没说话时也能主动给他发（告警推送的底座）。
 *   - 媒体上下行：图片/文件/视频走 AES-128-ECB + CDN；入站媒体先落盘再回执。
 *   - 回复生成期间亮「正在输入」，等待不干等。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createIlinkClient, extractInbound, randomClientId } = require('../ilink');
const {
  SeenStore, SendLedger, ContactCache, QuoteCache, atomicWriteJson,
} = require('../ilink-store');
const media = require('../ilink-media');

const MAX_BACKOFF_MS = 30000;
/** 游标落盘节流：长轮询每 35 秒一轮，没必要每次全量写盘，但也别让崩溃丢太多。 */
const STATE_FLUSH_INTERVAL_MS = 5000;
/** 连拍合并的复查轮数与短超时：发送前再看一眼有没有新消息。 */
const COALESCE_ROUNDS = 2;
const COALESCE_POLL_MS = 2500;
/** 回执确认窗口：发出去的消息 120 秒内没见回执，记一条 no_echo（绝不重发）。 */
const ECHO_TIMEOUT_MS = 120000;
/** 令牌陈旧窗口：-14 在窗口内只当陈旧继续轮，超过窗口才告警让用户重扫。 */
const TOKEN_STALE_WINDOW_MS = 3600000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 读取持久化的登录态。文件不存在或损坏都按「未登录」处理，由上层引导去扫码。 */
function readState(file) {
  if (!file) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data.token !== 'string' || !data.token.trim()) return null;
    return data;
  } catch {
    return null;
  }
}

/** 原子写入：先写同目录临时文件再 rename，避免崩溃时留下半截 JSON。 */
function writeState(file, data) {
  if (!file) return;
  atomicWriteJson(file, data);
}

function createWeixinAdapter({
  router,
  token,
  stateFile,
  apiBase,
  botType,
  fetchImpl,
  logger = console,
  onError,
  sleepImpl = sleep,
  pollTimeoutMs = 35000,
  coalesce = true,
  typing = true,
  enableMedia = true,
} = {}) {
  if (!router) throw new Error('createWeixinAdapter 需要 router');
  const log = logger.error ? logger : { debug() {}, info() {}, warn() {}, error() {} };

  let baseUrl = apiBase || undefined;
  let currentToken = token || '';
  let buf = '';
  const stored = readState(stateFile);
  if (stored) {
    if (!currentToken) currentToken = stored.token;
    if (!baseUrl && stored.baseUrl) baseUrl = stored.baseUrl;
    if (stored.getUpdatesBuf) buf = stored.getUpdatesBuf;
  }

  // 磁盘状态库：与 stateFile 同目录；没给 stateFile 时全部退化为内存模式
  // （直接调 handleMessage 的用法与单测）。
  const dir = stateFile ? path.dirname(stateFile) : null;
  // 账本 fail closed：文件损坏时构造直接抛（LedgerCorruptError）——宁可让
  // 适配器起不来，也不能带着空账本跑，那会让旧键的重试用服务端没见过的新
  // client_id 发出去（双发）。人工处理：删掉损坏文件重来。
  const seen = new SeenStore(dir ? path.join(dir, 'wechat-seen.json') : null);
  const ledger = new SendLedger(dir ? path.join(dir, 'wechat-send-ledger.json') : null);
  const contacts = new ContactCache(dir ? path.join(dir, 'wechat-contacts.json') : null);
  const quotes = new QuoteCache(dir ? path.join(dir, 'wechat-quote-cache.json') : null);
  const mediaDir = dir ? path.join(dir, 'media') : null;

  const client = createIlinkClient({
    baseUrl,
    token: currentToken,
    botType,
    fetchImpl,
    logger: log,
  });
  if (!currentToken) {
    log.error('weixin: 未登录（没有令牌）。先执行 wechat-bridge --adapter weixin --login 完成扫码登录');
  }

  let lastFlush = 0;
  function persist(force) {
    if (!stateFile) return;
    const now = Date.now();
    if (!force && now - lastFlush < STATE_FLUSH_INTERVAL_MS) return;
    lastFlush = now;
    writeState(stateFile, {
      token: currentToken, baseUrl: client.baseUrl, getUpdatesBuf: buf, updatedAt: new Date().toISOString(),
    });
  }

  // ---- 发送：幂等账本 + 回执登记 -------------------------------------------
  /** 发出去但还没见到回执的消息：message_id -> {to, at, kind}。只增信号，绝不重发。 */
  const pendingEcho = new Map();

  function auditSend(result, meta = {}) {
    // 只记 ids 与结果，绝不记消息文本或令牌（与桥的审计纪律一致）
    log.debug('weixin: 发送结果', { result, ...meta });
  }

  /**
   * 带幂等保护的发送。key 由调用方给（通常是触发本轮回复的首条 message_id，
   * 或主动推送的内容摘要）；同一 key 的第二次调用直接复用第一次的 client_id，
   * 服务端按 client_id 去重——「发送成功但没等到回执」的窗口由此覆盖。
   */
  async function sendGuarded(toUserId, text, { contextToken, key, kind = 'text' } = {}) {
    const lookup = ledger.lookup(key);
    if (lookup.state === 'sent') {
      auditSend('skipped_already_sent', { to: toUserId, key });
      return { skipped: true, reason: 'already_sent' };
    }
    const clientId = lookup.clientId || randomClientId();
    if (lookup.state !== 'intent') ledger.recordIntent(key, clientId, { to: toUserId, kind });
    const resp = await client.sendText(toUserId, text, {
      token: currentToken, contextToken, clientId,
    });
    ledger.markSent(key, { messageId: resp && resp.message_id });
    auditSend('sent', { to: toUserId, key, clientId, messageId: resp && resp.message_id });
    if (resp && resp.message_id != null) {
      pendingEcho.set(String(resp.message_id), { to: String(toUserId), at: Date.now(), kind });
      prunePendingEcho();
    }
    return { skipped: false, messageId: resp && resp.message_id };
  }

  function prunePendingEcho() {
    const now = Date.now();
    for (const [id, e] of pendingEcho) {
      if (now - e.at > ECHO_TIMEOUT_MS) {
        log.warn('weixin: 发送 120 秒未确认回执（不重发，服务端可能已投递）', {
          messageId: id, to: e.to, kind: e.kind,
        });
        pendingEcho.delete(id);
      }
    }
  }

  /** 机器人自己的消息被服务端回显：这就是投递确认。 */
  function noteEchoIds(msgs) {
    let confirmed = 0;
    for (const m of msgs || []) {
      if (!m || m.message_type !== 2) continue;
      const id = m.message_id != null ? String(m.message_id) : '';
      if (id && pendingEcho.has(id)) {
        pendingEcho.delete(id);
        confirmed++;
        // 机器人自己发过的内容进引用缓存（用户之后可能引用它提问）
        for (const item of (m.item_list || [])) {
          if (item && item.type === 1 && item.text_item && item.text_item.text) {
            quotes.upsert(id, { text: String(item.text_item.text), kind: 'text', from: 'bot' });
          }
        }
      }
    }
    if (confirmed) log.debug('weixin: 投递回执确认', { confirmed });
    return confirmed;
  }

  // ---- typing 指示 ----------------------------------------------------------
  async function typingTicketFor(from, contextToken, { force = false } = {}) {
    if (!force) {
      const cached = contacts.typingTicket(from);
      if (cached) return cached;
    }
    if (!contextToken) return null;
    try {
      const resp = await client.getConfig(from, contextToken, { token: currentToken });
      const ticket = resp && resp.typing_ticket;
      if (ticket) {
        contacts.update(from, { typingTicket: String(ticket), typingTicketAt: Date.now() });
        return String(ticket);
      }
    } catch (e) {
      log.debug('weixin: 取 typing 票据失败（装饰性功能，忽略）', { error: String(e && e.message || e) });
    }
    return null;
  }

  async function setTyping(from, status, contextToken) {
    try {
      let ticket = await typingTicketFor(from, contextToken);
      if (!ticket) return false;
      try {
        await client.setTyping(from, status, { token: currentToken, typingTicket: ticket });
      } catch (e) {
        // 票据可能刚失效：强制刷新重试一次，仍失败就当没这功能
        ticket = await typingTicketFor(from, contextToken, { force: true });
        if (!ticket) return false;
        await client.setTyping(from, status, { token: currentToken, typingTicket: ticket });
      }
      return true;
    } catch {
      return false; // 装饰性功能：失败绝不影响回复
    }
  }

  // ---- 入站媒体 -------------------------------------------------------------
  async function saveInboundMedia(entry) {
    const it = entry.items.find((x) => x.kind === 'image' || x.kind === 'file' || x.kind === 'video');
    if (!it) return null;
    try {
      const data = await media.downloadMedia(it.item, it.itemType, {});
      if (!mediaDir) return { descriptor: media.mediaDescriptor(it.itemType, it.item), bytes: data.length, path: null };
      fs.mkdirSync(mediaDir, { recursive: true });
      const ext = it.kind === 'file' && it.fileName && it.fileName.includes('.')
        ? it.fileName.split('.').pop().slice(0, 8)
        : media.DL_EXT[it.itemType] || 'bin';
      const file = path.join(mediaDir, `${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`);
      fs.writeFileSync(file, data, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      return {
        descriptor: media.mediaDescriptor(it.itemType, it.item),
        fileName: it.fileName || '',
        bytes: data.length,
        path: file,
      };
    } catch (e) {
      return { error: String(e && e.message || e).slice(0, 120) };
    }
  }

  // ---- 消息处理 -------------------------------------------------------------
  /**
   * 处理一条用户文本消息（对外兼容 API：单条进、单条回）。
   * 群聊显式忽略：机器人一旦被拉进群，群内每个成员的命令都会走到这里，
   * 陌生成员会收到「拒绝访问」并回在群里——既刷屏，又等于向全群公告
   * 「这个机器人有白名单」。命令入口是单人通道。
   */
  async function handleMessage(msg) {
    if (msg.groupId) {
      log.debug('weixin: 忽略群聊消息', { groupId: msg.groupId, from: msg.from });
      return null;
    }
    if (msg.from) contacts.update(msg.from, { context_token: msg.contextToken || '' });
    const reply = await router.handle(msg.text, msg.from, { channel: 'weixin' });
    await sendGuarded(msg.from, reply, { contextToken: msg.contextToken, key: msg.messageId || undefined });
    return { from: msg.from, messageId: msg.messageId, reply };
  }

  /** 把一条富入站消息转成一组待回复（命令走 router，媒体走收据）。 */
  async function repliesForEntry(entry) {
    if (entry.groupId) {
      log.debug('weixin: 忽略群聊消息', { groupId: entry.groupId, from: entry.from });
      return [];
    }
    if (entry.from) contacts.update(entry.from, { context_token: entry.contextToken || '' });
    // 引用原文进缓存（用户之后引用别的内容时可能用到；不进命令解析）
    for (const ref of (entry.refs || [])) {
      if (ref.msgId) quotes.learnSvr(ref.svrId || ref.msgId, ref.msgId);
    }
    const out = [];
    let sawCommand = false;
    for (const it of entry.items) {
      if (it.kind === 'text') {
        sawCommand = true;
        const reply = await router.handle(it.text, entry.from, { channel: 'weixin' });
        out.push({ to: entry.from, text: reply, key: entry.messageId });
      } else if (it.kind === 'voice' && it.text) {
        // 服务端带了语音转写文本：当命令处理（用户按着说话比打字快）
        sawCommand = true;
        const reply = await router.handle(it.text, entry.from, { channel: 'weixin' });
        out.push({ to: entry.from, text: reply, key: entry.messageId });
      } else if (it.kind === 'unknown') {
        out.push({ to: entry.from, text: it.text, key: entry.messageId });
      } else {
        // 媒体：先落盘，再回执（给路径，证明链路通；命令入口仍只接文本）
        const saved = await saveInboundMedia(entry);
        if (saved && saved.error) {
          out.push({ to: entry.from, text: `${saved.descriptor || '媒体'}接收失败：${saved.error}`, key: entry.messageId });
        } else if (saved) {
          const where = saved.path ? `已存至 ${saved.path}` : `已收到（${saved.bytes} 字节，未配置存储目录）`;
          out.push({
            to: entry.from,
            text: saved.fileName
              ? `已收到${saved.descriptor}《${saved.fileName}》（${saved.bytes} 字节），${where}。命令入口只接文本，要执行命令请直接发文字。`
              : `已收到${saved.descriptor}（${saved.bytes} 字节），${where}。命令入口只接文本，要执行命令请直接发文字。`,
            key: entry.messageId,
          });
        }
      }
    }
    if (!sawCommand && out.length === 0 && entry.items.length) {
      out.push({ to: entry.from, text: '（收到了一条无法解析的消息）', key: entry.messageId });
    }
    return out;
  }

  /** 发出一组回复（连拍合并的结果）：同一收方的文本合并为一条。 */
  async function flushReplies(replies) {
    const byTo = new Map();
    for (const r of replies) {
      if (!r || !r.to || r.text == null) continue;
      const arr = byTo.get(r.to) || [];
      arr.push(r);
      byTo.set(r.to, arr);
    }
    const results = [];
    for (const [to, arr] of byTo) {
      // 幂等键用首条的 key：同一轮合并回复只发一次
      const key = arr[0].key;
      const lookup = ledger.lookup(key);
      if (lookup.state === 'sent') {
        auditSend('skipped_already_sent', { to, key });
        results.push({ to, skipped: true });
        continue;
      }
      const text = arr.map((r) => r.text).join('\n\n');
      const clientId = lookup.clientId || randomClientId();
      if (lookup.state !== 'intent') ledger.recordIntent(key, clientId, { to, kind: 'coalesced' });
      const resp = await client.sendText(to, text, { token: currentToken, contextToken: arr[0].contextToken, clientId });
      ledger.markSent(key, { messageId: resp && resp.message_id });
      auditSend('sent', { to, key, clientId, messageId: resp && resp.message_id, parts: arr.length });
      if (resp && resp.message_id != null) {
        pendingEcho.set(String(resp.message_id), { to, at: Date.now(), kind: 'coalesced' });
      }
      results.push({ to, messageId: resp && resp.message_id, parts: arr.length });
    }
    prunePendingEcho();
    return results;
  }

  // ---- 主动推送 -------------------------------------------------------------
  /**
   * 用户没说话时主动给他发消息（告警、日报的底座）。钥匙是入站消息里缓存下来
   * 的 context_token；令牌失效时按社区实现结论做一次无票兜底重试。
   * key 默认按内容哈希：同一内容 24 小时内不重发（账本 TTL 管）。
   */
  async function sendProactive(toUserId, text, { key } = {}) {
    const to = String(toUserId);
    const k = key || `proactive:${to}:${crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16)}`;
    const lookup = ledger.lookup(k);
    if (lookup.state === 'sent') return { skipped: true, reason: 'already_sent' };
    const clientId = lookup.clientId || randomClientId();
    if (lookup.state !== 'intent') ledger.recordIntent(k, clientId, { to, kind: 'proactive' });
    const entry = contacts.get(to);
    const contextToken = entry && entry.context_token ? String(entry.context_token) : '';
    try {
      const resp = await client.sendText(to, text, { token: currentToken, contextToken, clientId });
      ledger.markSent(k, { messageId: resp && resp.message_id });
      if (resp && resp.message_id != null) {
        pendingEcho.set(String(resp.message_id), { to, at: Date.now(), kind: 'proactive' });
      }
      return { skipped: false, messageId: resp && resp.message_id, usedContextToken: Boolean(contextToken) };
    } catch (e) {
      if (contextToken) {
        // 带票失败：票可能失效，无票兜底再试一次（同一 client_id，服务端去重）
        try {
          const resp = await client.sendText(to, text, { token: currentToken, clientId });
          ledger.markSent(k, { messageId: resp && resp.message_id });
          log.warn('weixin: 主动推送带票失败，已无票兜底重试', { to, error: String(e && e.message || e) });
          return { skipped: false, messageId: resp && resp.message_id, usedContextToken: false };
        } catch (e2) {
          auditSend('failed', { to, key: k, error: String(e2 && e2.message || e2) });
          throw e2;
        }
      }
      auditSend('failed', { to, key: k, error: String(e && e.message || e) });
      throw e;
    }
  }

  // ---- 出站媒体 -------------------------------------------------------------
  /** 主动/回复发一个媒体文件（图片/文件/视频）。内容哈希做幂等键。 */
  async function sendMediaFile(toUserId, filePath, mediaType, { proactive = false, key } = {}) {
    const data = fs.readFileSync(filePath);
    const k = key || `media:${crypto.createHash('sha1').update(data).digest('hex').slice(0, 24)}`;
    const lookup = ledger.lookup(k);
    if (lookup.state === 'sent') return { skipped: true, reason: 'already_sent' };
    const clientId = lookup.clientId || randomClientId();
    if (lookup.state !== 'intent') ledger.recordIntent(k, clientId, { to: String(toUserId), kind: 'media' });
    const to = String(toUserId);
    const entry = contacts.get(to);
    const contextToken = entry && entry.context_token ? String(entry.context_token) : '';
    const up = await media.uploadMedia(
      (endpoint, body, opts) => client.call(endpoint, body, opts),
      to, data, mediaType, { token: currentToken, fetchImpl },
    );
    const item = media.buildMediaItem(up, mediaType, { fileName: path.basename(filePath) });
    const sendOpts = { token: currentToken, clientId };
    if (contextToken && !proactive) sendOpts.contextToken = contextToken;
    const resp = await client.sendItem(to, item, sendOpts);
    ledger.markSent(k, { messageId: resp && resp.message_id });
    if (resp && resp.message_id != null) {
      pendingEcho.set(String(resp.message_id), { to, at: Date.now(), kind: 'media' });
    }
    return { skipped: false, messageId: resp && resp.message_id };
  }

  // ---- 健康自检 -------------------------------------------------------------
  /** 本地 + 探活：登录态、令牌在线性、游标、待确认回执、去重库规模。 */
  async function health() {
    const out = { loggedIn: Boolean(currentToken), baseUrl: client.baseUrl, cursor: buf, problems: [], warnings: [] };
    if (!currentToken) {
      out.problems.push('未登录：没有令牌，需要扫码');
      return out;
    }
    // 探活用任一个缓存了 context_token 的联系人（取最近更新的那个）
    let probeCtx = '';
    let probeAt = 0;
    for (const [, e] of Object.entries(contacts.contacts || {})) {
      const at = Number(e.updatedAt || 0);
      if (e.context_token && at >= probeAt) { probeCtx = String(e.context_token); probeAt = at; }
    }
    if (!probeCtx) {
      out.warnings.push('没有缓存的 context_token，跳过在线探活（用户发过一条消息后即有）');
    } else {
      const probe = await client.probeToken(probeCtx, { token: currentToken });
      out.probe = probe;
      if (!probe.ok && probe.reason === 'expired') out.problems.push('令牌已过期（探活 -14），需要重扫');
      else if (!probe.ok && probe.reason === 'network') out.warnings.push('探活网络失败');
    }
    if (pendingEcho.size) out.warnings.push(`${pendingEcho.size} 条发送等待回执确认`);
    out.seenCount = seen.size;
    return out;
  }

  // ---- 轮询主循环 -----------------------------------------------------------
  /** 服务端可能通过登录态下发新的 baseurl；这里在运行中切换端点。 */
  function applyBaseUrl(next) {
    if (!next || typeof next !== 'string') return;
    if (next.replace(/\/+$/, '') === client.baseUrl) return;
    log.info('weixin: 服务端下发新接入点', { baseUrl: next });
    client.setBaseUrl(next);
    baseUrl = next;
  }

  function start() {
    let stopped = false;
    let backoff = 1000;
    let staleSince = 0;
    const controller = new AbortController();

    (async () => {
      if (!currentToken) {
        log.error('weixin: 无令牌，长轮询未启动。请先 --login');
        return;
      }
      log.info('weixin: 开始长轮询', { apiBase: client.baseUrl, stateFile: stateFile || '(none)' });
      while (!stopped) {
        try {
          const resp = await client.getUpdates(buf, {
            signal: controller.signal,
            timeoutMs: pollTimeoutMs,
          });
          backoff = 1000;
          if (resp && resp.staleToken) {
            // 令牌陈旧（-14）：窗口内静默继续轮（服务端可能自愈），
            // 超过窗口才当过期处理——瞬时 -14 不该把用户赶去重扫。
            const now = Date.now();
            if (!staleSince) staleSince = now;
            if (now - staleSince > TOKEN_STALE_WINDOW_MS) {
              onError
                ? onError(new Error('weixin: 令牌确认过期（-14 持续超过 1 小时），请重新扫码登录'))
                : log.error('weixin: 令牌确认过期（-14 持续超过 1 小时），请重新扫码登录');
              staleSince = now; // 报过一次后重新计窗，别每分钟吵一次
            } else {
              log.warn('weixin: 令牌陈旧（-14），继续轮询等待自愈');
            }
            await sleepImpl(backoff);
            continue;
          }
          staleSince = 0;
          if (resp && typeof resp.get_updates_buf === 'string' && resp.get_updates_buf !== buf) {
            buf = resp.get_updates_buf;
            persist(false);
          }
          if (resp && resp.baseurl) applyBaseUrl(resp.baseurl);
          noteEchoIds(resp && resp.msgs);

          // 去重：服务端偶发重投，同一条 message_id 只处理一遍
          const { fresh, newIds } = seen.filter(resp && resp.msgs, (m) => (m && m.message_id != null ? String(m.message_id) : ''));
          const entries = extractInbound(fresh);

          // 连拍合并：处理前看一眼这轮有多少条；处理完、发送前再复查有没有
          // 新消息进来，有就并进同一轮——用户连发几条只回一条。
          let pending = entries;
          let replies = [];
          let rounds = 0;
          while (pending.length > 0 && !stopped) {
            for (const entry of pending) {
              if (stopped) break;
              const r = await repliesForEntry(entry);
              replies.push(...r);
              // 处理成功才记 seen：崩在中间时游标未推进，服务端重投，
              // 已处理的被 seen 滤掉，没处理的下一轮补上——不丢不重。
              if (entry.messageId) seen.mark([entry.messageId]);
            }
            if (!coalesce || stopped) break;
            rounds++;
            if (rounds > COALESCE_ROUNDS) break;
            const more = await client.getUpdates(buf, { timeoutMs: COALESCE_POLL_MS, signal: controller.signal });
            if (more && typeof more.get_updates_buf === 'string' && more.get_updates_buf !== buf) {
              buf = more.get_updates_buf;
              persist(false);
            }
            noteEchoIds(more && more.msgs);
            const again = seen.filter(more && more.msgs, (m) => (m && m.message_id != null ? String(m.message_id) : ''));
            if (again.newIds.length) seen.mark(again.newIds);
            pending = extractInbound(again.fresh);
          }
          if (replies.length > 0 && !stopped) {
            if (typing) {
              // 批量里第一个带 context_token 的用户亮「正在输入」
              const first = entries.find((e) => e.contextToken) || entries[0];
              if (first) {
                await setTyping(first.from, 'start', first.contextToken);
                try {
                  await flushReplies(replies);
                } finally {
                  await setTyping(first.from, 'stop', first.contextToken);
                }
              } else {
                await flushReplies(replies);
              }
            } else {
              await flushReplies(replies);
            }
          }
          if (newIds.length) persist(true);
        } catch (e) {
          if (stopped) break;
          onError ? onError(e) : log.warn('weixin getupdates 失败：' + String(e && e.message || e));
          await sleepImpl(backoff);
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
      }
      persist(true);
      log.info('weixin: 长轮询已停止');
    })();

    return {
      stop() {
        stopped = true;
        controller.abort();
        persist(true);
      },
      get getUpdatesBuf() { return buf; },
      get stopped() { return stopped; },
      get loggedIn() { return Boolean(currentToken); },
    };
  }

  return {
    client, handleMessage, start, persist,
    sendText: (to, text) => client.sendText(to, text, { token: currentToken }),
    sendProactive,
    sendMediaFile,
    health,
    /** 令牌刷新后（重新登录）写回状态文件。 */
    setToken(next, { baseUrl: newBase } = {}) {
      currentToken = next;
      if (newBase) client.setBaseUrl(newBase);
      client.setToken(next);
      persist(true);
    },
    get token() { return currentToken; },
    get baseUrl() { return client.baseUrl; },
  };
}

module.exports = { createWeixinAdapter, readState, writeState };
