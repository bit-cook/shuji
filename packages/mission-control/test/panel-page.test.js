'use strict';
/**
 * 面板内嵌脚本的行为测试。
 *
 * 前面几轮故障都是「页面停在正在载入…」：一次是端点写成相对路径，一次是
 * session 返回 200 + authenticated:false 时没有分支处理。共同点是语法正确、
 * 端点也对，纯字符串断言全都抓不到。所以这里把 script 抽出来，在一个最小 DOM
 * 桩上真的跑一遍，按服务端的每种响应分别验证页面去了哪里。
 *
 * DOM 桩不做 HTML 解析，靠两件事支撑交互测试：
 *   - 用 id 登记的元素（真实页面里 getElementById 取到的那些）；
 *   - 测试手工造的虚拟元素，按 dataset 与 classList 响应选择器。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { PAGE_HTML } = require('../src/panel-page');

const INLINE_JS = [...PAGE_HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)][0][1];

function res(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

/** 虚拟元素：有 dataset、classList、attrs 与可触发的监听器。 */
function vEl(extra = {}) {
  const listeners = {};
  const attrs = { ...(extra.attrs || {}) };
  // 真实 DOM 里 data-* 同时存在于 dataset 与 getAttribute 两侧，
  // 面板代码两种读法都用（matches 走 dataset，事件里走 getAttribute）。
  for (const [k, v] of Object.entries(extra.dataset || {})) attrs[`data-${k}`] = v;
  const el = {
    innerHTML: '',
    textContent: '',
    style: {},
    attrs,
    dataset: { ...(extra.dataset || {}) },
    classes: new Set(extra.classes || []),
    value: extra.value,
    listeners,
    classList: {
      add(c) { el.classes.add(c); },
      remove(c) { el.classes.delete(c); },
      contains(c) { return el.classes.has(c); },
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return (k in el.attrs) ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    focus() {},
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    fire(type, ev = {}) {
      const e = {
        type,
        target: el,
        currentTarget: el,
        preventDefault() {},
        stopPropagation() {},
        clientX: 0,
        clientY: 0,
        key: '',
        ...ev,
      };
      for (const fn of (listeners[type] || []).slice()) fn(e);
    },
  };
  return el;
}

/**
 * 在最小 DOM 桩上执行面板脚本。
 * routes：URL → 响应；值为 'hang' 时表示永不 resolve（模拟请求挂起）。
 */
function runPage(routes = {}, { hang = false } = {}) {
  const byId = new Map();
  const virtual = [];
  const el = (id) => {
    if (!byId.has(id)) {
      byId.set(id, vEl({
        // 真实 HTML 里 #app 带 aria-busy="true"、初始内容是「正在载入…」，
        // 自愈定时器靠这两样判断页面是否还停在初始状态。桩给成空值会让
        // 自愈逻辑直接返回，断言也失去参照。
        attrs: id === 'app' ? { 'aria-busy': 'true' } : {},
      }));
      if (id === 'app') byId.get(id).innerHTML = '正在载入…';
    }
    return byId.get(id);
  };
  const calls = [];
  const timers = [];
  const intervals = [];
  const app = el('app');

  // 选择器匹配：面板用到 [data-x]、.cls、tag.cls 三种形式
  function matches(node, sel) {
    const m = /^\[data-([a-z-]+)\]$/.exec(sel);
    if (m) {
      const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return node.dataset && node.dataset[key] != null;
    }
    const c = /^(?:[a-z]+)?\.([a-z-]+)$/.exec(sel);
    if (c) return node.classes && node.classes.has(c[1]);
    return false;
  }
  app.querySelectorAll = (sel) => virtual.filter((n) => matches(n, sel));

  const sandbox = {
    document: { getElementById: el, documentElement: el('documentElement') },
    fetch: (url) => {
      calls.push(url);
      if (hang) return new Promise(() => {});
      const hit = routes[url];
      // 路由值可以是函数，用来模拟「第一次成功、之后失败」这类序列
      const val = typeof hit === 'function' ? hit() : hit;
      return Promise.resolve(val || res(404, { message: 'no route ' + url }));
    },
    localStorage: { getItem: () => null, setItem() {} },
    location: { reload() {} },
    window: { scrollY: 0, scrollTo() {}, innerWidth: 1200, innerHeight: 800 },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(INLINE_JS, sandbox);
  return {
    elements: byId, el, calls, timers, intervals, sandbox, app,
    /** 登记一个虚拟元素，供面板的 querySelectorAll 选中 */
    register(node) { virtual.push(node); return node; },
    clearVirtual() { virtual.length = 0; },
    /** 手动跑一轮自动刷新 */
    tick() { const i = intervals[intervals.length - 1]; if (i) i.fn(); },
  };
}

/** 一条带心跳流水的 Agent。 */
function agent(id, over = {}) {
  return {
    agentId: id,
    status: 'online',
    reportedStatus: 'online',
    stale: false,
    model: 'gpt-5',
    framework: 'openclaw',
    lastSeenAt: Date.now(),
    registeredAt: Date.now() - 86400000,
    source: 'sidecar',
    unit: 'cardinal-weixin-bridge',
    sessions: 2,
    tokens: 3000,
    heartbeatTokens: 1000,
    taskTokens: 2000,
    costUsd: 0.0125,
    tasks: 4,
    done: 2,
    pending: 1,
    running: 1,
    failed: 0,
    cancelled: 0,
    // 心跳流水按服务端契约给：新的在前，前端渲染时反过来
    heartbeats: [
      { at: Date.now(), status: 'online' },
      { at: Date.now() - 150000, status: 'online' },
      { at: Date.now() - 300000, status: 'online' },
    ],
    ...over,
  };
}

const T0 = 1762300800000; // 2026-11-05T00:00:00Z

const SNAPSHOT = {
  generatedAt: new Date(T0).toISOString(),
  staleSec: 900,
  server: { heartbeatRows: 120, taskRows: 7, agentRows: 2 },
  totals: {
    agents: 2, online: 1, offline: 1, tokens: 5000, costUsd: 0.02, tasks: 5,
    tasksByStatus: { pending: 1, running: 1, done: 2, failed: 1, cancelled: 0 },
  },
  agents: [
    agent('weixin-bridge'),
    agent('telegram-bridge', {
      status: 'offline', stale: true, lastSeenAt: T0 - 4000 * 1000,
      tokens: 2000, heartbeatTokens: 0, taskTokens: 2000, tasks: 1, done: 0, pending: 0,
      running: 0, failed: 1, cancelled: 0,
      heartbeats: [{ at: T0 - 4000 * 1000, status: 'offline' }],
    }),
  ],
  recentTasks: [
    {
      id: 't-2', agentId: 'weixin-bridge', title: '整理周报', titleTruncated: false,
      status: 'running', createdAt: T0 - 60000, claimedAt: T0 - 30000, completedAt: null,
      claimedBy: 'weixin-bridge', durationMs: null, tokens: 800, costUsd: 0.004,
    },
    {
      id: 't-1', agentId: 'telegram-bridge', title: '一条很长的任务标题'.repeat(8),
      titleTruncated: true, status: 'failed', createdAt: T0 - 120000, claimedAt: T0 - 90000,
      completedAt: T0 - 80000, claimedBy: 'telegram-bridge', durationMs: 10000,
      tokens: 1200, costUsd: 0.008,
    },
  ],
};

/** 让 promise 链跑完：脚本里每层 then 都是一个微任务。 */
async function flush(times = 16) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** 走完登录并拿到快照，返回可交互的页面实例。 */
async function openPanel(routes = {}, snapshot = SNAPSHOT) {
  const p = runPage({
    '/panel/api/session': res(200, { authenticated: true }),
    '/panel/api/snapshot': res(200, snapshot),
    ...routes,
  });
  await flush();
  await flush();
  return p;
}

/**
 * 造一个控件、让面板把它绑上事件、再对它做一个动作。
 *
 * 面板是在每次渲染时一次性绑定事件的，所以控件必须先存在、再触发一次重渲染。
 * 这里借自动刷新那一轮 load() 完成重渲染——它走的是同一条 paint → bind 路径，
 * 和真实页面里 10 秒后刷新一次完全一致。
 */
async function act(p, spec, type = 'click', ev = {}) {
  p.clearVirtual();
  const node = p.register(vEl(spec));
  p.tick();
  await flush();
  await flush();
  node.fire(type, ev);
  return node;
}

/** 健康的快照：没有离线 Agent，也没有失败任务。 */
const HEALTHY = {
  ...SNAPSHOT,
  totals: { ...SNAPSHOT.totals, offline: 0, online: 2,
    tasksByStatus: { pending: 0, running: 0, done: 5, failed: 0, cancelled: 0 } },
  agents: [agent('weixin-bridge'), agent('telegram-bridge')],
  recentTasks: [],
};

describe('面板脚本按服务端响应决定页面去向', () => {
  test('session 401 → 显示登录表单', async () => {
    const p = runPage({ '/panel/api/session': res(401, { message: '未登录' }) });
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/, '401 后应出现登录表单');
    assert.equal(p.el('app').getAttribute('aria-busy'), 'false', '载入中标记应清除');
  });

  test('session 200 + authenticated:false → 显示登录表单', async () => {
    // 服务端对未登录的会话检查返回的是 200 + {"authenticated":false}，不是 401。
    // 少了这个分支，页面既不进登录表单也不报错，永远停在「正在载入…」，
    // 而请求其实成功了——服务端日志里只有一条 200，看不出任何异常。
    const p = runPage({ '/panel/api/session': res(200, { authenticated: false }) });
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/, '未登录必须落到登录表单');
    assert.equal(p.el('app').getAttribute('aria-busy'), 'false');
    assert.ok(!p.calls.includes('/panel/api/snapshot'), '未登录不该去要快照');
  });

  test('登录表单的会话有效期按服务端下发的秒数渲染，不写死 12 小时', async () => {
    // 面板原先在文案里写死「12 小时」。改 MC_PANEL_SESSION_TTL_MS 之后
    // 页面说的还是旧值，用户会以为改错了配置。
    for (const [sec, want] of [
      [43200, '12 小时'],      // 默认值
      [3600, '1 小时'],        // 整小时不带小数点
      [5400, '1.5 小时'],      // 半小时要说出来
      [72000, '20 小时'],      // 十小时以上不显示小数
      [1800, '30 分钟'],       // 不满 1 小时按分钟说
      [90, '2 分钟'],          // 不足 1 分钟按 1 分钟说
      [0, '服务端设定的时长'],   // 缺字段时不许显示「0 小时」
    ]) {
      const p = runPage({ '/panel/api/session': res(200, { authenticated: false, sessionTtlSec: sec }) });
      await flush();
      assert.match(p.el('app').innerHTML, new RegExp('会话有效期 ' + want.replace('.', '\\.')),
        `sessionTtlSec=${sec} 应显示「${want}」`);
    }
  });

  test('session 200 + authenticated:true → 直接要快照并渲染', async () => {
    const p = await openPanel();
    assert.ok(p.calls.includes('/panel/api/snapshot'), '已登录应去要快照');
    assert.match(p.el('app').innerHTML, /控制面板/);
  });

  test('session 检查非 2xx/401（如 404）→ 在表单上显示原因', async () => {
    const p = runPage({ '/panel/api/session': res(404, { message: 'no route' }) });
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/, '仍应落到登录表单');
    assert.match(p.el('err').textContent, /会话检查失败（HTTP 404）/,
      '失败原因要写出来，不能只说一句载入中');
  });

  test('快照 401（会话过期）→ 回到登录表单', async () => {
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': res(401, { message: '未登录或会话已过期' }),
    });
    await flush();
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/);
  });

  test('所有面板端点都是绝对路径', async () => {
    const p = runPage({ '/panel/api/session': res(401, {}) });
    await flush();
    assert.ok(p.calls.length >= 1);
    for (const u of p.calls) {
      assert.ok(u.startsWith('/panel/'), '端点必须绝对：' + u);
    }
  });

  test('登录失败按状态码给出不同文案', () => {
    for (const [status, expected] of [
      [401, /API Key 不正确/],
      [429, /尝试过于频繁/],
      [503, /面板不可用：服务端未配置密钥/],
      [500, /登录失败（HTTP /],
    ]) {
      assert.ok(expected.test(INLINE_JS), `状态码 ${status} 应有自己的文案`);
    }
  });

  test('请求挂起时 8 秒后给出重试出口', async () => {
    // fetch 永不 resolve 的极端情况（请求被拦、端口转发没建立）：页面不能
    // 永远停在「正在载入…」，用户看不出该重试还是该换浏览器。
    const p = runPage({}, { hang: true });
    await flush();
    assert.equal(p.el('app').innerHTML, '正在载入…', '请求挂着时保持初始状态');
    const bail = p.timers.find((t) => t.ms === 8000);
    assert.ok(bail, '应注册 8 秒自愈定时器');
    bail.fn();
    assert.match(p.el('app').innerHTML, /重试/);
    assert.match(p.el('app').innerHTML, /JavaScript/);
    assert.equal(p.el('app').getAttribute('aria-busy'), 'false');
  });

  test('成功进入后自愈定时器不再触发', async () => {
    const p = runPage({ '/panel/api/session': res(200, { authenticated: false }) });
    await flush();
    const bail = p.timers.find((t) => t.ms === 8000);
    bail.fn();
    assert.match(p.el('app').innerHTML, /API Key/, '已进入登录表单，自愈不得覆盖它');
  });

  test('状态展示：上报 offline 的 Agent 与纠偏一样显示「离线」', async () => {
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': res(200, {
        ...SNAPSHOT,
        totals: { ...SNAPSHOT.totals, agents: 2, online: 1 },
        agents: [
          { agentId: 'alive', status: 'online', stale: false, model: null, framework: null,
            source: null, lastSeenAt: 1700000000000, tasks: 0, tokens: 0 },
          { agentId: 'stopped', status: 'offline', stale: false, model: null, framework: null,
            source: null, lastSeenAt: 1700000000000, tasks: 0, tokens: 0 },
        ],
      }),
    });
    await flush();
    await flush();
    const html = p.el('app').innerHTML;
    assert.match(html, /在线/, 'online 的 Agent 显示在线');
    assert.equal((html.match(/离线/g) || []).length >= 2, true,
      '主动上报的 offline 应与纠偏一样按「离线」呈现（含 KPI 提示行）');
    assert.doesNotMatch(html, />offline</, '原文 offline 不得直接出现在状态格里');
  });
});

