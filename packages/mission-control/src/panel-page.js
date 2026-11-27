'use strict';
/**
 * 枢机 · 控制面板页面（单文件 HTML，零依赖）。
 *
 * 可视化规范（dataviz）的落地约束：
 *   - 深浅色是各自挑选的一套色值，不是把浅色反转。OS 偏好用媒体查询，
 *     页面内主题切换用 data-theme，两个作用域并存且切换永远赢。
 *   - 状态色（在线/离线/进行中/已完成/失败）固定不参与配色，且必须
 *     图标 + 文字同时出现——浅色面上的告警黄对比度只有 1.79:1，
 *     不允许只靠颜色传达状态。
 *   - 文字一律用文本色（主/次/弱），不穿数据色；数据色只属于图形标记。
 *   - 两个以上序列必有图例；单序列不放图例，靠标题说明画的是什么。
 *   - 每个图表都有表格孪生，图表只是同一份数据的另一种看法。
 *   - 表格与坐标刻度用 tabular-nums，磁贴上的大数字用比例字形。
 *   - 标记要细，堆叠段之间留 2px 表面间隙，不用边框分隔，不用虚线网格。
 *   - 悬停提示只增强、不独占：键盘聚焦显示同样内容，数值在表格里也在。
 *   - 筛选器只有一行，放在它所约束的全部内容之上；重取数据时保留
 *     上次的排序、筛选与展开状态，不清空、不跳布局。
 */

const PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>枢机 · 控制面板</title>
<link rel="icon" href="data:,"><!-- 内联空图标：否则浏览器每次都要 /favicon.ico，在审计里留一串 404 -->
<style>
  /* 变量定义在 :root 上，不放在某个包裹元素上：body 的背景与文字色也要用，
     而子元素上定义的变量不会被父元素读到。 */
  :root { color-scheme: light;
    --surface-1: #fcfcfb;
    --plane: #f9f9f7;
    --ink-1: #0b0b0b;
    --ink-2: #52514e;
    --ink-3: #898781;
    --grid: #e1e0d9;
    --rule: #c3c2b7;
    --border: rgba(11,11,11,0.10);
    --series-1: #2a78d6;   /* 心跳上报 */
    --series-2: #eb6834;   /* 任务回报 */
    --good: #0ca30c;
    --warning: #fab219;
    --serious: #ec835a;
    --critical: #d03b3b;
    --on-fill: #ffffff;
    --on-warn: #0b0b0b;
    --hover: rgba(11,11,11,0.04);
    /* 斜纹：用来区分两个同为中性色的状态（待领取 / 已取消） */
    --tex: rgba(255,255,255,0.60);
  }
  @media (prefers-color-scheme: dark) {
    /* 页面内的主题切换永远赢过系统偏好，所以这里要排除 data-theme="light" */
    :root:where(:not([data-theme="light"])) { color-scheme: dark;
      --surface-1: #1a1a19; --plane: #0d0d0d;
      --ink-1: #f0efec; --ink-2: #c3c2b7; --ink-3: #898781;
      --grid: #2c2c2a; --rule: #383835; --border: rgba(255,255,255,0.10);
      --series-1: #3987e5; --series-2: #d95926;
      --good: #0ca30c; --warning: #fab219; --serious: #ec835a; --critical: #d03b3b;
      --on-warn: #0b0b0b;
      --hover: rgba(255,255,255,0.05);
      --tex: rgba(0,0,0,0.45);
    }
  }
  :root[data-theme="dark"] { color-scheme: dark;
    --surface-1: #1a1a19; --plane: #0d0d0d;
    --ink-1: #f0efec; --ink-2: #c3c2b7; --ink-3: #898781;
    --grid: #2c2c2a; --rule: #383835; --border: rgba(255,255,255,0.10);
    --series-1: #3987e5; --series-2: #d95926;
    --good: #0ca30c; --warning: #fab219; --serious: #ec835a; --critical: #d03b3b;
    --on-warn: #0b0b0b;
    --hover: rgba(255,255,255,0.05);
    --tex: rgba(0,0,0,0.45);
  }

  * { box-sizing: border-box; }
  body { margin: 0; background: var(--plane); color: var(--ink-1);
    font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px; line-height: 1.5; }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 22px 20px 56px; }

  /* ---------- 顶栏 ---------- */
  header.top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
  header.top h1 { font-size: 17px; font-weight: 600; margin: 0; letter-spacing: 0.02em; }
  header.top .sub { color: var(--ink-3); font-size: 12px; }
  header.top .spacer { flex: 1; }
  .live { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); }
  .live .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--good); flex: none; }
  .live.stale .dot { background: var(--warning); }
  .live.down .dot { background: var(--critical); }

  button { font: inherit; font-size: 12px; color: var(--ink-2); background: var(--surface-1);
    border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; cursor: pointer;
    line-height: 1.6; }
  button:hover { color: var(--ink-1); background: var(--hover); }
  button:focus-visible { outline: 2px solid var(--series-1); outline-offset: 1px; }
  button.primary { color: var(--on-fill); background: var(--series-1); border-color: transparent; }
  button.primary:hover { color: var(--on-fill); filter: brightness(1.06); }
  button[aria-pressed="true"] { color: var(--ink-1); border-color: var(--rule); background: var(--hover); }
  button.icon { padding: 4px 8px; }

  /* 分段控件：主题、图表/表格、筛选都用它，选中态靠 aria-pressed */
  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px;
    overflow: hidden; background: var(--surface-1); }
  .seg button { border: none; border-radius: 0; background: transparent; padding: 4px 10px; }
  .seg button + button { border-left: 1px solid var(--border); }
  .seg button[aria-pressed="true"] { color: var(--on-fill); background: var(--series-1); }
  .seg button[aria-pressed="true"]:hover { color: var(--on-fill); filter: brightness(1.06); }

  /* ---------- 卡片与分区 ---------- */
  section.card { background: var(--surface-1); border: 1px solid var(--border);
    border-radius: 10px; padding: 16px 18px; margin-bottom: 14px; }
  section.card > .cardhead { display: flex; align-items: baseline; gap: 10px;
    flex-wrap: wrap; margin-bottom: 12px; }
  section.card > h2, .cardhead h2 { font-size: 13px; font-weight: 600; color: var(--ink-2);
    margin: 0; letter-spacing: 0.04em; }
  .cardhead .spacer { flex: 1; }
  .cardhead .note { font-size: 12px; color: var(--ink-3); }

  /* ---------- 筛选行：一行管住下面全部内容 ---------- */
  .filters { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap;
    padding: 10px 14px; margin-bottom: 14px; background: var(--surface-1);
    border: 1px solid var(--border); border-radius: 10px; font-size: 12px; }
  .filters .grp { display: inline-flex; align-items: center; gap: 7px; }
  .filters .lab { color: var(--ink-3); }

  /* ---------- 告警 ---------- */
  .alerts { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
  .alert { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px;
    background: var(--surface-1); border: 1px solid var(--border);
    border-left: 3px solid var(--warning); border-radius: 8px; font-size: 13px; }
  .alert.bad { border-left-color: var(--critical); }
  .alert .ico { flex: none; margin-top: 1px; }
  .alert .body { flex: 1; }
  .alert .body b { font-weight: 600; }
  .alert .why { color: var(--ink-2); font-size: 12px; margin-top: 2px; }

  /* ---------- KPI 磁贴 ---------- */
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(196px, 1fr)); gap: 14px; }
  .tile { padding: 2px 0; }
  .tile .label { font-size: 12px; color: var(--ink-3); }
  .tile .value { font-size: 27px; font-weight: 600; margin-top: 3px; letter-spacing: -0.01em; }
  .tile .hint { font-size: 12px; color: var(--ink-2); margin-top: 3px; }
  .tile .hint .sep { color: var(--ink-3); }

  /* ---------- 表格 ---------- */
  .tw { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--grid);
    vertical-align: middle; }
  th { color: var(--ink-3); font-weight: 500; font-size: 12px; letter-spacing: 0.04em;
    white-space: nowrap; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  tbody tr:last-child td { border-bottom: none; }
  th.sortable { cursor: pointer; user-select: none; }
  th.sortable:hover { color: var(--ink-1); }
  th .arrow { color: var(--ink-3); font-size: 10px; margin-left: 3px; }
  th[aria-sort] .arrow { color: var(--series-1); }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover td { background: var(--hover); }
  tr.detail td { background: var(--plane); border-bottom: 1px solid var(--grid); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px; }
  .ellipsis { display: block; max-width: 320px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; }

  /* ---------- 状态标记：图标 + 文字，颜色不是唯一手段 ---------- */
  .st { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
    font-size: 12px; color: var(--ink-2); }
  .st svg { flex: none; display: block; }
  .st.online  { color: var(--ink-1); }
  .st.online  svg { color: var(--good); }
  .st.stale   { color: var(--ink-1); }
  .st.stale   svg { color: var(--warning); }
  .st.offline { color: var(--ink-1); }
  .st.offline svg { color: var(--critical); }
  .st.pending   svg { color: var(--ink-3); }
  .st.running   { color: var(--ink-1); }
  .st.running   svg { color: var(--warning); }
  .st.done      { color: var(--ink-1); }
  .st.done      svg { color: var(--good); }
  .st.failed    { color: var(--ink-1); }
  .st.failed    svg { color: var(--critical); }
  .st.cancelled svg { color: var(--ink-3); }

  /* ---------- 条形图 ---------- */
  .bars { display: flex; flex-direction: column; gap: 2px; }
  .bar-row { display: grid; grid-template-columns: minmax(96px, 190px) 1fr auto;
    gap: 12px; align-items: center; min-height: 26px; padding: 0 4px;
    border-radius: 4px; }
  .bar-row:hover { background: var(--hover); }
  .bar-row .name { color: var(--ink-2); font-size: 12px; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; }
  .bar-row .track { position: relative; height: 12px; display: flex; }
  .bar-row .seg-fill { height: 12px; min-width: 2px; }
  /* 数据端 4px 圆角；堆叠段之间留 2px 表面间隙，不用边框分隔 */
  .bar-row .seg-fill.last { border-radius: 0 4px 4px 0; }
  .bar-row .seg-fill + .seg-fill { margin-left: 2px; }
  /* 斜纹段：与同色实心段并存时，靠纹理而不是亮度区分 */
  .bar-row .seg-fill.tex {
    background-image: repeating-linear-gradient(45deg,
      var(--tex) 0 2px, transparent 2px 5px);
  }
  .bar-row .val { color: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums;
    min-width: 58px; text-align: right; }
  .legend { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 10px; font-size: 12px;
    color: var(--ink-2); }
  .legend .item { display: inline-flex; align-items: center; gap: 6px; }
  .legend .swatch { width: 10px; height: 10px; border-radius: 2px; flex: none; }

  /* ---------- 心跳时间线 ---------- */
  .tl { position: relative; height: 22px; display: flex; align-items: center; gap: 2px; }
  .tl .line { position: absolute; left: 0; right: 0; top: 50%; height: 1px;
    background: var(--rule); }
  .tl .beat { position: relative; width: 4px; height: 4px; border-radius: 50%;
    background: var(--good); flex: none; }
  .tl .beat.off { background: var(--critical); }
  .tl .beat.gap { background: var(--warning); }
  .tl.big { height: 40px; gap: 3px; }
  .tl.big .beat { width: 7px; height: 7px; }
  .tl.big .line { top: 50%; }
  .tl-wrap { position: relative; }
  .tl-legend { display: flex; gap: 12px; font-size: 11px; color: var(--ink-3); margin-top: 4px; }

  /* ---------- 展开行 ---------- */
  .detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px 22px; margin-bottom: 12px; font-size: 12px; }
  .detail-grid .k { color: var(--ink-3); }
  .detail-grid .v { color: var(--ink-1); }
  .detail-grid .row { display: flex; flex-direction: column; gap: 1px; }

  .empty { color: var(--ink-3); font-size: 13px; padding: 14px 2px; }
  .empty .how { color: var(--ink-2); font-size: 12px; margin-top: 4px; }

  /* ---------- 登录 ---------- */
  .login { max-width: 380px; margin: 76px auto; }
  .login h1 { font-size: 18px; font-weight: 600; margin: 0 0 6px; }
  .login p { color: var(--ink-2); font-size: 13px; margin: 0 0 18px; }
  .login label { display: block; font-size: 12px; color: var(--ink-3); margin-bottom: 6px; }
  .login input { width: 100%; font: inherit; padding: 8px 10px; color: var(--ink-1);
    background: var(--surface-1); border: 1px solid var(--rule); border-radius: 6px; }
  .login input:focus-visible { outline: 2px solid var(--series-1); outline-offset: 1px; }
  .login .row { display: flex; gap: 10px; margin-top: 14px; align-items: center; }
  .login .err { color: var(--critical); font-size: 13px; }

  /* ---------- 悬停提示 ---------- */
  .tip { position: fixed; z-index: 10; pointer-events: none; opacity: 0;
    transition: opacity .08s; background: var(--surface-1); color: var(--ink-1);
    border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
    font-size: 12px; box-shadow: 0 4px 16px rgba(0,0,0,.14); max-width: 300px; }
  .tip.on { opacity: 1; }
  .tip .t-name { color: var(--ink-1); font-weight: 600; margin-bottom: 5px; }
  .tip .t-row { display: flex; justify-content: space-between; gap: 16px;
    font-variant-numeric: tabular-nums; }
  .tip .t-row span:first-child { color: var(--ink-3); }
  .tip .t-row span:last-child { color: var(--ink-1); }
  .tip .t-note { color: var(--ink-3); margin-top: 5px; font-size: 11px; }

  /* 重取数据时保留上次渲染，只降透明度，不清空也不跳布局 */
  #app.refreshing { opacity: 0.62; transition: opacity .1s; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; }

  @media (max-width: 720px) {
    .wrap { padding: 16px 12px 40px; }
    .bar-row { grid-template-columns: minmax(72px, 120px) 1fr auto; }
    .tl-col { display: none; }
  }
</style>
</head>
<body>
  <div class="wrap" id="app" aria-busy="true"><p class="empty">正在载入…</p></div>
  <noscript><p class="empty">面板需要浏览器执行 JavaScript。启用后刷新本页。</p></noscript>
  <div class="tip" id="tip" role="status" aria-live="off"></div>
