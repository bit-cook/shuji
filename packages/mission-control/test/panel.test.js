'use strict';
/**
 * 网页面板：会话鉴权、只读边界、登录限流。
 * 面板是新的攻击面，所以这里逐条钉住它的安全属性，而不是只测渲染。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPanel, parseCookies, sign, COOKIE_NAME, DEFAULT_SESSION_TTL_MS } = require('../src/panel');
const { createControlServer } = require('../src/server');
const { createStore } = require('../src/store');
const { createRateLimiter } = require('../src/ratelimit');
const { parseConfig } = require('../src/config');

const API_KEY = 'k'.repeat(32);

function makeStore(dir) {
  return createStore({ dbPath: `${dir}/mc.db`, now: () => Date.now(), logger: { debug() {}, info() {}, warn() {}, error() {} } });
}

function makeServer(store, extra = {}) {
  const { config } = parseConfig({ MC_API_KEY: API_KEY, ...extra }, { cwd: '/tmp' });
  const panel = createPanel({
    store, config, now: extra.now || (() => Date.now()),
    loginLimiter: createRateLimiter({ perMinute: 5, burst: 5 }),
  });
  return createControlServer({ config, store, panel });
}

async function withServer(fn, extra = {}) {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardinal-panel-'));
  const store = makeStore(dir);
  const srv = makeServer(store, extra);
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    await fn(base, store);
  } finally {
    await srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function cookieFrom(res) {
  const set = res.headers.get('set-cookie') || '';
  const m = set.match(new RegExp(`${COOKIE_NAME}=([^;]*)`));
  return m ? m[1] : '';
}

async function login(base, key = API_KEY) {
  const res = await fetch(`${base}/panel/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: key }),
  });
  return { res, cookie: cookieFrom(res) };
}

test('parseCookies：分号与等号都按 Cookie 头格式切', () => {
  assert.deepEqual(parseCookies({ headers: { cookie: 'a=1; b=2' } }), { a: '1', b: '2' });
  assert.deepEqual(parseCookies({ headers: {} }), {});
});

test('会话 Cookie：三段结构，改任何一段都验不过', () => {
  const sid = 'a'.repeat(32);
  const exp = String(Date.now() + 60000);
  const good = `${sid}.${exp}.${sign(API_KEY, sid, exp)}`;
  const parts = good.split('.');
  assert.equal(parts.length, 3);
  // 篡改过期时间：签名对不上
  assert.notEqual(sign(API_KEY, sid, String(Number(exp) + 1)), parts[2]);
  // 换一把 Key：签名对不上
  assert.notEqual(sign('other-key', sid, exp), parts[2]);
  // 换会话号：签名对不上
  assert.notEqual(sign(API_KEY, 'b'.repeat(32), exp), parts[2]);
});

test('GET /panel：未登录也返回页面（登录表单在页面里）', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/panel`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /枢机 · 控制面板/);
    assert.match(html, /panel\/login/);
    assert.ok(!/MC_API_KEY/.test(html), '页面里不得出现 API Key 字样以外的密钥提示');
  });
});

test('GET /panel/api/snapshot：无会话 401', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/panel/api/snapshot`);
    assert.equal(res.status, 401);
  });
});

test('GET /panel/api/session：未登录 200 + authenticated:false，并下发实际有效期', async () => {
  // 登录表单上的「会话有效期 N」按这个值渲染。面板自己写死数字的话，
  // 改 MC_PANEL_SESSION_TTL_MS 之后页面说的是旧值。
  await withServer(async (base) => {
    const res = await fetch(`${base}/panel/api/session`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.authenticated, false);
    assert.equal(body.sessionTtlSec, DEFAULT_SESSION_TTL_MS / 1000);
  });
});

test('GET /panel/api/session：有效期跟随配置，不写死', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/panel/api/session`)).json();
    assert.equal(body.sessionTtlSec, 3600, '改 MC_PANEL_SESSION_TTL_MS 后必须原样下发');
  }, { MC_PANEL_SESSION_TTL_MS: '3600000' });
});

test('面板页面：所有 fetch 都是绝对路径（/panel/ 带尾斜杠时不会拼错）', async () => {
  // 相对路径的坑：用户访问 /panel/ （浏览器很爱补尾斜杠），前端 fetch('panel/login')
  // 会解析成 /panel/panel/login → 404，而 404 又被显示成「API Key 不正确」，
  // 于是正确的密钥也进不来，且报错指向完全错误的方向。
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/panel`)).text();
    const paths = [...html.matchAll(/fetch\('([^']+)'/g)].map((m) => m[1]);
    assert.ok(paths.length >= 4, '应至少覆盖 session / login / snapshot / logout 四处，实际：' + JSON.stringify(paths));
    for (const p of paths) {
      assert.ok(p.startsWith('/'), '面板端点必须用绝对路径：' + p);
      assert.ok(p.startsWith('/panel/'), '面板端点必须挂在 /panel/ 下：' + p);
    }
    // 页面里不得残留相对写法
    assert.ok(!/fetch\('(?!\/)/.test(html), '仍有相对路径的 fetch');
  });
});

test('面板端点：/panel/ 带尾斜杠也返回页面，且 /panel/panel/* 明确 404', async () => {
  await withServer(async (base) => {
    const page = await fetch(`${base}/panel/`);
    assert.equal(page.status, 200, '带尾斜杠也要给页面，否则用户看到的是 404 页');
    assert.match(await page.text(), /枢机 · 控制面板/);

    // 这一条把缺陷钉死：只要前端还在用相对路径，这里必然 404
    const doubled = await fetch(`${base}/panel/panel/login`, { method: 'POST' });
    assert.equal(doubled.status, 404, '/panel/panel/login 必须是 404，证明相对路径会拼错');

    const real = await fetch(`${base}/panel/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: API_KEY }),
    });
    assert.equal(real.status, 200, '绝对路径的登录端点必须可用');
  });
});

test('登录失败按状态码给出准确原因，不把一切都说成密钥错误', async () => {
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/panel`)).text();
    // 401 才对应「API Key 不正确」；503 与其它状态码要有自己的文案
    assert.match(html, /面板不可用：服务端未配置密钥/);
    assert.match(html, /登录失败（HTTP /);
    assert.match(html, /会话检查失败（HTTP /);
  });
});

test('面板页面：禁用 JavaScript 时有明确提示，且载入卡住有出口', async () => {
  // 页面初始内容是「正在载入…」，整个面板由 JS 渲染。render() 因任何原因没跑完
  // （脚本被拦截、请求挂起、端口转发没建立），用户会被永久留在这句话上，
  // 既不知道该重试还是该换浏览器——这是比报错更糟的一种失败。
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/panel`)).text();
    assert.match(html, /<noscript>[\s\S]*JavaScript[\s\S]*<\/noscript>/,
      '禁用 JS 时必须说明原因，而不是留一句「正在载入…」');
    assert.match(html, /id="retry"/, '载入超时后要给出重试按钮');
    assert.match(html, /aria-busy="true"/, '初始仍标记为载入中，自愈定时器据此判断');
  });
});

test('登录：正确的 API Key 换到 HttpOnly + SameSite=Strict 的会话 Cookie', async () => {
  await withServer(async (base) => {
    const { res, cookie } = await login(base);
    assert.equal(res.status, 200);
    assert.ok(cookie, '应下发会话 Cookie');
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, new RegExp(`Max-Age=${Math.floor(DEFAULT_SESSION_TTL_MS / 1000)}`));
  });
});

test('登录：错误的 API Key 401 且不下发 Cookie', async () => {
  await withServer(async (base) => {
    const { res, cookie } = await login(base, 'wrong-key-entirely');
    assert.equal(res.status, 401);
    assert.equal(cookie, '');
  });
});

test('快照：登录后拿得到汇总与 Agent 明细', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online', model: 'm1', usage: { tokens: 1200, costUsd: 0.5 } });
    store.applyHeartbeat({ agentId: 'node-b', status: 'online', model: 'm2', usage: { tokens: 300, costUsd: 0.1 } });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totals.agents, 2);
    assert.equal(body.totals.online, 2);
    assert.equal(body.totals.tokens, 1500);
    assert.equal(body.agents.length, 2);
    assert.equal(body.totals.offline, 0);
  });
});

test('快照：汇总与各行之和必须一致（同一份 Agent 列表算出）', async () => {
  // 汇总与明细若分两次读 Agent 表，夹在中间的那次心跳只会进汇总不进行表格，
  // KPI 总数与各行之和对不上——而这种不一致在页面上没有任何提示。
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online', usage: { tokens: 1200, costUsd: 0.5 } });
    store.applyHeartbeat({ agentId: 'node-b', status: 'online', usage: { tokens: 300, costUsd: 0.1 } });
    const t = store.createTask({ agentId: 'node-a', title: 'x' });
    store.claimTask(t.task.id, 'w');
    store.completeTask(t.task.id, { status: 'done', tokens: 700, costUsd: 0.25 });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    const sumTokens = body.agents.reduce((n, a) => n + a.tokens, 0);
    const sumCost = body.agents.reduce((n, a) => n + a.costUsd, 0);
    assert.equal(body.totals.tokens, sumTokens, 'KPI 总数要等于各行之和');
    assert.ok(Math.abs(body.totals.costUsd - sumCost) < 1e-9, '成本合计要等于各行之和');
    assert.equal(body.totals.tasks, body.agents.reduce((n, a) => n + a.tasks, 0), '任务数要等于各行之和');
    assert.equal(body.totals.tasksByStatus.done, 1);
  });
});

test('快照：心跳 detail 与任务 result 都不得进浏览器', async () => {
  // detail 里可能带心跳原文（命令、会话内容），result 里可能带命令输出。
  // 面板只读也要按最小必要下发，否则一次快照就把这些带进浏览器。
  await withServer(async (base, store) => {
    store.applyHeartbeat({
      agentId: 'node-a', status: 'online',
      detail: { command: 'dispatch 夜间巡检', sessions: 7 },
    });
    const t = store.createTask({ agentId: 'node-a', title: '夜间巡检一次' });
    store.claimTask(t.task.id, 'worker-1');
    store.completeTask(t.task.id, { status: 'done', result: 'SECRET_OUTPUT', tokens: 42 });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    const joined = JSON.stringify(body);
    assert.ok(!joined.includes('SECRET_OUTPUT'), '任务结果不得下发');
    assert.ok(!joined.includes('夜间巡检一次') || joined.includes('title'), '标题可以下发，结果不行');
    for (const a of body.agents) {
      assert.ok(!('detail' in a), 'Agent 不得包含 detail 原样字段');
      // detail 里只挑排障需要的几项
      for (const k of Object.keys(a)) {
        assert.ok(!['command', 'payload', 'raw'].includes(k), '不得透传 detail 里的 ' + k);
      }
    }
    for (const r of body.recentTasks) {
      assert.ok(!('result' in r), '任务不得包含 result');
    }
  });
});

test('快照：心跳流水只带时间与状态', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online', detail: { command: '敏感' } });
    store.applyHeartbeat({ agentId: 'node-a', status: 'offline' });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    const a = body.agents.find((x) => x.agentId === 'node-a');
    assert.ok(Array.isArray(a.heartbeats) && a.heartbeats.length >= 1, '应带心跳流水用于时间线');
    for (const h of a.heartbeats) {
      assert.deepEqual(Object.keys(h).sort(), ['at', 'status'], '流水项只含时间与状态');
      assert.equal(typeof h.at, 'number');
    }
    // 新的在前，前端画时间线反过来
    assert.ok(a.heartbeats[0].at >= a.heartbeats[a.heartbeats.length - 1].at);
  });
});

test('快照：最近任务跨 Agent 按时间倒排，且带耗时', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online' });
    store.applyHeartbeat({ agentId: 'node-b', status: 'online' });
    const t1 = store.createTask({ agentId: 'node-a', title: '第一个' });
    const t2 = store.createTask({ agentId: 'node-b', title: '第二个' });
    store.claimTask(t1.task.id, 'w');
    store.completeTask(t1.task.id, { status: 'done', tokens: 10 });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    assert.ok(body.recentTasks.length >= 2);
    const ids = body.recentTasks.map((r) => r.id);
    assert.ok(ids.indexOf(t2.task.id) < ids.indexOf(t1.task.id), '新的在前');
    const done = body.recentTasks.find((r) => r.id === t1.task.id);
    assert.equal(done.status, 'done');
    assert.equal(done.tokens, 10);
    assert.equal(typeof done.durationMs, 'number', '已完成任务应带耗时');
    const open = body.recentTasks.find((r) => r.id === t2.task.id);
    assert.equal(open.durationMs, null, '未完成任务没有耗时');
  });
});

test('快照：心跳与任务用量分开给，前端不必自己减', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online', usage: { tokens: 100, costUsd: 0.1 } });
    const t = store.createTask({ agentId: 'node-a', title: 'x' });
    store.claimTask(t.task.id, 'w');
    store.completeTask(t.task.id, { status: 'done', tokens: 50, costUsd: 0.05 });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const a = (await res.json()).agents.find((x) => x.agentId === 'node-a');
    assert.equal(a.heartbeatTokens, 100);
    assert.equal(a.taskTokens, 50);
    assert.equal(a.tokens, 150);
    assert.ok(Math.abs(a.costUsd - 0.15) < 1e-9, '成本应合并心跳与任务');
  });
});

test('快照：含控制面自身的行数与心跳超时设定', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'node-a', status: 'online' });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    assert.ok(body.server.heartbeatRows >= 1);
    assert.ok(body.server.taskRows >= 0);
    assert.equal(typeof body.staleSec, 'number');
    assert.equal(typeof body.generatedAt, 'string');
  });
});

test('快照：主动上报 offline 的 Agent 不计入「在线」', async () => {
  await withServer(async (base, store) => {
    store.applyHeartbeat({ agentId: 'alive', status: 'online' });
    store.applyHeartbeat({ agentId: 'stopped', status: 'offline' });
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    const body = await res.json();
    assert.equal(body.totals.agents, 2);
    assert.equal(body.totals.online, 1, 'offline 的 Agent 不得被数进在线');
    const stopped = body.agents.find((a) => a.agentId === 'stopped');
    assert.equal(stopped.stale, false, '它是自己报的 offline，纠偏标记不适用');
  });
});

test('快照：会话被篡改（换会话号 / 改过期时间）一律 401', async () => {
  await withServer(async (base) => {
    const { cookie } = await login(base);
    const [sid, exp, mac] = cookie.split('.');
    for (const bad of [
      `${'0'.repeat(32)}.${exp}.${mac}`,        // 换会话号
      `${sid}.${Number(exp) + 60000}.${mac}`,   // 改过期时间
      `${sid}.${exp}.${'x'.repeat(43)}`,        // 换签名
      `${sid}.${exp}`,                          // 少一段
    ]) {
      const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${bad}` } });
      assert.equal(res.status, 401, `篡改后的 Cookie 不应放行：${bad}`);
    }
  });
});

test('快照：过期会话 401（过期时间就在签名里，服务端时钟到了就不认）', async () => {
  await withServer(async (base) => {
    const now = Date.now();
    const sid = 'c'.repeat(32);
    const exp = String(now - 1000); // 已经过期
    const cookie = `${sid}.${exp}.${sign(API_KEY, sid, exp)}`;
    const res = await fetch(`${base}/panel/api/snapshot`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    assert.equal(res.status, 401);
  });
});

test('退出登录：Cookie 被置空', async () => {
  await withServer(async (base) => {
    const { cookie } = await login(base);
    const res = await fetch(`${base}/panel/logout`, {
      method: 'POST', headers: { cookie: `${COOKIE_NAME}=${cookie}` },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), /Max-Age=0/);
  });
});

test('登录限流：连续错 5 次后第 6 次直接被挡（429），正确密钥也进不来', async () => {
  await withServer(async (base) => {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/panel/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: 'nope' }),
      });
      assert.equal(r.status, 401, `第 ${i + 1} 次应仍在校验密钥`);
    }
    const blocked = await fetch(`${base}/panel/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'nope' }),
    });
    assert.equal(blocked.status, 429);
    // 限流是按 IP 的，这时连正确的密钥也进不去——这正是防爆破想要的行为
    const evenRight = await fetch(`${base}/panel/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: API_KEY }),
    });
    assert.equal(evenRight.status, 429);
  });
});

test('面板请求体超限同样 413 + 断链提示（与 /api/* 同口径）', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/panel/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: API_KEY, blob: 'x'.repeat(2 * 1024 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.match(await res.text(), /payload too large/);
  });
});

test('面板是只读的：面板路径下没有任何写端点', async () => {
  await withServer(async (base) => {
    const { cookie } = await login(base);
    const h = { cookie: `${COOKIE_NAME}=${cookie}`, 'Content-Type': 'application/json' };
    // 控制面真正的写端点不在面板前缀下
    for (const [method, path] of [
      ['POST', '/panel/api/tasks'],
      ['POST', '/panel/api/tasks/t-1/claim'],
      ['POST', '/panel/api/tasks/t-1/complete'],
      ['POST', '/panel/api/agents/heartbeat'],
      ['POST', '/panel/api/dispatch'],
      ['DELETE', '/panel/api/agents/node-a'],
    ]) {
      const res = await fetch(`${base}${path}`, { method, headers: h, body: '{}' });
      assert.ok([404, 405].includes(res.status), `${method} ${path} 不应存在，实际 ${res.status}`);
    }
    // 面板挂载点之外的原生端点仍走 Bearer，不会因为面板会话而放行
    const res = await fetch(`${base}/api/agents`, { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    assert.equal(res.status, 401, '面板会话不得顶替 Bearer 鉴权');
  });
});

test('MC_PANEL=0 时面板整体关闭', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardinal-panel-off-'));
  const store = makeStore(dir);
  const srv = makeServer(store, { MC_PANEL: '0' });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    for (const p of ['/panel', '/panel/login', '/panel/api/snapshot']) {
      const res = await fetch(`${base}${p}`, { method: p.endsWith('login') ? 'POST' : 'GET' });
      assert.equal(res.status, 404, `${p} 应随面板一起关闭`);
    }
  } finally {
    await srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('面板请求也进审计（与 /api/* 同一套门）', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardinal-panel-audit-'));
  const store = makeStore(dir);
  const auditFile = path.join(dir, 'audit.jsonl');
  const { config } = parseConfig({ MC_API_KEY: API_KEY, MC_AUDIT_LOG: auditFile }, { cwd: dir });
  const srv = createControlServer({
    config, store,
    audit: require('../src/audit').createAudit({ file: auditFile }),
    panel: createPanel({ store, config, loginLimiter: createRateLimiter({ perMinute: 5, burst: 5 }) }),
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    const before = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').length : 0;
    await fetch(`${base}/panel`);
    await fetch(`${base}/panel/api/snapshot`); // 401 也要留痕
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    assert.ok(lines.length >= before + 2, `面板请求应逐条留痕，实际新增 ${lines.length - before} 条`);
    const paths = lines.map((l) => JSON.parse(l).path);
    assert.ok(paths.includes('/panel'), '登录页访问要留痕');
    assert.ok(paths.includes('/panel/api/snapshot'), '被拒的快照请求也要留痕');
  } finally {
    await srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