describe('面板渲染', () => {
  test('快照数据渲染出汇总、Agent 表与任务流水', async () => {
    const p = await openPanel();
    const html = p.app.innerHTML;
    assert.match(html, /筛选/);
    assert.match(html, /weixin-bridge/);
    assert.match(html, /telegram-bridge/);
    assert.match(html, /整理周报/);
    // 被截断的任务标题要留痕，否则用户以为标题本来就这么短
    assert.match(html, / …/, '截断的标题要标出来');
    assert.match(html, /控制面自身/);
  });

  test('离线的 Agent 触发告警，且图标与文字同时出现', async () => {
    const p = await openPanel();
    const html = p.app.innerHTML;
    assert.match(html, /class="alerts"/, '有问题时必须出现告警区');
    assert.match(html, /telegram-bridge<\/b> 离线/);
    assert.match(html, /最后一次心跳/);
    assert.ok(/<span class="ico st offline">[\s\S]*?<svg[\s\S]*?离线/.test(html),
      '告警状态必须图标 + 文字，不能只靠颜色');
  });

  test('失败任务进入告警', async () => {
    const p = await openPanel();
    assert.match(p.app.innerHTML, /有 <b>1<\/b> 条任务失败/);
  });

  test('健康时没有告警区', async () => {
    const p = await openPanel({}, HEALTHY);
    assert.ok(!/class="alerts"/.test(p.app.innerHTML), '一切正常就不该弹告警');
  });

  test('Agent 表带心跳时间线：每个心跳一个点', async () => {
    const p = await openPanel();
    const html = p.app.innerHTML;
    assert.match(html, /class="tl[^"]*"/);
    assert.match(html, /class="beat/, '每个心跳一个点');
    // 点是按序号等距排的，不按真实时间比例。等距布局下一条阈值竖线落不到
    // 任何有意义的时间位置上，只会让人以为「线以右就没问题」。间隔是否超
    // 阈值由黄点按真实时间戳判定。
    assert.ok(!/class="thresh"/.test(html), '等距时间线不许画阈值竖线');
    assert.ok(!/\.tl \.thresh/.test(PAGE_HTML), 'CSS 里也不该留着阈值竖线的样式');
  });

  test('间隔超过阈值的心跳画黄点，离线心跳画红点', async () => {
    // 快照里的心跳流水是新的在前（服务端契约），前端渲染时反过来按时间从左到右画
    const p = await openPanel({}, {
      ...SNAPSHOT,
      agents: [agent('a', {
        heartbeats: [
          { at: T0 - 590 * 1000, status: 'offline' },
          { at: T0 - 600 * 1000, status: 'online' },
          { at: T0 - 3600 * 1000, status: 'online' },
        ],
      })],
    });
    const html = p.app.innerHTML;
    assert.match(html, /class="beat gap"/, '与上一点间隔超过 900 秒的要标黄');
    assert.match(html, /class="beat off"/, '离线心跳要标红');
  });

  test('心跳流水不含任何 detail 原文', async () => {
    const p = await openPanel({}, {
      ...SNAPSHOT,
      agents: [agent('a', { detail: { command: '机密命令 SECRET_CMD' } })],
    });
    assert.ok(!p.app.innerHTML.includes('SECRET_CMD'), 'detail 不得进浏览器');
  });

  test('筛选只收窄它下面的内容，汇总与告警恒为全局', async () => {
    // 筛选行写着「下面所有内容都按这两项筛选」。KPI 磁贴与告警是全局事实，
    // 必须排在筛选行之上：放在下面的话，筛到「有问题」时磁贴仍是全局总数，
    // 告警也可能被筛掉，那句话就不成立——而没人愿意因为切了筛选就看不见告警。
    const p = await openPanel();
    const order = (html) => ({
      kpis: html.indexOf('class="kpis"'),
      alerts: html.indexOf('class="alerts"'),
      filters: html.indexOf('class="filters"'),
      charts: html.indexOf('每个 Agent 的 Token 用量'),
      table: html.indexOf('Agent 明细'),
    });
    const before = order(p.app.innerHTML);
    assert.ok(before.kpis >= 0 && before.kpis < before.filters, '汇总磁贴要在筛选行之上');
    assert.ok(before.alerts >= 0 && before.alerts < before.filters, '告警要在筛选行之上');
    assert.ok(before.filters < before.charts && before.filters < before.table, '筛选行要在详情内容之上');

    await act(p, { dataset: { filter: 'agent', val: 'usage' } });
    const after = order(p.app.innerHTML);
    assert.ok(after.kpis >= 0 && after.kpis < after.filters, '筛选后顺序不变');
    // 磁贴里的 Agent 总数仍是全局的 2，不随筛选收窄
    assert.match(p.app.innerHTML, /<div class="value">2<\/div>/);
  });

  test('空面板给出可操作的空状态，而不是空白', async () => {
    const p = await openPanel({}, {
      ...SNAPSHOT,
      agents: [],
      recentTasks: [],
      totals: { ...SNAPSHOT.totals, agents: 0, online: 0, offline: 0, tasks: 0,
        tasksByStatus: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0 } },
    });
    const html = p.app.innerHTML;
    assert.match(html, /当前筛选下没有 Agent/);
    assert.match(html, /dispatch/, '空状态要告诉用户怎么产生数据');
  });
});

