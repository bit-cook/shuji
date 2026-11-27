'use strict';
/**
 * 微信适配器 v0.8 行为测试：去重、幂等、连拍合并、typing、回执、
 * 主动推送、入站媒体、令牌陈旧窗口。
 * 全部打 mock iLink 服务器，不需要真实凭证。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWeixinAdapter } = require('../src/adapters/weixin');
const { createRouter } = require('../src/core');
const { createMockIlink } = require('../../../test/mock-ilink');

function makeRouter(allowFrom = ['wx-1']) {
  return createRouter({
    mc: {
      async get(p) {
        if (p === '/api/agents') return [{ agentId: 'node-a', status: 'online', model: 'm1' }];
        throw new Error('404');
      },
      async post() { return { ok: true, id: 't-1' }; },
    },
    allowFrom, audit: { record() {} }, isoNow: () => '2026-01-01T00:00:00.000Z',
  });
}

function tmpStateFile(name = 'weixin-state.json') {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cardinal-wx08-')), name);
}

async function waitFor(fn, { timeout = 5000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

// ---- 入站去重 ----------------------------------------------------------------

test('去重：服务端重投同一条 message_id，只处理一回', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    // 同一条消息来两遍（服务端偶发行为）
    ilink.pushUserText({ from: 'wx-1', text: '/ping', messageId: 'dup-1' });
    ilink.pushUserText({ from: 'wx-1', text: '/ping', messageId: 'dup-1' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应至少回复一条');
    // 再等一轮确认没有第二条回复
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(ilink.state.sent.length, 1, '重投的命令不能被再执行一遍');
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- 发送幂等 ----------------------------------------------------------------

test('幂等：同一 key 的二次发送被账本挡下（防双发）', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({ router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}` });
  await adapter.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'k-1', contextToken: 'ctx-1' });
  await adapter.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'k-1', contextToken: 'ctx-1' });
  assert.equal(ilink.state.sent.length, 1, '同一 message_id 的第二次处理不得再发');
  await ilink.close();
});

test('幂等：账本落盘，重启后同一 key 仍然只发一次', async () => {
  const file = tmpStateFile();
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const a1 = createWeixinAdapter({ router: makeRouter(), token: 'tok', stateFile: file, apiBase: `http://127.0.0.1:${port}` });
  await a1.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'restart-1', contextToken: 'ctx-1' });
  assert.equal(ilink.state.sent.length, 1);
  // 模拟重启：同目录新建适配器（账本从磁盘恢复）
  const a2 = createWeixinAdapter({ router: makeRouter(), token: 'tok', stateFile: file, apiBase: `http://127.0.0.1:${port}` });
  await a2.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'restart-1', contextToken: 'ctx-1' });
  assert.equal(ilink.state.sent.length, 1, '重启不能把已发送的记忆丢掉');
  await ilink.close();
});

test('发送带 client_id 与 message_state（服务端去重的凭据）', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({ router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}` });
  await adapter.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'cid-1' });
  const sent = ilink.state.sent[0];
  assert.match(sent.client_id, /^cardinal-wechat-[0-9a-f]+$/, 'client_id 必须带');
  assert.equal(sent.message_state, 2, 'message_state=2 是正常发送态');
  await ilink.close();
});

// ---- 连拍合并 ----------------------------------------------------------------

test('连拍合并：同一轮两条命令只回一条（合并文本）', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserText({ from: 'wx-1', text: '/ping' });
    ilink.pushUserText({ from: 'wx-1', text: '/list' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回复');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(ilink.state.sent.length, 1, '连发两条只回一条');
    const text = ilink.state.sent[0].item_list[0].text_item.text;
    assert.match(text, /pong/, '合并回复含第一条的结果');
    assert.match(text, /node-a/, '合并回复含第二条的结果');
  } finally {
    handle.stop();
    await ilink.close();
  }
});

test('连拍合并：处理途中到达的新消息并进同一轮（发送前复查）', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserText({ from: 'wx-1', text: '/ping' });
    // 50ms 后到：落在「发送前复查」那个短轮询窗口内（桩持有 150ms）
    await new Promise((r) => setTimeout(r, 50));
    ilink.pushUserText({ from: 'wx-1', text: '/list' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回复');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(ilink.state.sent.length, 1, '复查捕获的新消息应与原轮合并，只回一条');
    assert.match(ilink.state.sent[0].item_list[0].text_item.text, /node-a/);
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- typing -----------------------------------------------------------------

test('typing：回复期间亮「正在输入」，回复后熄灭', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserText({ from: 'wx-1', text: '/ping', contextToken: 'ctx-1' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回复');
    await waitFor(() => (ilink.state.typing || []).some((t) => t.status === 2));
    const typing = ilink.state.typing || [];
    assert.ok(typing.some((t) => t.status === 1 && t.ilink_user_id === 'wx-1'), '应先亮 start');
    assert.ok(typing.some((t) => t.status === 2), '回复后应熄灭');
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- 回执确认 ----------------------------------------------------------------

test('回执：发出后待确认，收到回显后清零', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserText({ from: 'wx-1', text: '/ping' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回复');
    const h1 = await adapter.health();
    assert.ok(h1.warnings.some((w) => /等待回执/.test(w)), '发送后应等待回执确认');
    // 服务端回显机器人自己的消息 = 投递确认
    ilink.pushBotEcho({ messageId: 'sent-1', text: 'pong' });
    const deadline = Date.now() + 3000;
    let h2 = await adapter.health();
    while (h2.warnings.some((w) => /等待回执/.test(w)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      h2 = await adapter.health();
    }
    assert.ok(!h2.warnings.some((w) => /等待回执/.test(w)), '收到回执后不再挂账');
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- 主动推送 ----------------------------------------------------------------

test('主动推送：用入站缓存的 context_token 发，同内容不重发', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({ router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}` });
  // 先让用户发一条，缓存 context_token
  await adapter.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'seed-1', contextToken: 'ctx-seed' });
  const r1 = await adapter.sendProactive('wx-1', '告警：node-a 离线');
  assert.equal(r1.skipped, false);
  assert.equal(r1.usedContextToken, true);
  assert.equal(ilink.state.sent[1].context_token, 'ctx-seed', '主动推送应带缓存票据');
  const r2 = await adapter.sendProactive('wx-1', '告警：node-a 离线');
  assert.equal(r2.skipped, true, '同一内容 24 小时内不重发（账本 TTL）');
  assert.equal(ilink.state.sent.length, 2);
  await ilink.close();
});

test('主动推送：没有缓存票据时无票发送（兜底）', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({ router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}` });
  const r = await adapter.sendProactive('wx-stranger', '你好');
  assert.equal(r.skipped, false);
  assert.equal(r.usedContextToken, false);
  assert.equal(ilink.state.sent[0].context_token, undefined);
  await ilink.close();
});

// ---- 入站媒体 ----------------------------------------------------------------

test('入站媒体：图片下载落盘并回执（0600 + 解密内容）', async () => {
  const file = tmpStateFile();
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', stateFile: file, apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserMedia({ from: 'wx-1', itemType: 2, messageId: 'img-1', contextToken: 'ctx-1' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回执');
    const text = ilink.state.sent[0].item_list[0].text_item.text;
    assert.match(text, /已收到图片/);
    const m = text.match(/(\/\S+\.jpg)/);
    assert.ok(m, '回执应带落盘路径');
    const saved = fs.readFileSync(m[1]);
    assert.equal(saved.toString(), 'fake-media-payload-0123456789', '落盘的应是解密后的原文');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(m[1]).mode & 0o777, 0o600, '媒体文件 0600');
    }
  } finally {
    handle.stop();
    await ilink.close();
  }
});

test('入站媒体：文件带文件名，回执点名', async () => {
  const file = tmpStateFile();
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', stateFile: file, apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserMedia({ from: 'wx-1', itemType: 4, messageId: 'file-1' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回执');
    assert.match(ilink.state.sent[0].item_list[0].text_item.text, /《report\.xlsx》/);
  } finally {
    handle.stop();
    await ilink.close();
  }
});

test('入站语音：带转写文本时当命令执行', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
  });
  const handle = adapter.start();
  try {
    ilink.pushUserMedia({ from: 'wx-1', itemType: 3, messageId: 'voice-1', text: '/ping' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '应回复');
    assert.match(ilink.state.sent[0].item_list[0].text_item.text, /pong/);
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- 令牌陈旧 ----------------------------------------------------------------

test('令牌陈旧（-14）：窗口内继续轮不当过期，不惊动用户', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const errors = [];
  const adapter = createWeixinAdapter({
    router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}`, pollTimeoutMs: 5000,
    onError: (e) => errors.push(e),
  });
  const handle = adapter.start();
  try {
    ilink.pushUserText({ from: 'wx-1', text: '/ping' });
    assert.ok(await waitFor(() => ilink.state.sent.length >= 1), '陈旧窗口内消息仍应处理');
    assert.equal(errors.length, 0, '瞬时 -14 不得当过期上报');
  } finally {
    handle.stop();
    await ilink.close();
  }
});

// ---- 健康自检 ----------------------------------------------------------------

test('health：未登录时报问题，登录后探活', async () => {
  const ilink = createMockIlink();
  const port = await ilink.listen();
  const offline = createWeixinAdapter({ router: makeRouter(), token: '', apiBase: `http://127.0.0.1:${port}` });
  const h0 = await offline.health();
  assert.equal(h0.loggedIn, false);
  assert.ok(h0.problems.some((p) => /未登录/.test(p)));

  const adapter = createWeixinAdapter({ router: makeRouter(), token: 'tok', apiBase: `http://127.0.0.1:${port}` });
  await adapter.handleMessage({ from: 'wx-1', text: '/ping', messageId: 'h-1', contextToken: 'ctx-h' });
  const h1 = await adapter.health();
  assert.equal(h1.loggedIn, true);
  assert.equal(h1.probe.ok, true, '有缓存票据时应探活');
  await ilink.close();
});