<script>
(function () {
  'use strict';
  var app = document.getElementById('app');
  var tip = document.getElementById('tip');
  var REFRESH_MS = 10000;
  var BAIL_MS = 8000;

  // 载入自愈：render() 因任何原因没跑完（脚本被拦截、请求挂起、浏览器插件、
  // 端口转发的连接没建立），页面会永远停在初始的「正在载入…」上，用户看不出
  // 该重试还是该换浏览器。这里给一个可观测的出口。
  var bail = setTimeout(function () {
    var box = document.getElementById('app');
    if (!box || box.getAttribute('aria-busy') !== 'true') return;
    box.setAttribute('aria-busy', 'false');
    box.innerHTML = '<div class="login"><h1>枢机 · 控制面板</h1>'
      + '<p>面板载入超过预期时间。请确认这个浏览器允许执行 JavaScript，'
      + '再点重试；仍不行就按 F12 看 Console 里的报错。</p>'
      + '<div class="row"><button class="primary" id="retry">重试</button></div></div>';
    document.getElementById('retry').addEventListener('click', function () {
      location.reload();
    });
  }, BAIL_MS);

  /* ============ 状态：排序、筛选、展开在自动刷新之间都要留住 ============ */
  var state = {
    sortKey: 'agentId', sortDir: 1,
    agentFilter: 'all',      // all | offline | usage
    taskFilter: 'all',       // all | open | done | failed
    expanded: {},            // agentId -> true
    chartView: { tokens: 'chart', tasks: 'chart' },
    auto: true,
    interval: REFRESH_MS,
    last: null,              // 最近一次成功拿到的数据
    lastOkAt: 0,             // 最近一次成功的时间，用于连接状态
    lastError: null,         // 最近一次刷新失败的原因；成功后清空
  };

  /* ============ 图标：每个状态一个形状，颜色只是第三重编码 ============ */
  var SVG = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">';
  var ICON = {
    online: SVG + '<circle cx="6" cy="6" r="5" fill="currentColor"/></svg>',
    stale: SVG + '<circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.4"/>'
      + '<path d="M6 1.2a4.8 4.8 0 0 1 0 9.6z" fill="currentColor"/></svg>',
    offline: SVG + '<circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.4"/>'
      + '<path d="M4 4l4 4M8 4l-4 4" stroke="currentColor" stroke-width="1.4" fill="none"/></svg>',
    pending: SVG + '<circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
    running: SVG + '<circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" stroke-width="1.4"/>'
      + '<path d="M6 1.2a4.8 4.8 0 0 1 0 9.6z" fill="currentColor"/></svg>',
    done: SVG + '<circle cx="6" cy="6" r="5" fill="currentColor"/>'
      + '<path d="M3.5 6.2l1.7 1.7 3.2-3.6" stroke="' + '#ffffff' + '" stroke-width="1.5" fill="none"/></svg>',
    failed: SVG + '<circle cx="6" cy="6" r="5" fill="currentColor"/>'
      + '<path d="M3.9 3.9l4.2 4.2M8.1 3.9l-4.2 4.2" stroke="#ffffff" stroke-width="1.5" fill="none"/></svg>',
    cancelled: SVG + '<circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" stroke-width="1.4"/>'
      + '<path d="M3.6 8.4l4.8-4.8" stroke="currentColor" stroke-width="1.3" fill="none"/></svg>',
    warn: SVG + '<path d="M6 1.2l5 9.1H1z" fill="none" stroke="currentColor" stroke-width="1.3"/>'
      + '<path d="M6 4.6v2.6" stroke="currentColor" stroke-width="1.3"/>'
      + '<circle cx="6" cy="8.7" r="0.7" fill="currentColor"/></svg>',
  };
  var AGENT_STATUS = {
    online: { cls: 'online', text: '在线' },
    stale: { cls: 'stale', text: '心跳超时' },
    offline: { cls: 'offline', text: '离线' },
  };
  var TASK_STATUS = {
    pending: { cls: 'pending', text: '待领取' },
    running: { cls: 'running', text: '进行中' },
    done: { cls: 'done', text: '已完成' },
    failed: { cls: 'failed', text: '已失败' },
    cancelled: { cls: 'cancelled', text: '已取消' },
  };

  /* ============ 格式化 ============ */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function compact(n) {
    n = Number(n) || 0;
    if (n >= 1e9) return trim1(n / 1e9) + 'B';
    if (n >= 1e6) return trim1(n / 1e6) + 'M';
    if (n >= 1e4) return trim1(n / 1e3) + 'K';
    return n.toLocaleString('en-US');
  }
  function trim1(x) { return x.toFixed(1).replace(/\.0$/, ''); }
  function full(n) { return (Number(n) || 0).toLocaleString('en-US'); }
  function money(n) { return '$' + (Number(n) || 0).toFixed(4); }
  function clock(ms) {
    if (!ms) return '—';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }
  function stamp(ms) {
    if (!ms) return '—';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  /** 相对时间：运维看「多久没心跳」比看绝对时间快 */
  function rel(ms) {
    if (!ms) return '—';
    var s = Math.max(0, Math.floor((Date.now() - Number(ms)) / 1000));
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  }
  function dur(ms) {
    if (ms == null) return '—';
    var s = Math.floor(Number(ms) / 1000);
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(s / 3600) + ' 小时 ' + (Math.floor(s % 3600 / 60)) + ' 分';
  }
  function theme() { return document.documentElement.getAttribute('data-theme') || 'auto'; }
  function setTheme(t) {
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('cardinal-theme', t); } catch (e) {}
    paint(state.last);
  }

  function agentStatus(a) {
    if (a.stale) return AGENT_STATUS.stale;
    if (a.status === 'online') return AGENT_STATUS.online;
    // 主动上报的 offline 与心跳超时纠偏一样按离线呈现（红点 + 中文文案），
    // 否则表格里会出现黄点配原文 offline，与顶部「离线 N」计数对不上
    if (a.status === 'offline') return AGENT_STATUS.offline;
    // 其余自报状态（busy 等）原文呈现，不猜成离线
    return { cls: 'unknown', text: String(a.status || 'unknown') };
  }
  function stIcon(kind) { return ICON[kind] || ''; }
  function agentCell(a) {
    var s = agentStatus(a);
    return '<span class="st ' + s.cls + '">' + stIcon(s.cls) + esc(s.text) + '</span>';
  }
  function taskCell(status) {
    var s = TASK_STATUS[status] || { cls: 'pending', text: String(status || '未知') };
    return '<span class="st ' + s.cls + '">' + stIcon(s.cls) + esc(s.text) + '</span>';
  }

  /* ============ 悬停提示 ============ */
  function showTip(html, ev) {
    tip.innerHTML = html;
    tip.classList.add('on');
    var pad = 14;
    var x = ev.clientX + pad, y = ev.clientY + pad;
    var r = tip.getBoundingClientRect();
    if (x + r.width > window.innerWidth) x = ev.clientX - r.width - pad;
    if (y + r.height > window.innerHeight) y = ev.clientY - r.height - pad;
    if (x < 0) x = pad;
    if (y < 0) y = pad;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  }
  function hideTip() { tip.classList.remove('on'); }
  /** 给元素挂上悬停/聚焦两套提示，内容一致（提示只增强，不独占） */
  function bindTip(el, html) {
    var show = function (ev) { showTip(html, ev); };
    el.addEventListener('mouseenter', show);
    el.addEventListener('mousemove', show);
    el.addEventListener('mouseleave', hideTip);
    el.addEventListener('focus', function () {
      var b = el.getBoundingClientRect();
      showTip(html, { clientX: b.left + b.width / 2, clientY: b.bottom });
    });
    el.addEventListener('blur', hideTip);
  }

  /* ============ 心跳时间线 ============ */
  /**
   * 一条横向时间线：每个心跳一个点，离线心跳用红点，与上一点间隔超过
   * 超时阈值的用黄点。光看「当前离线」分不清是刚重启还是挂了半小时，
   * 时间线才回答这个问题。
   *
   * 点是按序号等距排的，不按真实时间比例——所以这里不画「阈值竖线」：
   * 等距布局下一条竖线落不到任何有意义的时间位置上，只会让人以为
   * 「线以右就没问题」。间隔是否超阈值由黄点按真实时间戳判定。
   */
  function timeline(beats, staleSec, big, agentId) {
    if (!beats || !beats.length) return '<span class="empty" style="padding:0">暂无心跳</span>';
    var pts = beats.slice().reverse();   // 左旧右新
    var threshMs = staleSec > 0 ? staleSec * 1000 : 0;
    var html = '<div class="tl' + (big ? ' big' : '') + '" tabindex="0" role="img" '
      + 'data-agent="' + esc(agentId || '') + '" '
      + 'aria-label="心跳时间线，共 ' + pts.length + ' 个点">'
      + '<span class="line"></span>';
    var prev = null;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      var cls = 'beat';
      if (p.status !== 'online') cls += ' off';
      else if (prev != null && threshMs > 0 && p.at - prev > threshMs) cls += ' gap';
      html += '<span class="' + cls + '"></span>';
      prev = p.at;
    }
    return html + '</div>';
  }
  function timelineTip(beats) {
    var pts = (beats || []).slice().reverse();
    var html = '<div class="t-name">心跳时间线</div>';
    if (!pts.length) return html + '<div class="t-note">还没有心跳记录</div>';
    html += '<div class="t-row"><span>最新</span><span>' + clock(pts[pts.length - 1].at) + '</span></div>';
    html += '<div class="t-row"><span>最早</span><span>' + clock(pts[0].at) + '</span></div>';
    html += '<div class="t-row"><span>采样点</span><span>' + full(pts.length) + '</span></div>';
    var off = pts.filter(function (p) { return p.status !== 'online'; }).length;
    if (off > 0) html += '<div class="t-row"><span>非在线</span><span>' + full(off) + '</span></div>';
    return html + '<div class="t-note">左旧右新，黄点表示与上一点间隔超过超时阈值</div>';
  }

  /* ============ 图表 ============ */
  /**
   * 堆叠条：同一量纲的多个序列放同一根条子上，不搞双轴。
   * 段与段之间留 2px 表面间隙，数据端 4px 圆角。
   * series 每项 { k, color, tex }：tex 给同为中性色的序列加斜纹，
   * 纹理是独立于颜色的第四重编码，不依赖颜色分辨能力。
   */
  function stackedBars(rows, series, fmt, chartKey) {
    var withVal = rows.filter(function (r) { return r.total > 0; });
    if (!withVal.length) return '<p class="empty">还没有用量数据。</p>';
    var max = withVal.reduce(function (m, r) { return Math.max(m, r.total); }, 0) || 1;
    var html = '<div class="bars">';
    withVal.forEach(function (r) {
      // 不给 id：两张图各自从 0 编号就会在同一文档里产出重复 ID。
      // 行由 data-chart + data-agent 标识，绑定与筛选都走这两个属性。
      html += '<div class="bar-row" tabindex="0" role="img" '
        + 'data-chart="' + esc(chartKey) + '" data-agent="' + esc(r.label) + '" '
        + 'aria-label="' + esc(r.label) + '：' + esc(fmt(r.total)) + '">'
        + '<span class="name" title="' + esc(r.label) + '">' + esc(r.label) + '</span>'
        + '<span class="track">';
      var w = (r.total / max) * 100;
      series.forEach(function (s, si) {
        var v = r[s.k] || 0;
        if (v <= 0) return;
        var segW = (v / r.total) * w;
        // 圆角只给数据端：最后一个非零段。逐项往后看，避免零值段把圆角吞掉
        var last = si === series.length - 1
          || series.slice(si + 1).every(function (ss) { return (r[ss.k] || 0) <= 0; });
        html += '<span class="seg-fill' + (last ? ' last' : '') + (s.tex ? ' tex' : '')
          + '" style="width:' + segW.toFixed(2) + '%;background:' + s.color + '"></span>';
      });
      html += '</span><span class="val">' + esc(fmt(r.total)) + '</span></div>';
    });
    return html + '</div>';
  }
  function legend(items) {
    return '<div class="legend">' + items.map(function (it) {
      return '<span class="item"><span class="swatch" style="background:' + it.color + '"></span>'
        + esc(it.label) + '</span>';
    }).join('') + '</div>';
  }
  /** 表格孪生：图表的每个数值在表格里都能读到 */
  function twinTable(cols, rows) {
    var head = '<thead><tr>' + cols.map(function (c) {
      return '<th' + (c.num ? ' class="num"' : '') + '>' + esc(c.label) + '</th>';
    }).join('') + '</tr></thead>';
    var body = '<tbody>' + rows.map(function (r) {
      return '<tr>' + cols.map(function (c) {
        return '<td' + (c.num ? ' class="num"' : '') + '>' + c.render(r) + '</td>';
      }).join('') + '</tr>';
    }).join('') + '</tbody>';
    return '<div class="tw"><table>' + head + body + '</table></div>';
  }

  /* ============ 各区渲染 ============ */
  function visibleAgents(d) {
    var rows = d.agents.slice();
    if (state.agentFilter === 'offline') rows = rows.filter(function (a) { return a.stale || a.status !== 'online'; });
    if (state.agentFilter === 'usage') rows = rows.filter(function (a) { return a.tokens > 0 || a.tasks > 0; });
    var key = state.sortKey, dir = state.sortDir;
    rows.sort(function (a, b) {
      var x = a[key], y = b[key];
      if (typeof x === 'string' || typeof y === 'string') {
        x = String(x == null ? '' : x); y = String(y == null ? '' : y);
        return x < y ? -dir : x > y ? dir : 0;
      }
      x = Number(x) || 0; y = Number(y) || 0;
      return (x - y) * dir;
    });
    return rows;
  }
  function visibleTasks(d) {
    var rows = d.recentTasks.slice();
    if (state.taskFilter === 'open') rows = rows.filter(function (t) { return t.status === 'pending' || t.status === 'running'; });
    else if (state.taskFilter === 'done') rows = rows.filter(function (t) { return t.status === 'done'; });
    else if (state.taskFilter === 'failed') rows = rows.filter(function (t) { return t.status === 'failed'; });
    return rows;
  }

  function renderChrome(d) {
    var ago = state.lastOkAt ? rel(state.lastOkAt) : '—';
    // 刷新失败时顶上说明原因，并给重试入口。数据是上次成功的，照常渲染，
    // 所以失败只改这一个状态量，重绘走的是同一条 paint 路径——
    // 早先是往 app.innerHTML 前面再拼一个表头，失败几次就叠几个表头，
    // 而且拼进去的重试按钮没走过 bind()，点了没有任何反应。
    var live;
    if (state.lastError) {
      live = '<span class="live down" id="livestate"><span class="dot"></span>'
        + '<span id="livetext">刷新失败 · 数据是 ' + esc(ago) + '的</span></span>'
        + '<button id="retry">重试</button>';
    } else {
      var cls = state.lastOkAt ? 'live' : 'live stale';
      live = '<span class="' + cls + '" id="livestate"><span class="dot"></span>'
        + '<span id="livetext">已连接 · ' + esc(ago) + '</span></span>';
    }
    return '<header class="top"><h1>枢机 · 控制面板</h1>'
      + '<span class="sub">' + esc(stamp(Date.parse(d.generatedAt) || Date.now())) + '</span>'
      + '<span class="spacer"></span>'
      + live
      + '<span class="seg" role="group" aria-label="自动刷新">'
      + '<button id="auto-on" aria-pressed="' + (state.auto ? 'true' : 'false') + '">自动刷新</button>'
      + '<button id="auto-off" aria-pressed="' + (state.auto ? 'false' : 'true') + '">暂停</button></span>'
      + '<span class="seg" role="group" aria-label="主题">'
      + '<button data-theme-btn="auto" aria-pressed="' + (theme() === 'auto') + '">跟随系统</button>'
      + '<button data-theme-btn="light" aria-pressed="' + (theme() === 'light') + '">浅色</button>'
      + '<button data-theme-btn="dark" aria-pressed="' + (theme() === 'dark') + '">深色</button></span>'
      + '<button id="out">退出</button></header>';
  }

  function renderFilters(d) {
    var offline = d.agents.filter(function (a) { return a.stale || a.status !== 'online'; }).length;
    var used = d.agents.filter(function (a) { return a.tokens > 0 || a.tasks > 0; }).length;
    function seg(id, opts, cur) {
      return '<span class="seg" role="group" aria-label="' + esc(id) + '">' + opts.map(function (o) {
        return '<button data-filter="' + esc(id) + '" data-val="' + esc(o.v) + '"'
          + ' aria-pressed="' + (cur === o.v ? 'true' : 'false') + '">' + esc(o.label) + '</button>';
      }).join('') + '</span>';
    }
    return '<div class="filters">'
      + '<span class="grp"><span class="lab">Agent</span>'
      + seg('agent', [
        { v: 'all', label: '全部 ' + d.agents.length },
        { v: 'offline', label: '有问题 ' + offline },
        { v: 'usage', label: '有用量 ' + used },
      ], state.agentFilter) + '</span>'
      + '<span class="grp"><span class="lab">任务</span>'
      + seg('task', [
        { v: 'all', label: '全部' },
        { v: 'open', label: '未结束' },
        { v: 'done', label: '已完成' },
        { v: 'failed', label: '失败' },
      ], state.taskFilter) + '</span>'
      + '<span class="spacer"></span>'
      + '<span class="lab">下面所有内容都按这两项筛选</span></div>';
  }

  function renderAlerts(d) {
    var out = [];
    // 刷新失败排在最前面：下面整页都是上一次成功取到的数据，
    // 不先说清这件事，用户会把旧数字当成当前状态。
    if (state.lastError) {
      out.push({ bad: true, icon: 'offline', text: '刷新失败',
        why: esc(state.lastError) + '。下面显示的是上一次成功取到的数据，点表头的「重试」再取一次。' });
    }
    var staleSec = d.staleSec || 0;
    var now = Date.now();
    d.agents.forEach(function (a) {
      if (a.stale || a.status !== 'online') {
        out.push({ bad: true, icon: 'offline', text: '<b>' + esc(a.agentId) + '</b> 离线',
          why: '最后一次心跳 ' + esc(rel(a.lastSeenAt)) + '（' + esc(stamp(a.lastSeenAt)) + '）。'
            + (staleSec > 0 ? '超过 ' + staleSec + ' 秒没有新心跳就会这样显示。' : '') });
        return;
      }
      if (staleSec > 0 && a.lastSeenAt && now - a.lastSeenAt > staleSec * 1000 * 0.8) {
        out.push({ bad: false, icon: 'stale', text: '<b>' + esc(a.agentId) + '</b> 即将被判离线',
          why: '已经 ' + esc(rel(a.lastSeenAt)) + '没有心跳，阈值 ' + staleSec + ' 秒。'
            + '心跳链路可能已经在重试。' });
      }
    });
    var failed = d.totals.tasksByStatus.failed;
    if (failed > 0) {
      out.push({ bad: true, icon: 'failed', text: '有 <b>' + failed + '</b> 条任务失败',
        why: '在「最近任务」里按失败筛选可以看到是哪几条。' });
    }
    if (!out.length) return '';
    return '<div class="alerts">' + out.map(function (a) {
      return '<div class="alert' + (a.bad ? ' bad' : '') + '">'
        + '<span class="ico st ' + a.icon + '">' + stIcon(a.icon) + '</span>'
        + '<span class="body"><span>' + a.text + '</span>'
        + '<span class="why">' + a.why + '</span></span></div>';
    }).join('') + '</div>';
  }

  function renderKpis(d) {
    var t = d.totals;
    var s = t.tasksByStatus;
    var hb = d.agents.reduce(function (acc, a) { return acc + (a.heartbeatTokens || 0); }, 0);
    var tk = d.agents.reduce(function (acc, a) { return acc + (a.taskTokens || 0); }, 0);
    function tile(label, value, hint) {
      return '<div class="tile"><div class="label">' + esc(label) + '</div>'
        + '<div class="value">' + value + '</div>'
        + '<div class="hint">' + hint + '</div></div>';
    }
    return '<section class="card"><div class="kpis">'
      + tile('Agent', full(t.agents),
        '<span class="st online">' + stIcon('online') + t.online + ' 在线</span>'
        + '<span class="sep"> · </span>'
        + '<span class="st offline">' + stIcon('offline') + t.offline + ' 离线</span>')
      + tile('任务', full(t.tasks),
        '待领取 ' + s.pending + '<span class="sep"> · </span>进行中 ' + s.running
        + '<span class="sep"> · </span>已完成 ' + s.done + '<span class="sep"> · </span>失败 ' + s.failed)
      + tile('Token', compact(t.tokens),
        '心跳 ' + compact(hb) + '<span class="sep"> · </span>任务 ' + compact(tk))
      + tile('累计成本', money(t.costUsd),
        '按 ' + full(t.agents) + ' 个 Agent 汇总')
      + tile('心跳流水', full(d.server.heartbeatRows),
        '数据库共 ' + full(d.server.taskRows) + ' 条任务')
      + '</div></section>';
  }

  function renderCharts(d) {
    var rows = visibleAgents(d).map(function (a) {
      return {
        label: a.agentId, total: a.tokens,
        heartbeatTokens: a.heartbeatTokens || 0, taskTokens: a.taskTokens || 0,
        costUsd: a.costUsd,
      };
    });
    var tokenSeries = [
      { k: 'heartbeatTokens', color: 'var(--series-1)' },
      { k: 'taskTokens', color: 'var(--series-2)' },
    ];
    var tokenChart = legend([
      { color: 'var(--series-1)', label: '心跳上报' },
      { color: 'var(--series-2)', label: '任务回报' },
    ]) + stackedBars(rows, tokenSeries, compact, 'tokens');
    var tokenTable = twinTable(
      [
        { label: 'Agent', render: (r) => esc(r.label) },
        { label: '心跳上报', num: true, render: (r) => full(r.heartbeatTokens) },
        { label: '任务回报', num: true, render: (r) => full(r.taskTokens) },
        { label: '合计', num: true, render: (r) => full(r.total) },
        { label: '成本', num: true, render: (r) => money(r.costUsd) },
      ],
      rows);

    // 待领取与已取消同为中性灰，只靠明度分不开；已取消段加斜纹。
    var taskSeries = [
      { k: 'pending', label: '待领取', color: 'var(--ink-3)' },
      { k: 'running', label: '进行中', color: 'var(--warning)' },
      { k: 'done', label: '已完成', color: 'var(--good)' },
      { k: 'failed', label: '已失败', color: 'var(--critical)' },
      { k: 'cancelled', label: '已取消', color: 'var(--rule)', tex: true },
    ];
    var taskRows = visibleAgents(d).map(function (a) {
      return {
        label: a.agentId,
        pending: a.pending, running: a.running, done: a.done, failed: a.failed, cancelled: a.cancelled,
        total: a.tasks,
      };
    });
    var taskChart = legend(taskSeries.map(function (s) {
      return { color: s.color, label: s.label };
    })) + stackedBars(taskRows, taskSeries, full, 'tasks');
    var taskTable = twinTable(
      [{ label: 'Agent', render: (r) => esc(r.label) }].concat(taskSeries.map(function (s) {
        return { label: s.label, num: true, render: (r) => full(r[s.k]) };
      })).concat([{ label: '合计', num: true, render: (r) => full(r.total) }]),
      taskRows);

    function card(title, note, view, chartHtml, tableHtml, key) {
      return '<section class="card"><div class="cardhead"><h2>' + esc(title) + '</h2>'
        + '<span class="note">' + esc(note) + '</span><span class="spacer"></span>'
        + '<span class="seg" role="group" aria-label="视图">'
        + '<button data-view="' + key + '" data-val="chart" aria-pressed="' + (view === 'chart') + '">图表</button>'
        + '<button data-view="' + key + '" data-val="table" aria-pressed="' + (view === 'table') + '">表格</button>'
        + '</span></div>'
        + (view === 'chart' ? chartHtml : tableHtml) + '</section>';
    }
    return card('每个 Agent 的 Token 用量', '心跳上报与任务回报分开，共用一个量纲', state.chartView.tokens, tokenChart, tokenTable, 'tokens')
      + card('每个 Agent 的任务状态', '同一份数据的表格视图在右上角切换', state.chartView.tasks, taskChart, taskTable, 'tasks');
  }

  function renderAgentTable(d) {
    var rows = visibleAgents(d);
    if (!rows.length) {
      return '<section class="card"><h2>Agent 明细</h2>'
        + '<p class="empty">当前筛选下没有 Agent。'
        + '<span class="how">把筛选切回「全部」看看；或者心跳 Sidecar 还没跑起来——'
        + '注册后的 Agent 会自己出现在这里。</span></p></section>';
    }
    var cols = [
      { k: 'agentId', label: 'Agent' },
      { k: null, label: '状态', num: false },
      { k: 'lastSeenAt', label: '最近心跳', num: false },
      { k: null, label: '心跳时间线', num: false },
      { k: 'tokens', label: 'Token', num: true },
      { k: 'costUsd', label: '成本', num: true },
      { k: 'tasks', label: '任务', num: true },
      { k: '', label: '', num: false },
    ];
    var head = '<thead><tr>' + cols.map(function (c) {
      if (!c.label) return '<th></th>';
      var arrow = state.sortKey === c.k
        ? '<span class="arrow">' + (state.sortDir > 0 ? '▲' : '▼') + '</span>' : '';
      var sortable = c.k ? ' sortable' : '';
      var aria = state.sortKey === c.k ? ' aria-sort="' + (state.sortDir > 0 ? 'ascending' : 'descending') + '"' : '';
      // 不可排序的列表头不给 tabindex：键盘用户停上去发现没反应更糟
      var tab = c.k ? ' tabindex="0"' : '';
      return '<th class="' + (c.num ? 'num ' : '') + sortable.trim() + '" data-sort="' + esc(c.k) + '"'
        + aria + tab + '>' + esc(c.label) + arrow + '</th>';
    }).join('') + '</tr></thead>';

    var body = '<tbody>';
    rows.forEach(function (a) {
      var open = !!state.expanded[a.agentId];
      var taskHint = '待领取 ' + a.pending + ' · 进行中 ' + a.running + ' · 已完成 ' + a.done
        + ' · 失败 ' + a.failed + (a.cancelled ? ' · 已取消 ' + a.cancelled : '');
      body += '<tr class="clickable" data-agent="' + esc(a.agentId) + '" tabindex="0">'
        + '<td><span class="ellipsis" title="' + esc(a.agentId) + '">' + esc(a.agentId) + '</span>'
        + '<span class="sub" style="color:var(--ink-3);font-size:11px">' + esc(a.model || a.framework || '—') + '</span></td>'
        + '<td>' + agentCell(a) + '</td>'
        + '<td><span title="' + esc(stamp(a.lastSeenAt)) + '">' + esc(rel(a.lastSeenAt)) + '</span></td>'
        + '<td class="tl-col">' + timeline(a.heartbeats, d.staleSec, false, a.agentId) + '</td>'
        + '<td class="num">' + compact(a.tokens) + '</td>'
        + '<td class="num">' + money(a.costUsd) + '</td>'
        + '<td class="num" title="' + esc(taskHint) + '">' + full(a.tasks) + '</td>'
        + '<td><button class="icon" data-toggle="' + esc(a.agentId) + '" aria-expanded="' + open + '">'
        + (open ? '收起' : '展开') + '</button></td></tr>';
      if (open) body += detailRow(a, d);
    });
    body += '</tbody>';
    return '<section class="card"><div class="cardhead"><h2>Agent 明细</h2>'
      + '<span class="note">点表头排序，点行展开心跳时间线与最近任务</span></div>'
      + '<div class="tw"><table>' + head + body + '</table></div></section>';
  }

  function detailRow(a, d) {
    var agentTasks = d.recentTasks.filter(function (t) { return t.agentId === a.agentId; }).slice(0, 8);
    var taskHtml;
    if (!agentTasks.length) {
      taskHtml = '<p class="empty">这个 Agent 还没有任务。</p>';
    } else {
      taskHtml = twinTable([
        { label: '时间', render: (t) => esc(clock(t.createdAt)) },
        { label: '任务', render: (t) => '<span class="ellipsis" title="' + esc(t.title) + '">'
          + esc(t.title) + (t.titleTruncated ? ' …' : '') + '</span>' },
        { label: '状态', render: (t) => taskCell(t.status) },
        { label: '耗时', num: true, render: (t) => esc(dur(t.durationMs)) },
        { label: 'Token', num: true, render: (t) => full(t.tokens) },
      ], agentTasks);
    }
    return '<tr class="detail"><td colspan="8">'
      + '<div class="detail-grid">'
      + drow('框架', a.framework || '—')
      + drow('模型', a.model || '—')
      + drow('来源', a.source || '—')
      + drow('systemd 单元', a.unit || '—')
      + drow('会话数', a.sessions == null ? '—' : full(a.sessions))
      + drow('注册于', stamp(a.registeredAt))
      + drow('心跳上报 Token', full(a.heartbeatTokens))
      + drow('任务回报 Token', full(a.taskTokens))
      + '</div>'
      + '<div class="tl-wrap">' + timeline(a.heartbeats, d.staleSec, true, a.agentId) + '</div>'
      + '<div class="tl-legend">'
      + '<span>左旧右新</span>'
      + (d.staleSec > 0
        ? '<span>黄点表示与上一点间隔超过 ' + d.staleSec + ' 秒</span>'
        : '<span>未设置心跳超时阈值，间隔不参与判定</span>')
      + '</div>'
      + '<div style="margin-top:12px"><h2 style="font-size:12px;color:var(--ink-2);margin:0 0 8px">最近任务</h2>'
      + taskHtml + '</div></td></tr>';
  }
  function drow(k, v) {
    return '<div class="row"><span class="k">' + esc(k) + '</span><span class="v">' + esc(v) + '</span></div>';
  }

  function renderRecentTasks(d) {
    var rows = visibleTasks(d);
    if (!rows.length) {
      return '<section class="card"><div class="cardhead"><h2>最近任务</h2></div>'
        + '<p class="empty">当前筛选下没有任务。'
        + '<span class="how">从微信或 Telegram 发 <span class="mono">/dispatch &lt;agentId&gt; &lt;任务&gt;</span> '
        + '下发第一条；危险命令会先回一个确认令牌。</span></p></section>';
    }
    var cols = [
      { label: '时间', render: (t) => '<span title="' + esc(stamp(t.createdAt)) + '">' + esc(clock(t.createdAt)) + '</span>' },
      { label: 'Agent', render: (t) => esc(t.agentId) },
      { label: '任务', render: (t) => '<span class="ellipsis" title="' + esc(t.title) + '">'
        + esc(t.title) + (t.titleTruncated ? ' …' : '') + '</span>' },
      { label: '状态', render: (t) => taskCell(t.status) },
      { label: '领取者', render: (t) => esc(t.claimedBy || '—') },
      { label: '耗时', num: true, render: (t) => esc(dur(t.durationMs)) },
      { label: 'Token', num: true, render: (t) => full(t.tokens) },
      { label: '成本', num: true, render: (t) => money(t.costUsd) },
    ];
    return '<section class="card"><div class="cardhead"><h2>最近任务</h2>'
      + '<span class="note">最多 ' + full(rows.length) + ' 条，按创建时间倒排</span></div>'
      + '<div class="tw">' + twinTable(cols, rows) + '</div></section>';
  }

  function renderServerInfo(d) {
    return '<section class="card"><div class="cardhead"><h2>控制面自身</h2>'
      + '<span class="note">这些数字说明面板背后的库有多大</span></div>'
      + '<div class="detail-grid">'
      + drow('Agent 行', full(d.server.agentRows))
      + drow('任务行', full(d.server.taskRows))
      + drow('心跳流水行', full(d.server.heartbeatRows))
      + drow('心跳超时阈值', d.staleSec > 0 ? d.staleSec + ' 秒' : '未设置（永不判离线）')
      + drow('自动刷新', state.auto ? '每 ' + Math.round(state.interval / 1000) + ' 秒' : '已暂停')
      + '</div></section>';
  }

  /* ============ 组装 ============ */
  function paint(d) {
    if (!d) return;
    clearTimeout(bail);
    state.last = d;
    app.setAttribute('aria-busy', 'false');
    var y = window.scrollY;
    // 顺序即信息架构：汇总磁贴与告警是全局事实，放在筛选行**之上**——
    // 筛选行写着「下面所有内容都按这两项筛选」，把全局摘要放在它下面，
    // 筛到「有问题」时磁贴仍是全局总数，告警也可能被筛掉，那句话就不成立了。
    // 告警尤其不能筛：没人愿意因为切了个筛选就看不见离线告警。
    app.innerHTML = renderChrome(d) + renderKpis(d) + renderAlerts(d)
      + renderFilters(d) + renderCharts(d) + renderAgentTable(d)
      + renderRecentTasks(d) + renderServerInfo(d);
    window.scrollTo(0, y);
    bind();
  }

  function bind() {
    function on(sel, ev, fn) {
      Array.prototype.forEach.call(app.querySelectorAll(sel), function (el) {
        el.addEventListener(ev, fn);
      });
    }
    on('[data-theme-btn]', 'click', function (ev) {
      setTheme(ev.currentTarget.getAttribute('data-theme-btn'));
    });
    on('[data-filter]', 'click', function (ev) {
      var el = ev.currentTarget;
      var which = el.getAttribute('data-filter');
      var val = el.getAttribute('data-val');
      if (which === 'agent') state.agentFilter = val;
      else state.taskFilter = val;
      paint(state.last);
    });
    on('[data-view]', 'click', function (ev) {
      var el = ev.currentTarget;
      state.chartView[el.getAttribute('data-view')] = el.getAttribute('data-val');
      paint(state.last);
    });
    on('th.sortable', 'click', function (ev) {
      var k = ev.currentTarget.getAttribute('data-sort');
      if (!k) return;
      if (state.sortKey === k) state.sortDir = -state.sortDir;
      else { state.sortKey = k; state.sortDir = 1; }
      paint(state.last);
    });
    on('th.sortable', 'keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.currentTarget.click(); }
    });
    on('tr.clickable', 'click', function (ev) {
      // 行内那个「展开/收起」按钮自己会切状态，不能再让行监听器翻一遍
      var t = ev.target;
      if (t && t.getAttribute && t.getAttribute('data-toggle')) return;
      var id = ev.currentTarget.getAttribute('data-agent');
      if (state.expanded[id]) delete state.expanded[id];
      else state.expanded[id] = true;
      paint(state.last);
    });
    on('tr.clickable', 'keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        ev.currentTarget.click();
      }
    });
    on('[data-toggle]', 'click', function (ev) {
      ev.stopPropagation();
      var id = ev.currentTarget.getAttribute('data-toggle');
      if (state.expanded[id]) delete state.expanded[id];
      else state.expanded[id] = true;
      paint(state.last);
    });
    var out = document.getElementById('out');
    if (out) out.addEventListener('click', function () {
      fetch('/panel/logout', { method: 'POST', credentials: 'same-origin' })
        .then(function () { loginForm(null); });
    });
    var retry = document.getElementById('retry');
    if (retry) retry.addEventListener('click', load);
    var autoOn = document.getElementById('auto-on');
    if (autoOn) autoOn.addEventListener('click', function () { state.auto = true; restartTimer(); paint(state.last); });
    var autoOff = document.getElementById('auto-off');
    if (autoOff) autoOff.addEventListener('click', function () { state.auto = false; restartTimer(); paint(state.last); });

    // 悬停提示：条形图与心跳时间线。数值在表格孪生里也有，提示只增强。
    Array.prototype.forEach.call(app.querySelectorAll('.bar-row'), function (el) {
      var id = el.getAttribute('data-agent');
      var chart = el.getAttribute('data-chart');
      var r = state.last.agents.filter(function (x) { return x.agentId === id; })[0];
      if (!r) return;
      var html = '<div class="t-name">' + esc(r.agentId) + '</div>';
      if (chart === 'tokens') {
        html += '<div class="t-row"><span>心跳上报</span><span>' + full(r.heartbeatTokens) + '</span></div>'
          + '<div class="t-row"><span>任务回报</span><span>' + full(r.taskTokens) + '</span></div>'
          + '<div class="t-row"><span>合计</span><span>' + full(r.tokens) + '</span></div>'
          + '<div class="t-row"><span>成本</span><span>' + money(r.costUsd) + '</span></div>';
      } else {
        html += '<div class="t-row"><span>待领取</span><span>' + full(r.pending) + '</span></div>'
          + '<div class="t-row"><span>进行中</span><span>' + full(r.running) + '</span></div>'
          + '<div class="t-row"><span>已完成</span><span>' + full(r.done) + '</span></div>'
          + '<div class="t-row"><span>失败</span><span>' + full(r.failed) + '</span></div>'
          + '<div class="t-row"><span>合计</span><span>' + full(r.tasks) + '</span></div>';
      }
      bindTip(el, html);
    });
    Array.prototype.forEach.call(app.querySelectorAll('.tl'), function (el) {
      var id = el.getAttribute('data-agent');
      var a = state.last.agents.filter(function (x) { return x.agentId === id; })[0];
      if (a) bindTip(el, timelineTip(a.heartbeats));
    });
  }

  /* ============ 会话与刷新 ============ */
  var inFlight = false;

  /**
   * 渲染器会无条件解引用的几个字段。缺任何一个都会让整页渲染中途抛错，
   * 而抛在渲染里比抛在取数里难查得多：innerHTML 是整体赋值，抛在路上就
   * 一个字节都不赋值，页面停在上一次的渲染上，顶上还写着「已连接」。
   * 所以在边界上先查一遍，缺什么就直接说缺什么。
   */
  function snapshotFieldMissing(d) {
    if (!d || typeof d !== 'object') return '整个快照';
    if (!Array.isArray(d.agents)) return 'agents';
    if (!Array.isArray(d.recentTasks)) return 'recentTasks';
    if (!d.server || typeof d.server !== 'object') return 'server';
    if (!d.totals || typeof d.totals !== 'object') return 'totals';
    if (!d.totals.tasksByStatus || typeof d.totals.tasksByStatus !== 'object') {
      return 'totals.tasksByStatus';
    }
    return null;
  }

  function restartTimer() {
    if (timer) { clearInterval(timer); timer = null; }
    if (state.auto) timer = setInterval(load, state.interval);
  }
  var timer = null;

  function render() {
    // 面板端点一律用绝对路径：相对路径在 /panel/ （带尾斜杠）下会拼成
    // /panel/panel/... 全部 404，而 404 又会被误显示成「API Key 不正确」。
    clearTimeout(bail);
    fetch('/panel/api/session', { credentials: 'same-origin' })
      .then(function (r) {
        if (r.status === 401) { loginForm(null); return null; }
        if (!r.ok) throw new Error('会话检查失败（HTTP ' + r.status + '）');
        return r.json();
      })
      .then(function (s) {
        // 未登录时服务端返回的是 200 + {"authenticated":false}，不是 401。
        // 少了这个分支，页面既不进登录表单也不报错，就永远停在「正在载入…」。
        if (s && s.authenticated) load();
        else loginForm(null, s && s.sessionTtlSec);
      })
      .catch(function (e) { loginForm(e.message); });
  }

  /** 会话有效期的人类可读形式：不满 1 小时的按分钟说，别显示「0 小时」。 */
  function ttlText(sec) {
    var s = Number(sec);
    if (!Number.isFinite(s) || s <= 0) return '服务端设定的时长';
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' 分钟';
    var h = s / 3600;
    return (h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)) + ' 小时';
  }

  function loginForm(err, sessionTtlSec) {
    if (timer) { clearInterval(timer); timer = null; }
    clearTimeout(bail);
    document.getElementById('app').setAttribute('aria-busy', 'false');
    app.innerHTML = '<div class="login"><h1>枢机 · 控制面板</h1>'
      + '<p>输入控制面 API Key 进入。会话有效期 ' + esc(ttlText(sessionTtlSec))
      + '， Cookie 仅存在这个浏览器里。</p>'
      + '<label for="key">API Key</label>'
      + '<input id="key" type="password" autocomplete="current-password" spellcheck="false">'
      + '<div class="row"><button class="primary" id="go">进入</button>'
      + '<span class="err" id="err"></span></div></div>';
    var input = document.getElementById('key');
    var msg = document.getElementById('err');
    if (err) msg.textContent = err;
    input.focus();
    function submit() {
      msg.textContent = '';
      fetch('/panel/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: input.value }),
      }).then(function (r) {
        if (r.status === 429) return r.json().then(function (b) {
          throw new Error('尝试过于频繁，请 ' + Math.ceil((b.retryAfterMs || 60000) / 1000) + ' 秒后再试');
        });
        if (r.status === 401) throw new Error('API Key 不正确');
        if (r.status === 503) throw new Error('面板不可用：服务端未配置密钥');
        if (!r.ok) throw new Error('登录失败（HTTP ' + r.status + '）');
        load();
      }).catch(function (e) { msg.textContent = e.message; });
    }
    document.getElementById('go').addEventListener('click', submit);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
  }

  function load() {
    // 上一个请求还没回来就不再发：服务端挂住时定时器每 10 秒叠一个请求，
    // 页面上只是「转得久一点」，服务端那里已经排了一队。
    if (inFlight) return;
    inFlight = true;
    // 重取时保留上次渲染，只降透明度：清空会让页面闪一下，也丢掉滚动位置
    app.classList.add('refreshing');
    fetch('/panel/api/snapshot', { credentials: 'same-origin' })
      .then(function (r) {
        if (r.status === 401) { loginForm(null); return null; }
        if (!r.ok) throw new Error('快照读取失败（HTTP ' + r.status + '）');
        return r.json();
      })
      .then(function (d) {
        inFlight = false;
        app.classList.remove('refreshing');
        if (!d) return;
        // 形状不对就地当成这次刷新失败：页面上留下的是上一次成功的数据，
        // 顶上说明缺了哪个字段。版本不匹配时这句话直接指向原因。
        var missing = snapshotFieldMissing(d);
        if (missing) throw new Error('快照缺少 ' + missing + '，面板与服务端版本可能不匹配');
        state.lastOkAt = Date.now();
        state.lastError = null;
        paint(d);
        // 首次拿到数据后才启动自动刷新。放在这里而不是页面载入时，是为了
        // 让「登录失败 → 表已停」这个状态保持有效，不会空转着反复打登录接口。
        if (state.auto && !timer) restartTimer();
      })
      .catch(function (e) {
        inFlight = false;
        app.classList.remove('refreshing');
        // 保留旧数据，把失败原因记进状态后照常重绘一遍：表头给出重试入口，
        // 表格里仍是上一次成功的数字，用户分得清「现在连不上」与「没数据」。
        if (state.last) {
          state.lastError = e.message;
          paint(state.last);
        } else {
          app.innerHTML = '<p class="empty">' + esc(e.message) + '</p>';
        }
      });
  }

  try {
    var saved = localStorage.getItem('cardinal-theme');
    if (saved) document.documentElement.setAttribute('data-theme', saved);
  } catch {}
  render();
})();
</script>
</body>
</html>
`;

module.exports = { PAGE_HTML };