describe('图表遵循可视化规范', () => {
  test('Token 图是两个序列，必有图例', async () => {
    const p = await openPanel();
    const html = p.app.innerHTML;
    // 两张图各一个图例；两个以上序列没有图例就是只靠颜色区分
    assert.equal((html.match(/class="legend"/g) || []).length, 2);
    assert.match(html, /心跳上报/);
    assert.match(html, /任务回报/);
  });

  test('条形行不带 id（两张图各自编号会产生重复 id）', async () => {
    const p = await openPanel();
    const ids = [...p.app.innerHTML.matchAll(/class="bar-row"[^>]*/g)]
      .map((m) => (/\bid="([^"]*)"/.exec(m[0]) || [])[1])
      .filter((v) => v !== undefined);
    assert.deepEqual(ids, [], '条形行不该有 id：两张图都从 0 编号会撞');
    assert.ok(!/\bid="b\d+"/.test(p.app.innerHTML));
  });

  test('每个图表都有表格孪生可切', async () => {
    const p = await openPanel();
    assert.equal((p.app.innerHTML.match(/class="bar-row"/g) || []).length, 4,
      '两张图默认都是图表视图，每图每 Agent 一条');
    await act(p,{ dataset: { view: 'tokens', val: 'table' } });
    assert.equal((p.app.innerHTML.match(/class="bar-row"/g) || []).length, 2,
      '切到表格视图后该图的条形标记消失');
    assert.match(p.app.innerHTML, /心跳上报/, '表格里也要有序列名');
    assert.match(p.app.innerHTML, /任务回报/);
  });

  test('堆叠段之间留 2px 表面间隙，不用边框分隔', async () => {
    assert.match(PAGE_HTML, /\.bar-row \.seg-fill \+ \.seg-fill \{ margin-left: 2px; \}/);
    assert.ok(!/border:\s*1px solid/.test(
      PAGE_HTML.match(/\.bar-row \.seg-fill[^}]*}/g).join('')
    ), '堆叠段之间不许用边框分隔');
  });

  test('同为中性灰的两个任务状态靠斜纹区分，不靠明度', async () => {
    // 待领取（--ink-3）与已取消（--rule）都是中性灰，只靠明度分不开。
    const p = await openPanel({}, {
      ...SNAPSHOT,
      agents: [agent('a', { pending: 2, running: 0, done: 0, failed: 0, cancelled: 3, tasks: 5 })],
      recentTasks: [],
    });
    const html = p.app.innerHTML;
    assert.match(html, /class="seg-fill[^"]* tex[^"]*"/, '已取消段必须带斜纹');
    const cancelledSeg = html.match(/<span class="seg-fill[^"]*tex[^"]*"[^>]*>/)[0];
    assert.match(cancelledSeg, /var\(--rule\)/, '斜纹段用的是已取消那个中性灰');
    assert.match(PAGE_HTML, /\.bar-row \.seg-fill\.tex \{/, 'CSS 要有斜纹段的样式');
  });

  test('条形行高至少 24px，命中区域大于标记本身', async () => {
    assert.match(PAGE_HTML, /\.bar-row \{[\s\S]*?min-height: 26px/);
  });

  test('状态色固定，不参与分类配色', async () => {
    assert.match(PAGE_HTML, /--good: #0ca30c/);
    assert.match(PAGE_HTML, /--critical: #d03b3b/);
    assert.match(PAGE_HTML, /--series-1: #2a78d6/);
    assert.match(PAGE_HTML, /--series-2: #eb6834/);
  });

  test('表格与刻度用等宽数字，磁贴大数字用比例字形', () => {
    assert.match(PAGE_HTML, /td\.num, th\.num \{ text-align: right; font-variant-numeric: tabular-nums; \}/);
    const tileValue = PAGE_HTML.match(/\.tile \.value \{[^}]*\}/)[0];
    assert.ok(!/tabular-nums/.test(tileValue), '磁贴上的大数字不许用等宽数字');
  });

  test('深浅色是各自挑选的一套色值，不是把浅色反转', async () => {
    assert.match(PAGE_HTML, /--surface-1: #fcfcfb/);
    assert.match(PAGE_HTML, /--surface-1: #1a1a19/);
    assert.match(PAGE_HTML, /--series-1: #3987e5/, '深色下的分类色是另选的步进');
    assert.match(PAGE_HTML, /prefers-color-scheme: dark/);
    assert.match(PAGE_HTML, /data-theme="dark"/);
  });

  test('文字用文本色，不穿数据色', async () => {
    const barVal = PAGE_HTML.match(/\.bar-row \.val \{([^}]*)\}/)[1];
    assert.match(barVal, /color: var\(--ink-2\)/);
    const barName = PAGE_HTML.match(/\.bar-row \.name \{([^}]*)\}/)[1];
    assert.match(barName, /color: var\(--ink-2\)/);
  });

  test('条形悬停提示给的是拆分值，不是只给总数', async () => {
    const p = await openPanel();
    const row = await act(p,{
      dataset: { chart: 'tokens', agent: 'weixin-bridge' }, classes: ['bar-row'],
    });
    row.fire('mouseenter', { clientX: 10, clientY: 10 });
    assert.match(p.el('tip').innerHTML, /心跳上报/);
    assert.match(p.el('tip').innerHTML, /任务回报/);
    assert.match(p.el('tip').innerHTML, /合计/);
  });

  test('键盘聚焦显示与悬停同样的内容', async () => {
    const p = await openPanel();
    const row = await act(p,{
      dataset: { chart: 'tasks', agent: 'weixin-bridge' }, classes: ['bar-row'],
    });
    row.fire('focus');
    assert.match(p.el('tip').innerHTML, /待领取/);
  });
});

describe('筛选、排序与展开状态', () => {
  test('筛选 Agent 后图表与表格都按它收窄', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { filter: 'agent', val: 'offline' } });
    assert.match(p.app.innerHTML, /telegram-bridge/);
    assert.ok(!/class="bar-row"[^>]*data-agent="weixin-bridge"/.test(p.app.innerHTML),
      '被筛掉的 Agent 不该还留在图里');
  });

  test('按任务状态筛选任务流水', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { filter: 'task', val: 'failed' } });
    assert.match(p.app.innerHTML, /已失败/);
    assert.ok(!p.app.innerHTML.includes('整理周报'), '非失败任务应被筛掉');
  });

  test('筛选后任务流水可以回到全部', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { filter: 'task', val: 'failed' } });
    await act(p,{ dataset: { filter: 'task', val: 'all' } });
    assert.match(p.app.innerHTML, /整理周报/);
  });

  test('点表头排序，再点反向', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { sort: 'tokens' }, classes: ['sortable'] });
    assert.match(p.app.innerHTML, /aria-sort="ascending"/);
    await act(p,{ dataset: { sort: 'tokens' }, classes: ['sortable'] });
    assert.match(p.app.innerHTML, /aria-sort="descending"/);
  });

  test('排序在重绘后保留', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { sort: 'costUsd' }, classes: ['sortable'] });
    assert.match(p.app.innerHTML, /aria-sort="ascending"/);
    // 切一次筛选会触发重绘，排序方向不该被重置
    await act(p,{ dataset: { filter: 'agent', val: 'all' } });
    assert.match(p.app.innerHTML, /aria-sort="ascending"/);
  });

  test('点行展开该 Agent 的心跳与任务下钻', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { agent: 'weixin-bridge' }, classes: ['clickable'] });
    const html = p.app.innerHTML;
    assert.match(html, /class="detail"/);
    assert.match(html, /systemd 单元/);
    assert.match(html, /cardinal-weixin-bridge/);
    assert.match(html, /心跳上报 Token/);
  });

  test('展开后筛选变化不丢展开状态', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { agent: 'weixin-bridge' }, classes: ['clickable'] });
    await act(p,{ dataset: { filter: 'agent', val: 'all' } });
    assert.match(p.app.innerHTML, /class="detail"/, '展开状态要在重绘后留住');
  });

  test('再点一次收起', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { agent: 'weixin-bridge' }, classes: ['clickable'] });
    await act(p,{ dataset: { agent: 'weixin-bridge' }, classes: ['clickable'] });
    assert.ok(!/class="detail"/.test(p.app.innerHTML));
  });

  test('点展开按钮不触发行点击（不会展开又收起）', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { toggle: 'weixin-bridge' } });
    assert.match(p.app.innerHTML, /class="detail"/);
  });

  test('展开行里只有该 Agent 的任务', async () => {
    const p = await openPanel();
    await act(p,{ dataset: { agent: 'telegram-bridge' }, classes: ['clickable'] });
    const detail = p.app.innerHTML.match(/<tr class="detail">[\s\S]*?<\/tr>/)[0];
    assert.match(detail, /telegram-bridge/);
    assert.ok(!detail.includes('整理周报'), '展开行不该混进别的 Agent 的任务');
  });

  test('刷新失败时保留上次的数据，只在顶部说明', async () => {
    let snaps = 0;
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': () => {
        snaps += 1;
        return snaps === 1 ? res(200, SNAPSHOT) : res(500, { message: 'boom' });
      },
    });
    await flush();
    await flush();
    assert.match(p.app.innerHTML, /weixin-bridge/);
    assert.equal(p.intervals.length, 1, '首次成功后应启动自动刷新');
    p.tick();                       // 定时刷新，这次服务端 500
    await flush();
    assert.match(p.app.innerHTML, /weixin-bridge/, '刷新失败不许把已有数据清空');
    assert.match(p.app.innerHTML, /刷新失败/);
  });

  test('连续刷新失败不叠表头，重试按钮真的会重新取数', async () => {
    let snaps = 0;
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': () => {
        snaps += 1;
        // 第一次成功，之后连败两次，再成功
        return snaps === 1 || snaps === 4 ? res(200, SNAPSHOT) : res(500, { message: 'boom' });
      },
    });
    await flush();
    await flush();
    const headers = () => (p.app.innerHTML.match(/<header class="top">/g) || []).length;
    assert.equal(headers(), 1);
    p.tick();
    await flush();
    assert.equal(headers(), 1, '再失败一次也不许多出一个表头');
    p.tick();
    await flush();
    assert.equal(headers(), 1);
    // 重试走的是同一条 load()：请求真的发出去，并且成功后又回到「已连接」
    p.el('retry').fire('click');
    await flush();
    await flush();
    assert.equal(snaps, 4, '重试必须真的再发一次请求');
    assert.equal(headers(), 1);
    assert.match(p.app.innerHTML, /已连接/, '恢复后不再显示刷新失败');
    assert.ok(!/刷新失败/.test(p.app.innerHTML), '恢复后失败原因要消失');
  });

  test('请求挂住时定时器不叠加请求', async () => {
    let snapshotCalls = 0;
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': () => {
        snapshotCalls += 1;
        // 第一次正常返回，之后永远挂着：模拟服务端不响应
        return snapshotCalls === 1 ? res(200, SNAPSHOT) : new Promise(() => {});
      },
    });
    await flush();
    await flush();
    assert.equal(snapshotCalls, 1, '首次取数应成功');
    p.tick();
    p.tick();
    await flush();
    assert.equal(snapshotCalls, 2, '上一个请求没回来时不许再发');
  });

  test('快照缺字段时保留上次数据，并说清缺的是什么', async () => {
    let snaps = 0;
    const p = runPage({
      '/panel/api/session': res(200, { authenticated: true }),
      '/panel/api/snapshot': () => {
        snaps += 1;
        // 第二次把 totals 摘掉（模拟面板与服务端版本不匹配），第三次恢复
        return snaps === 1 || snaps === 3
          ? res(200, SNAPSHOT)
          : res(200, { ...SNAPSHOT, totals: undefined });
      },
    });
    await flush();
    await flush();
    assert.match(p.app.innerHTML, /weixin-bridge/);
    p.tick();
    await flush();
    assert.match(p.app.innerHTML, /weixin-bridge/, '快照不可用不许把已有数据清掉');
    assert.match(p.app.innerHTML, /快照缺少 totals/, '要指出缺的是哪个字段');
    assert.match(p.app.innerHTML, /版本可能不匹配/, '要点明可能的原因');
    // 恢复后回到已连接
    p.tick();
    await flush();
    assert.match(p.app.innerHTML, /已连接/);
  });
});

describe('登录表单', () => {
  test('登录成功后进面板', async () => {
    const p = runPage({
      '/panel/api/session': res(401, {}),
      '/panel/login': res(200, { ok: true }),
      '/panel/api/snapshot': res(200, SNAPSHOT),
    });
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/);
    p.el('key').value = 'k';
    p.el('go').fire('click');
    await flush();
    await flush();
    assert.match(p.el('app').innerHTML, /weixin-bridge/);
  });

  test('密钥错误时把原因写在表单上', async () => {
    const p = runPage({
      '/panel/api/session': res(401, {}),
      '/panel/login': res(401, { message: 'API Key 不正确' }),
    });
    await flush();
    p.el('go').fire('click');
    await flush();
    assert.match(p.el('err').textContent, /API Key 不正确/);
  });

  test('限流时告诉用户等多久', async () => {
    const p = runPage({
      '/panel/api/session': res(401, {}),
      '/panel/login': res(429, { message: '过于频繁', retryAfterMs: 42000 }),
    });
    await flush();
    p.el('go').fire('click');
    await flush();
    assert.match(p.el('err').textContent, /42 秒/);
  });

  test('退出登录回到表单', async () => {
    const p = await openPanel({ '/panel/logout': res(200, { ok: true }) });
    p.el('out').fire('click');
    await flush();
    assert.match(p.el('app').innerHTML, /API Key/);
  });

  test('页面不出现 MC_API_KEY 字样', () => {
    assert.ok(!PAGE_HTML.includes('MC_API_KEY'),
      '用户面前只该出现「API Key」这个通用说法');
  });
});
