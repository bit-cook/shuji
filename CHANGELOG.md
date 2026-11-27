# 变更记录

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号语义化。

## [0.8.0] - 2026-11-27

主题：**微信入口对齐社区标准实现（wechat-ilink-muse-bridge，MIT）的实测结论。** v0.6 把
iLink 连接立了起来，但只做了最小子集；这一版把社区用 389 star 的生产实现换来的协议细节
补齐，重点填两个红线段缺口——服务端偶发重复投递（重投的命令会被再执行一遍）与「收了
消息不回回执」（盲目重试 = 用户收到两条）。

全量回归：419 项单测（178 桥 + 194 控制面 + 25 Sidecar + 22 插件）+ 31 项端到端
（T1–T28），本机全绿；端到端连跑两轮无跨轮污染。

### 新增

- **入站去重（seen 库）**：服务端偶发重投同一条消息，按 `message_id` 去重（最近 500 条
  落盘，原子写 + 0600）。游标只能防「重启后重放积压」，防不了「同一轮里同一条来两遍」
  ——对 /dispatch 就是双倍下发任务。处理成功才记 seen：崩在中间时游标未推进，服务端
  重投，已处理的被滤掉、没处理的补上，不丢不重
- **发送幂等账本**：`client_id` + 幂等键，意图（含稳定 client_id）先落盘再发送，
  同一键的二次调用直接复用第一次的 client_id 并不再发送；服务端按 client_id 去重，
  覆盖「发送成功但没等到回执」那一窗口。账本 fail closed：文件损坏时适配器拒绝启动
  （空账本会让旧键的重试带着服务端没见过的新 id 发出去）
- **连拍合并**：用户连发几条只回一条。发送前用一次短轮询复查有没有新消息，有就并进
  同一轮按最新上下文回（同类实现清一色逐条回复，显得机械还慢一拍）
- **主动推送**：入站消息里的 `context_token` 缓存落盘，用户没说话时也能给他发——
  告警闭环（离线、失败任务）的底座。带票失败时按社区结论做一次无票兜底重试；
  同内容 24 小时内不重发（账本 TTL）
- **媒体上下行**：出站图片/文件/视频走 `getuploadurl` → AES-128-ECB 加密 → CDN 上传
  → `sendmessage` 带媒体 item（两处枚举不一致已映射；`aes_key` 是 base64(hex
  字符串）这个坑有注释）；入站图片/文件/语音先下载落盘（0600）再回执，给路径、
  证明链路通。下载走 HTTP Range 断点续传 + 指数退避——弱网下整文件重下经常死在 90%
- **「正在输入」**：回复生成期间亮 typing 指示（`getconfig` 取 `typing_ticket`，
  票据缓存 9 分钟，失效强制刷新重试一次）。装饰性功能，失败绝不影响回复
- **投递回执确认**：机器人自己的消息被服务端回显即确认；120 秒未见回执记一条
  `no_echo`（只报不重发——未确认的消息可能已经到达）
- **引用消息还原**：`ref_msg` 关系入缓存（30 天 / 1 万条，msg_id 与 svr_id 双索引），
  原文进审计与排障上下文，不进命令解析（注入引用会把 /ping 变成未知命令）
- **令牌陈旧窗口（-14）**：社区确认 -14 是「暂停后用同一令牌再试」的半衰状态而非
  「立刻重扫」。窗口内（1 小时）静默继续轮，超过才告警；瞬时 -14 不再把用户赶去重扫
- **健康自检**：`adapter.health()` 一揆报告登录态、令牌在线探活（getconfig，不碰
  游标）、游标、待确认回执、去重库规模
- **语音转写**：服务端带转写文本的语音消息当命令执行（按着说话比打字快）

### 修复

- **发送不带 `client_id`**：v0.6 的 sendmessage 没有 client_id 与 message_state，
  服务端无从去重——这是「重投 = 双发」在协议侧的根因，现在每次发送必带
- **桥包版本号喂给协议头**：`iLink-App-ClientVersion` 与 base_info 的版本源升至
  0.4.0，新客户端在对端可识别

### 测试

- 新增 `ilink-store.test.js`（14 项）：seen 去重与落盘恢复、账本生命周期与 fail
  closed、联系人合并写不抹票据、引用缓存双索引与裁剪
- 新增 `ilink-media.test.js`（9 项）：AES 往返、上传字段形状（hex/base64(hex)/枚举
  映射）、下载续传（半截 206 + Range 补全）、拒绝路径
- 新增 `weixin-ilink-v08.test.js`（15 项）：重投去重、幂等（含重启后）、client_id、
  连拍合并（同轮 + 发送前复查两条路径）、typing 亮熄、回执确认、主动推送（带票/
  无票/同内容不重发）、入站媒体落盘 0600、语音转写、-14 窗口、health
- 新增 e2e T27（真实桥进程上重投只处理一回）与 T28（连发两条只回一条）
- 测试桩修正：message_id 改用单调计数器（原先按队列长度生成，队列被消费后两条
  消息会拿到同一个 id，被去重正确拦截——那是桩的 bug 不是适配器的）；桩补
  getconfig / sendtyping / CDN 下载路由；媒体 item 的 full_url 指向桩自己
- e2e 状态改每轮独立目录：适配器的四个库是 stateFile 的兄弟文件，共用 /tmp 固定名
  会让上一轮的「m1 已发送」把这一轮的回复幂等挡掉（跨轮污染）

## [0.7.0] - 2026-11-05

主题：**面板从「能看」变成「能用来判断」**。v0.6 把面板立了起来，但拿到快照之后仍有几个
回答不了的问题：Agent 是什么时候开始不跳的（分不清刚重启还是挂了半小时）、每条任务跑了多久、
谁在大量消耗 Token、失败的是哪几条。这一版把心跳时间线、任务耗时与筛选告警补全，同时修掉
四类只在真机上暴露的缺陷。

全量回归：381 项单测（140 桥 + 194 控制面 + 25 Sidecar + 22 插件）+ T1–T26 端到端，本机全绿（含 v0.6.4 的 Windows 兼容断言，POSIX 侧不受影响）。

### 新增

- **心跳时间线**：每个心跳一个点，左旧右新；离线心跳红点，与上一点间隔超过超时阈值的黄点。
  「当前离线」这一句话分不清是刚重启还是挂了半小时，时间线才回答这个问题
- **最近任务表**：跨 Agent 按创建时间倒排，带状态、领取者、耗时（完成时刻减领取时刻）、
  Token 与成本。未完成的任务耗时为空，不与 0 秒混写
- **Agent 展开行**：点行下钻该 Agent 的心跳时间线（放大版）与最近任务，附来源、systemd 单元、
  会话数、心跳上报与任务回报的 Token 拆分
- **任务状态堆叠图**：每个 Agent 一根条子，五种状态分段；待领取与已取消同为中性灰，
  已取消段加斜纹，靠纹理而不是明度区分
- **告警区**：离线 Agent、即将被判离线（达到阈值 80%）、失败任务逐条列出，图标与文字同时出现
- **筛选与排序**：Agent 按全部/有问题/有用量，任务按全部/未结束/已完成/失败；
  表头点击排序。排序、筛选、展开状态在自动刷新之间都留住，重取数据不清空、不跳布局
- **刷新失败可观测**：顶部显示「刷新失败 · 数据是 X 前的」并给重试按钮，表格里仍是上一次
  成功的数字；快照形状不对时直接指出缺哪个字段（版本不匹配的典型症状）

### 修复

- **同毫秒创建的任务排序不稳定**：`listRecentTasks` 用 `id DESC` 做 tie-break，而任务 ID 的
  尾段是 `crypto.randomBytes` 的随机 hex——同一毫秒内的两条任务谁在前由随机数决定，
  「最近任务」表的顺序每次刷新都可能变。改用 `rowid DESC`（插入顺序）
- **快照做了两次全表扫描**：`snapshot()` 调 `listAgents()`，`costSummary()` 内部又调一次。
  两次读取之间夹进一次心跳时，汇总里的新用量不会进行表格，KPI 总数与各行之和对不上。
  现在 `costSummary` 接受已取到的列表，一份数据既进行表格也进汇总
- **在线判定交给客户端时钟**：`lastSeenAt` 取报文里自称的 `reportedAt`，时钟偏快的 Agent
  会把自己永久留在在线状态，偏慢的活着也被判离线。「还在线吗」是「我们多久没听到它」
  这件服务端事实，改用服务端收到心跳的时刻；`reportedAt` 仍原值进流水供时间线显示
- **微信登录把没有令牌的结果报成成功**：`binded_redirect` 分支下服务端不发新令牌，
  代码不检查本机状态文件就返回「已连接」——用户看到「登录成功」，而桥启动后第一句就是
  「未登录（没有令牌）」。`confirmed` 分支同样不校验 `bot_token` 是否真的回来了
- **HTTP 适配器拒绝超大请求体后仍继续缓冲**：`rejectTooLarge` 里调 `req.pause()`，
  但 pause 不是即时生效的，已经排队的 data 事件还会再进来几次，body 一路涨到请求发完为止，
  正好绕开这条上限想防的事情。补中断标记
- **OpenClaw 插件把对端响应体回显进聊天**：非 2xx 时错误消息带上响应正文前 200 字符。
  桥这一侧的非 2xx 只有 unauthorized / invalid json / internal error 三种，带回正文没有
  信息量；路径上多一个反代时，它的错误页会被原样拼进对话。改为只带状态码
- **企业微信分块上传的请求体按字符数判上限**：`data` 事件里累计的是 `body.length`，
  而 `Content-Length` 那道按字节判。中文 1 字 3 字节，两边口径不一致时 1MB 的上限
  实际能放进 3MB。补按字节累计；配套测试用分块编码打真服务器——声明长度那条走不到
- **部署脚本把没发生的事报成成功**：`wait-telegram-sender.sh` 写白名单用的是 Python，
  `TELEGRAM_ALLOW_FROM` 行缺失时它 assert 失败退出非 0，而脚本没有检查这个退出码，
  继续拉起服务并给对方发一条「白名单与 Telegram 入口都已配好」。现在写入失败即退出，
  服务没起来也不发那条消息
- **部署脚本读令牌的口径与 systemd 不一致**：`sed` 原样取出 `TELEGRAM_BOT_TOKEN`，
  人在 env 文件里给令牌加了引号时，服务经 EnvironmentFile 读到的是无引号值，
  脚本读到的带着引号——`getUpdates` 一路 401，而同一条链路里的服务是好的。
  现在剥掉一层引号并去掉 CR，与 EnvironmentFile 对齐
- **compose 的报错指向错误的文件**：`${MC_API_KEY:?需要在 deploy/env/mission-control.env 里配置}`，
  而 compose 的 `${VAR}` 只从 `.env` 或当前 shell 读、不读 `env_file`。按提示去改
  `mission-control.env` 完全无效。补 `deploy/.env.example` 说明这两个值的真正来源，
  并把报错信息改成指向它
- **`MC_TIMEOUT_MS=0` 会让每条命令都失败，却只在日志里留一串超时**：`setTimeout(abort, 0)`
  立即触发，而配置层没有校验这一项。客户端启动时即要求正数，写错当场指出
- **登录表单写死「会话有效期 12 小时」**：服务端的有效期由 `MC_PANEL_SESSION_TTL_MS`
  决定，改小或改大之后页面说的还是 12 小时，用户会以为配置没生效。`/panel/api/session`
  现在把实际秒数一起下发，表单按它渲染；不满 1 小时按分钟说，缺字段时说「服务端设定的时长」
  而不是「0 小时」
- **`/dispatch` 的请求体里带一个不会被采用的 `createdAt`**：控制面的 `createTask` 用服务端
  自己的 `now()` 定创建时刻，客户端传的这个字段被静默丢弃。留在那里只会让人以为桥能决定
  任务时间——一个时钟错乱的桥就能把任务排到错误的位置上

### 调整

- 心跳时间线不再画「阈值竖线」：点是按序号等距排的，不按真实时间比例，等距布局下一条竖线
  落不到任何有意义的时间位置上，只会让人以为「线以右就没问题」。间隔是否超阈值由黄点
  按真实时间戳判定
- 心跳流水窗口固定为每 Agent 40 点（按 300s 周期约覆盖 3.3 小时），够看出「什么时候开始
  不跳」又不把响应撑大；展开行里附采样点数，不把窗口当成全部历史
- 通配地址红线收成一处实现：`parseConfig` 与 `guardPublicBind` 共用 `publicBindError`。
  原先两处各写一份判据，「`--check` 说可以」与「真启动时抛错」存在对不上的可能；
  顺带删掉 `parseConfig` 末尾一段永远走不到的 `MC_API_KEY` 兜底（同一处上面已经报过了）
- 两个 `audit.js` 去掉未使用的 `node:path` 导入
- CI 的 deploy job 增加 `wait-telegram-sender.sh` 语法检查，以及 compose 引用的
  `env/*.env.example` 模板是否齐全的清单校验——少一个模板，按 README 复制文件时才发现，
  那时已经不知道缺的是哪一项
- `install.sh` 的运行前提从比版本号改成探测模块：22.0–22.4 的主版本号也是 22 却没有
  `node:sqlite`，23.x 有而按 `>= 22` 比反而放过。现在直接 `require('node:sqlite')`
  与检查全局 `fetch`，报错信息带上实际版本。卸载提示补上「日志目录未删除」——
  审计留痕不随卸载消失，这句话原先没说
- `install.sh` 自检改成通用占位值扫描：原先只查白名单与 `MC_API_KEY` 两个键，
  `TELEGRAM_BOT_TOKEN` 留着「替换为机器人令牌」时服务不会因缺变量而失败，
  只会每周期撞一次 401。现在扫全部键，把没填的行连同行号打出来
- sidecar 的 `--dry-run` 只构造一次心跳报文：原先报文被 `build_payload` 建了两遍，
  里面的 `reportedAt` 取自时钟，两遍可能差一秒，打印出来的与实际逻辑用的不是同一份
- `ilink.js` 与 `weixin.js` 里函数内的 `require('node:fs')` / `require('node:path')`
  提到文件顶部，与其余源码一致
- 控制面 `server.js` 的 413/400 分支去掉恒真条件；插件 `extractCommand` 同理；
  Telegram 适配器的空 `catch (e)` 改成 `catch`
- 三个测试桩（mock iLink / mock Telegram / mock Mission-Control）的 `listen()` 补上
  `error` 监听与端口校验。原先端口分配失败时 Promise 永不 resolve，测试表现成「挂住」——
  同一次 `npm test` 里其它文件的结果会被一起拖没，而日志里一个字都不剩

## [0.6.4] - 2026-11-06

主题：**健壮性收尾——四个真缺陷、一处红线缺口、一处行为不一致，外加 Windows 开发机全量测试全绿。**
缺陷全部来自对请求体处理与长轮询路径的逐行审查。

全量回归：326 项单测（136 桥 + 143 控制面 + 25 Sidecar + 22 插件）+ T1–T26 端到端，
Windows 开发机与 CI（ubuntu）都全绿。

### 修复

- **HTTP 与企业微信适配器按 TCP 分段逐块解码请求体**（`adapters/http.js`、`adapters/wecom.js`）：
  `body += chunk` 会把每个分段各自 `toString('utf8')`。多字节字符（中文 1 字 3 字节）恰好被
  分段切开时，两半各自变成 U+FFFD；它出现在 JSON 字符串值内部，`JSON.parse` 照样成功、
  客户端照样拿到 200——命令原文被静默换掉，坏在数据里，报错却一个都没有。
  改为按 Buffer 收集、读完一次性解码；413 之后多余的请求体字节不再继续累积
- **Telegram 适配器的所有请求都没有超时**（`adapters/telegram.js`）：连接被中间设备静默
  吞掉（黑洞）时，fetch 会无限期挂起，长轮询循环从此再也不转——机器人在线但谁都不理。
  现在普通调用 15 秒、长轮询 `pollTimeout + 10 秒` 超时，超时后走既有的退避重试；
  停机信号与超时合并在同一个 AbortController 上
- **心跳的 `status` / `model` / `framework` / `agentId` 没有长度上限**（mission-control
  `store.js`）：detail 有 8KB 上限，这几个字段却无上限——失灵的 Agent 每周期塞进的大
  字符串照样能撑爆库（与 detail 上限同一个威胁模型）。截断上限：agentId 200、
  status 128、model 128、framework 64
- **面板路径的请求体超限回 400，`/api/*` 回 413**（mission-control `server.js`）：同一台
  服务两套标准。面板分支统一为先回 413 再断链，带 `payload too large` 说明
- **面板 KPI 把主动上报 offline 的 Agent 数进「在线」**（mission-control `panel.js`）：
  在线计数只看纠偏标记，Agent 自己报 offline 时 `stale` 为 false，于是明细表显示离线、
  顶部却写着「在线 N · 离线 0」，两处互相矛盾。在线判定改为与明细表一致
  （纠偏后仍自称 online 才算）；状态格里原文 offline 也统一按「离线」红点呈现

### 安全

- **bridge 的通配地址红线漏掉 `::0`**（`index.js`）：`::0` 与 `::` 同为 IPv6 未指定地址，
  Node 会监听全部网卡；`guardPublicBind` 的名单里没有它，`HOST=::0` 就能绕过
  `ALLOW_PUBLIC_BIND=1` 把 HTTP 入口暴露出去。名单补全为与控制面 `isPublicHost` 一致
  （含 `[::0]` 与 `*`），并补红线测试

### 测试

- **Windows 开发机全绿**：0600 权限断言（6 处）与 POSIX 路径断言（1 处）此前在 Windows
  上必然失败——NTFS 不表示 POSIX 权限位、`path.resolve` 会补盘符。权限位只在 POSIX
  目标上校验；路径解析按 `path.resolve` 语义断言。CI 的 ubuntu 不受影响，POSIX 断言照常执行
- 跨块解码、Telegram 超时、`::0` 红线、心跳限长、面板 413 各有新测试钉住；
  跨块解码测试已验证能抓到旧缺陷（把修复临时回退一次，测试立刻变红）

## [0.6.3] - 2026-11-05

主题：**面板在未登录时永远停在「正在载入…」**。这个回归是 v0.6.1 改 `render()` 时引入的，
直到公网联调才暴露——本机一直用已登录的会话测，走不到那条分支。

全量回归：346 项单测（133 桥 + 138 控制面 + 25 Sidecar + 22 插件）+ T1–T26 端到端，CI 六 job 全绿。

### 修复

- **`render()` 丢了「未登录」分支**：服务端对未登录的会话检查返回的是
  `200 + {"authenticated": false}`，不是 401。v0.6.1 为了把 401 与其它状态码分开，
  写成 `if (s && s.authenticated) load();`——已认证时正常，未认证时两个分支都不走，
  页面既不进登录表单也不报错，永远停在初始的「正在载入…」。请求其实是成功的，
  服务端日志里只有一条 200，从这个角度看不出任何异常
- 内联空 favicon：浏览器每次访问都去要 `/favicon.ico`，在审计日志里留一串 404

### 测试

- 新增 `test/panel-page.test.js`：把内嵌 script 抽出来，在最小 DOM 桩上真的执行，
  按服务端的每种响应验证页面去向——`401` / `200+false` / `200+true` / `404` /
  快照 `401` / 请求挂起。前面几轮「页面停在正在载入…」都是语法正确、端点也对、
  纯字符串断言抓不到的那类缺陷，所以这里改成跑真脚本
- 已验证该测试能抓到本次回归：把修复回退一次，两条立刻红

## [0.6.2] - 2026-11-05

主题：**`MC_HOST` 支持逗号分隔的多个监听地址**。临时公网联调时，把控制面从
「只听回环」改成「只听公网网卡」，会让本机组件（Sidecar 心跳、两个桥的命令转发）
立刻断线——而控制面本身看起来运行正常，日志里只有对端的连接错误。两边需要同时活着。

全量回归：309 项单测（133 桥 + 129 控制面 + 25 Sidecar + 22 插件）+ T1–T26 端到端，CI 六 job 全绿。

### 新增

- **`MC_HOST=127.0.0.1,45.140.144.139`**：同一端口在多个地址上监听，本机组件继续走回环，
  外部访问走公网网卡。`cli.js` 启动时逐行打印每个监听地址；`--check` 也按列表展示
- 通配地址（`0.0.0.0` / `::`）红线不变，仍需显式 `ALLOW_PUBLIC_BIND=1`；
  `MC_HOST` 混用通配地址与具体地址直接判为配置错误（通配已覆盖全部网卡，混写没有意义）
- 一个 `http.Server` 实例不能重复 `listen()`（Node 直接抛错），因此每个地址各建一个实例、
  共享同一个 handler；`port` 为 0 时由第一个地址定下端口，其余沿用，避免多地址各拿一个
  随机端口而变成互不相干的服务
- 多地址中有一个绑不上时**整体启动失败**并回滚已绑好的地址：半开状态下已绑地址会继续服务，
  运维看到的却是「服务起来了」，比启动失败更难查

## [0.6.1] - 2026-11-05

主题：**面板在 `/panel/`（带尾斜杠）下完全不可用**。用户照地址栏自动补全的尾斜杠
打开面板，登录必然失败，而报错指向「API Key 不正确」——一个与真实原因无关的方向。

全量回归：306 项单测（133 桥 + 126 控制面 + 25 Sidecar + 22 插件）+ T1–T26 端到端，CI 六 job 全绿。

### 修复

- **面板前端用相对路径请求自己的端点**：页面里写的是 `fetch('panel/login')`，浏览器
  按当前文档地址解析，访问 `/panel` 时得到 `/panel/login`（碰巧正确），访问 `/panel/`
  时得到 `/panel/panel/login`——服务端没有这条路，404。四个端点（session / login /
  snapshot / logout）全中，表现为「密钥怎么输都不对」
- **登录失败不区分状态码，一律显示「API Key 不正确」**：404（路径错）、503（服务端
  没配密钥）与真正的 401 是三种不同的事，处理方式也不同。现在 401 才说密钥不对，
  429 说尝试过于频繁并给出等待秒数，503 说服务端未配置，其余按 HTTP 码报出
- **服务端此前就接受 `/panel/`**（`PANEL_PATH` 与 `PANEL_PATH + '/'` 都给页面），所以
  页面能正常渲染、只有接口全挂——这种「能打开但不能用」比直接 404 更难定位
- 顺带收敛：页面不再出现 `MC_API_KEY` 这个服务端环境变量名，排障信息说「服务端未配置
  密钥」就够定位
- 测试加固：`server.test.js` 里 413 那条断言的墙上时钟超时从 3 秒放到 15 秒。它等的
  是「服务端收 body 之前就回 413」，与负载无关，3 秒在机器繁忙时会偶发红

### 健壮性：面板载入卡死时给用户一个出口

- 页面初始内容是「正在载入…」，整个面板由 JS 渲染。`render()` 因任何原因没跑完
  （脚本被浏览器插件拦截、请求挂起、SSH 端口转发没建立、禁用了 JavaScript），
  用户会被永久留在这句话上——看不出该重试还是该换浏览器，比报错更糟
- 现在 8 秒后仍未离开初始状态就替换为带原因说明与「重试」按钮的提示；同时补
  `<noscript>`：禁用 JavaScript 时直接说明面板需要它，而不是留一句「正在载入…」

## [0.6.0] - 2026-11-05

主题：**微信入口改为枢机原生实现，并加上网页面板**。两条都不新增依赖式的前提——
微信不再以「先装好 OpenClaw」为条件；面板不新开端口、不引入第二条写路径。

全量回归：255 项单测 + T1–T26 端到端，CI 六 job 全绿。

### 新增：微信（iLink）入口，枢机自己实现

- **`packages/wechat-bridge/src/ilink.js`**：iLink bot 协议客户端（HTTP + 长轮询 +
  Bearer）。参照 OpenClaw 官方微信通道（`@tencent-weixin/openclaw-weixin`）的连接方式
  直接实现，不依赖、也不需要安装 OpenClaw。端点：`get_bot_qrcode` /
  `get_qrcode_status` / `getupdates` / `sendmessage`；请求头带
  `iLink-App-Id`、`iLink-App-ClientVersion`（uint32 的 `0x00MMNNPP` 编码）、
  `AuthorizationType`、`X-WECHAT-UIN`
- **`src/adapters/weixin.js`**：适配器，形状与 Telegram 适配器同构（出站长轮询、
  指数退避、优雅停机），因此可以直接插进 `createBridgeFromEnv`
- **两个必须照做的协议细节，错了都是静默故障**：
  - `message_id` / `msg_id` / `svr_id` 是 uint64，超出 2^53 后 JS number 会丢精度。
    对端 JSON 里它们是裸数字，直接 `JSON.parse` 就把 ID 改了。`parseLossless()`
    先把这些字段替换成字符串再解析（只改真正的对象属性，不碰字符串内容里的同名字样）
  - `get_updates_buf` 是服务端同步游标，必须原样回传并持久化。丢了它服务端会重放
    积压——表现为把用户下线期间发的命令重新执行一遍
- **扫码登录 `--login`**（`src/ilink-login.js` + CLI）：一次性交互步骤，状态机逐分支
  照对端实际返回的 status 处理（`wait` / `scaned` / `need_verifycode` / `expired` /
  `verify_code_blocked` / `binded_redirect` / `scaned_but_redirect` / `confirmed`）。
  两处不看源码就会踩：`scaned_but_redirect` 带 `redirect_host`，接入点必须切过去，
  否则表现为扫了码但一直没下文；`binded_redirect` 表示这个机器人已绑到枢机名下、
  服务端不再发新令牌，这属于成功而不是失败
- 登录产物（令牌、接入点、同步游标）落 `WECHAT_STATE_FILE`，原子写入 + 0600。
  服务端下发的 `ilink_user_id`（扫码账号 ID）会原样打印，直接抄进 `WECHAT_ALLOW_FROM`
- 群聊（`group_id` 非空）显式忽略：机器人被拉进群后，陌生成员会触发「拒绝访问」并回
  在群里，既刷屏又等于向全群公告白名单的存在。图片/语音/文件同样显式忽略（命令协议
  是纯文本）
- `ret != 0` 的服务端应答按异常抛出交给退避，不当作「没有消息」——否则令牌失效、
  账号被封这类故障表现为「机器人在线但谁都不理」
- 部署：`deploy/systemd/wechat-bridge-weixin.service`、用户作用域同款单元、
  `deploy/env/wechat-bridge-weixin.env.example`、`install.sh`（新单元 + 令牌目录 700 +
  依赖安装 + 卸载清理）、docker-compose 服务与卷、Dockerfile 安装生产依赖
- 新增唯一第三方依赖 `qrcode-terminal@0.12.0`（扫码登录在终端画二维码用，
  OpenClaw 官方微信通道同一个库）；CI 的 bridge job 增加 `npm ci`

### 新增：网页面板（只读）

- **`packages/mission-control/src/panel.js` + `panel-page.js`**：挂在控制面同一个 HTTP
  服务上，不新开端口、不新开监听面，因此自动继承默认只绑 `127.0.0.1`、每 IP 令牌桶
  限流、全量审计三件事
- **鉴权**：浏览器不方便每次带头，所以用一次性交换——`POST /panel/login` 拿
  `MC_API_KEY` 换一个 HttpOnly + SameSite=Strict 的会话 Cookie。Cookie 是
  `<会话号>.<过期时间>.<HMAC>`，HMAC 用 `MC_API_KEY` 对前两段签名：改任何一段签名
  就对不上；过期时间在签名里，时钟到了服务端就不认；不知道 `MC_API_KEY` 伪造不出
  合法 Cookie。全程 constant-time 比较，登录失败按 IP 限流（默认每 IP 每分钟 5 次，
  限流后连正确密钥也进不去——这正是防爆破想要的行为）
- **只读**：面板只暴露 GET 快照，不提供下发任务、领取、回报的入口。写操作一律回到
  命令入口走危险命令二次确认（60 秒一次性令牌、仅发起人可用、全量审计）。面板不引入
  第二条写路径，也就不引入 CSRF 面
- 快照只回渲染所需字段：Agent 心跳详情里可能带命令原文，不进浏览器
- 配置：`MC_PANEL`（0 关）、`MC_PANEL_SESSION_TTL_MS`（默认 12 小时）、
  `MC_PANEL_LOGIN_PER_MIN`
- 可视化遵循数据可视化规范：深浅两套色值都是挑选出来的（不是反转浅色）、状态色固定
  且必须图标 + 文字同时出现（浅色面上的告警黄对比度只有 1.79:1，不允许只靠颜色传达
  状态）、文字一律用文本色不穿数据色、单序列图表不放图例而每条柱子在端头直接标数值、
  必须有一份表格视图、表格用 tabular-nums

### 修复

- **`mission-control` 的 `--version` 永远是硬编码的 `0.4.0`**：cli.js 里
  `require('./package.json')` 实际解析到 `src/package.json`（不存在），每次都走 catch
  退回内置版本号，发版改了 package.json 也不见生效
- `getUpdates` 遇到服务端 `ret != 0` 时当作空响应继续轮询（见上）
- iLink 客户端构造时传入的 `token` 此前没有作为默认鉴权头使用，导致 `getUpdates` 等
  调用发出的请求不带 `Authorization`

## [0.5.0] - 2026-11-05

主题：**常驻系统的体积与「配了却没生效」**。这一版不动功能，专治两类只有跑久了
或只在真机上才暴露的问题：无界增长（内存 / 数据库），以及配置错了服务照常启动。

全量回归：252 项单测 + T1–T22 端到端，CI 六 job 全绿。

### 修复：配置错了服务照常启动（红线相关）

- **`createBridgeFromEnv` 启动前跑 `validateConfig`**。此前校验只存在于 `--check`，
  而 systemd / compose 起服务时没人会加那个参数——于是「telegram 适配器只配了微信
  白名单」这类错会以一个正常启动、然后拒绝每一个真实用户的形式存在，日志里一行
  提示都没有。现在 errors 直接抛（启动失败），warnings 进日志
- **当前适配器自己的白名单为空 → 启动即失败**（此前是警告）。一个进程只跑一个
  适配器，Telegram 消息只会到达 telegram 适配器；它自己的白名单为空，这个进程就
  永远服务不了任何真实用户。没有一种正当配置长这样，不该放它起来
- `TELEGRAM_VALIDATE_TOKEN` / `TELEGRAM_DRAIN_BACKLOG` 拼成 `yes` / `true` / `on`
  不再静默按默认值走，启动即报错
- `AUDIT_LOG` 告警此前只在 `adapter !== 'telegram'` 分支里，长轮询入口漏配时会把
  审计静默写进当前工作目录（用户级单元的 cwd 就是 `$HOME`）。现在对所有适配器生效
- `PORT=0`（内核挑空闲端口）放行并告警——它会在启动日志里打出真实端口，不属于
  「配了却没生效」；但生产环境写 0 几乎一定是笔误。非数字与越界仍然拒绝

### 修复：无界增长（常驻系统）

- **心跳流水 `heartbeats` 表此前只增不删**。控制面要长期常驻，按默认 300s 周期
  一年就是 ~10 万行/Agent，且每行都带一份 detail JSON。新增 `MC_HEARTBEATS_PER_AGENT`
  （默认 200，按 Agent 分别计数——一个话痨 Agent 不会冲掉别人的历史）；设 0 显式
  关闭清理并告警
- **心跳 `detail` 无大小上限**：一个失灵的 Agent（或恶意的）每周期塞一坨 JSON 就能
  把库撑爆。新增 `MC_MAX_DETAIL_BYTES`（默认 8KB），超限时保留可读摘要并打
  `_detailTruncated` 标记，而不是整条拒绝——拒绝会让 Agent 直接掉线，更糟
- **限流器的桶 Map 只插不删**，而键是调用方给的任意字符串（桥侧是发送者 ID，
  控制面侧是客户端 IP），两者都能被陌生人影响。现在带闲置清扫与硬上限
  `maxBuckets`；清扫只丢「已回满且闲置」的桶（满桶重建出来还是一满桶，不改变
  限流结果），正在生效的限流不会被清掉
- **计数器 `byRoute` / `byCommand` 的键无上限**，且其中一部分来自请求本身
  （未命中路由时用完整 path，最长 512 字节，发生在鉴权之前），而 `/statsz` 免鉴权
  ——扫描流量既能撑大 Map，又能把注入的字符串读回去。现在键数有硬上限，
  超出归并到 `*other` 并计数
- SQLite 数据库文件权限收到 0600（含 `-wal` / `-shm`）。目录级 750 是另一道防线，
  但「目录权限哪天被放宽了」不该顺带把 Agent 明细与任务标题送出去

### 修复：其他

- **Telegram 适配器现在只接私聊**。机器人一旦被拉进群，群里每个人的消息都会走到
  这里：陌生成员触发「拒绝访问」，而回复发往 `msg.chat.id`——也就是群。那既刷屏，
  又等于向全群公告「这机器人有白名单、谁不在名单里」
- 审计文件被外部删除后重建，不再沿用进程 umask（早先的 `ensured` 闩锁让重建文件
  停在 0644，审计里的用户 ID 与命令原文谁都能读）。改用 `appendFileSync` 的
  `mode` 选项——它只在新文件创建时生效，正好覆盖这条路径
- HTTP 适配器请求体上限此前按**字符串长度**累计，中文 1 字 3 字节，实际能放进
  声明上限三倍的量；而 Content-Length 那道是按字节判的，两边不同口径等于限幅
  没生效。改为按字节
- 确认令牌从 4 字节（32 bit）加到 6 字节（48 bit）——它是「知道它就能执行危险
  命令」的凭证，虽然 60s TTL + 仅发起人 + 限流已经堵住暴力破解，但没有理由省
  这 2 个字节
- 任务 ID 的随机部分从 `Math.random` 换成 `crypto.randomBytes`：任务 ID 是
  claim / complete 的口令，弱随机的种子可预测
- Telegram 积压丢弃的日志从 `dropped: N` 改为 `offsetAdvancedTo: N`。
  `offset=-1` 的语义是「只要最后一条更新」，所以 N 最多是 1，报个数会让人以为
  只丢了一条（行为一直是对的，只是日志不诚实）

### 测试

新增 21 项回归（bridge 90→97，控制面 101→108）：启动即校验、单入口白名单漏配、
AUDIT_LOG 对所有适配器生效、PORT=0、心跳流水保留上限（含按 Agent 分开计数）、
detail 截断、限流器有界性（含「不清正在生效的限流」）、计数器键数上限、
Telegram 群聊忽略、审计文件重建后仍 0600、请求体按字节判限。

## [0.4.0] - 2026-11-05

主题：**把控制面补上，让链路真的能跑**。新增自研 Mission-Control（SQLite 持久），
并把上一版遗留的三个「真机上才会咬人」的缺陷修掉。

### 新增：Mission-Control（控制面）

此前控制面是第三方镜像 + 内存测试桩——`/list` `/status` `/tasks` `/cost` `/dispatch`
没有持久真相，bridge 一重启数据就没了。现在仓库里有了完整的控制面：

- `packages/mission-control/`：Node 仅标准库 + `node:sqlite`（需 Node 22.5+，推荐 24）
- 端点：`GET /api/agents`、`GET /api/agents/<id>`、`GET /api/agents/<id>/tasks`、
  `GET /api/costs/summary`、`POST /api/agents/heartbeat`、`POST /api/tasks`，
  外加工人协议 `POST /api/tasks/<id>/claim` 与 `POST /api/tasks/<id>/complete`
- 任务状态机 `pending → running → done|failed|cancelled`；重复 claim / 对已完成任务
  complete 返回 409 + 当前状态，不静默成功
- 成本计量合并两个来源：心跳 `detail.usage`（累计）与任务完成时的 `tokens`/`costUsd`，按 Agent 分组
- **读路径心跳超时纠偏**：`MC_STALE_SEC`（默认 900）内没有新心跳的 Agent，`/list` 一律显示
  `offline`，并附 `reportedStatus` 与 `stale: true`——否则面板会把早已死掉的 Agent
  显示成最后一份心跳自称的 online
- 与桥同款的红线：`MC_API_KEY` 必填（Bearer，constant-time 比较）、默认拒绑通配地址、
  审计默认开启且**只记元数据不记请求体**（任务标题可能含机密）、每 IP 令牌桶限流、
  请求体上限 413、裸 TCP 断链不打崩进程、`--check` / `--version` / `--help`、SIGTERM 优雅停机
- 每 Agent 任务条数上限裁剪（`MC_TASKS_PER_AGENT`），超长任务标题截断并回带 `titleTruncated`

### 修复（真机验证过的）

- **心跳时间单位混用**：generic 协议的 `reportedAt` 是**秒**（`int(time.time())`），
  控制面却拿它和 `Date.now()`（毫秒）比大小——「心跳超时纠偏」会把刚上报的 Agent
  立刻判成离线，整条微信主线在 `/list` 里永远是 offline。现按量级换算成毫秒。
- **Hermes 是用户级 systemd 单元，sidecar 却只在系统作用域查**：
  `systemctl is-active hermes-gateway.service`（不带 `--user`）返回退出码 3「没有这个单元」，
  sidecar 于是把活着的 Hermes 报成 offline。新增 `SYSTEMD_SCOPE=auto|system|user`：
  auto 先查系统作用域，遇「无此单元」自动改查 `--user`。本机已实测：修复前 offline，修复后
  `{"source":"systemd","scope":"user","state":"active"}`。
- **systemd 的 `StartLimitIntervalSec` / `StartLimitBurst` 写在 `[Service]` 段**：
  这两个键属于 `[Unit]` 段，写在 `[Service]` 里被静默忽略——「启动即失败不要无限重启」
  这道防护一直是空转。六个单元文件全部改正，`systemd-analyze verify` 现已无警告。


### 新增：Telegram 第二入口（实跑接线）

- `deploy/env/wechat-bridge-telegram.env(.example)`：Telegram 入口独立环境文件——
  与 HTTP/微信入口分开跑，白名单、审计文件、令牌互不干扰（两个适配器同时运行）
- `deploy/systemd-user/wechat-bridge-telegram.service`（用户作用域）与
  `deploy/systemd/wechat-bridge-telegram.service`（系统作用域，`User=wechat-bridge`）：
  一个进程只跑一个适配器，所以 Telegram 入口必须是独立单元；它与 HTTP 入口共用
  同一账号、同一份代码与日志目录，只换环境文件——少一个账号就少一处要维护的权限
- `deploy/wait-telegram-sender.sh`：不知道自己的 Telegram 数字 user_id 时跑它——
  给机器人发一句话，脚本自动把 ID 写进 `TELEGRAM_ALLOW_FROM`、装并起服务、
  回一条确认消息。令牌从环境文件读，换机器人只改一处
- `install.sh` 拆出 `SERVICES`（4 个 systemd 单元）与 `COMPONENTS`（3 个落盘组件）：
  之前「接下来」那行提示 `systemctl enable --now wechat-bridge-telegram`，
  而这个单元从来没被安装过——照做会得到 `Failed to connect to bus` / 单元不存在。
  自检清单现在也覆盖 Telegram 环境文件（白名单占位值、权限 600）
- docker-compose 的 Telegram 服务改用独立 env 文件，并删掉 `environment` 里的
  `TELEGRAM_BOT_TOKEN` 覆盖——compose 的 `environment` 优先级高于 `env_file`，
  留着它等于要求同一个密钥在 `deploy/.env` 里再存一份
- `logrotate/wechat-bridge` 从单文件改为 `/var/log/wechat-bridge/*.jsonl`：
  之前只轮转 `audit.jsonl`，Telegram 入口的 `telegram-audit.jsonl` 没人管

### 修复：配置装配的两类「配了却没生效」

- `validateConfig` 现在对**当前适配器的白名单为空、另一个入口却配了**的情况给警告。
  一个进程只跑一个适配器，白名单取并集不会越权（微信消息到不了 Telegram 适配器），
  但「配了另一个入口、当前入口是空的」会让服务正常启动、然后每一个真实用户都被拒——
  比启动失败更难发现
- `TELEGRAM_VALIDATE_TOKEN` / `TELEGRAM_DRAIN_BACKLOG` 拼成 `yes` / `true` / `on`
  时不再静默按默认值走（令牌错了不校验、积压消息该丢不丢），启动即报错

### 部署

- 新增 `deploy/Dockerfile.mission-control`（Node 24、非 root、fetch 健康检查）、
  `deploy/systemd/mission-control.service`、`deploy/logrotate/mission-control`、
  `deploy/env/mission-control.env.example`
- `deploy/systemd-user/`：一整套**用户作用域**单元（本机 Hermes 与 OpenClaw 都是用户单元，
  枢机跟它们同规格；`%h` 展开，EnvironmentFile 直接指向仓库里的 env 文件）
- `docker-compose.yml` 的控制面从第三方镜像改为构建本仓库代码，并加上
  `read_only` / `cap_drop: ALL` / `no-new-privileges` / 数据卷
- `install.sh` 增加控制面组件、Node 版本前提检查（`node:sqlite`）、
  `MC_API_KEY` 占位值自检、`/var/lib/mission-control` 750 权限
- `deploy/.gitignore`：`*.env` 一律忽略、`*.env.example` 例外——密钥不会因为手滑入库

### 测试

- 新增 `packages/mission-control`：**92** 项 `node:test`
- bridge 77 → **80**（`/dispatch` 打到未注册 Agent 时提示「未找到 Agent」而不是暴露 404；
  标题被控制面截断时给出提示）
- sidecar 21 → **25**（用户级单元自动发现、显式作用域、非法作用域拒绝、缺单元名）
- e2e 15 → **24** 项：新增 T15–T22 打**真控制面**——mission-control 与 sidecar 都以子进程
  运行（走真实 CLI 与环境变量解析），验证 Bearer 鉴权、心跳落库、`/dispatch` 与未注册 Agent、
  心跳超时纠偏、claim/complete 计量、**bridge 重启后 Agent 与任务都还在**、审计不含 API Key
- CI 五个 job → **六个**：新增 `mission-control`（Node 24，含 `--check` 退出码断言），
  e2e 升级到 Node 24 并改名 T1-T22；deploy job 增加 `docker compose config` 解析

## [0.3.0] - 2026-11-05

主题：**把红线从「写了」变成「验过」**——补上生产链路上真实会咬人的缺陷，并让每条红线都有可复跑的验证。

主题：**把红线从「写了」变成「验过」**——补上生产链路上真实会咬人的缺陷，并让每条红线都有可复跑的验证。

### 修复（会在生产咬人的）

- **OpenClaw 插件拿不到发送者 ID**：`before_agent_reply` 的 ctx 只有 sessionKey 一类会话字段，没有 senderId，
  原实现 `String(ctx.senderId ?? '')` 永远得到空串 → 枢机白名单终审判为陌生人 → 微信主线全部「拒绝访问」。
  改为同时挂 `message_received` 观察钩子按 sessionKey 记录发送者，并保留 prepared prompt 前缀兜底；
  解析不到时 fail-closed（桥侧拒绝）。
- **插件误劫持普通对话**：原命令识别用「行内任意位置匹配」，用户说「看看 /list 怎么用」整条消息会被枢机截走。
  改为「某一行以 `/命令词` 开头」才命中（仍支持 `[微信 · DM] user123:` 前缀与同行 `前缀: /list` 形态）。
- **审计默认关闭**：未配 `AUDIT_LOG` 时审计静默丢弃——与「全量审计」红线相悖。现默认写 `audit.jsonl`，
  显式 `AUDIT_LOG=none` 才关闭，且文件权限 0600。
- **`/tasks` 之外的 404 文案不友好**：`/status` 对不存在的 Agent 现在回「未找到 Agent：<id>」。
- **回复按字符数截断会超微信上限**：中文 1 字 3 字节，1500 字符可能是 4500 字节。改为按 UTF-8 字节截断。
- **超大请求体处理会打断连接而不给响应**：原来直接 `req.destroy()`，客户端只看到连接重置。改为先写 413 再断链。
- **未捕获的 req/res error 事件可打崩进程**：裸 TCP 写半个请求就断开的场景下现在服务存活（有回归测试）。
- **确认令牌被他人误消费**：发起人不一致的确认原来会销毁令牌。现在只拒绝、不销毁。

### 新增（红线与韧性）

- HTTP 端点 Bearer 鉴权 `BRIDGE_TOKEN`（配置后 `/openclaw`、`/message` 无令牌 401，constant-time 比较）——
  插件侧 `cardinalToken` 从此真正生效。
- 公网绑定防护：默认拒绝 `HOST=0.0.0.0` / `::`，需显式 `ALLOW_PUBLIC_BIND=1`。
- 每发送者令牌桶限流（`RATE_LIMIT_PER_MIN` / `RATE_LIMIT_BURST`，被限流也进审计）。
- 审计轮转（`AUDIT_MAX_BYTES` / `AUDIT_KEEP`）+ `deploy/logrotate/wechat-bridge`。
- Mission-Control 客户端：GET 在网络错误 / 5xx / 408 / 429 时重试（`MC_RETRY`），**POST 绝不重试**（避免重复下发任务）。
- 企业微信回调：时间窗校验挡重放（`WECOM_TIMESTAMP_WINDOW_SEC`）、XML 实体反转义、解密内容长度边界检查。
- JSON 结构化日志（journald 友好）+ `/healthz` + `/statsz` 计数快照。
- CLI：`--help` / `--version` / `--check`（只校验配置不启动）+ SIGTERM/SIGINT 优雅停机。
- Sidecar：401/403 以退出码 4 结束（配合 systemd `StartLimit` 变可见失败，而非无声刷日志）、
  退避加抖动、`--dry-run` / `--interval`、报文带 `reportedBy` 与 pid、User-Agent。
- 部署：compose 增加 healthcheck / `read_only` / `cap_drop: ALL` / `no-new-privileges` / 审计日志卷；
  Dockerfile 增加 HEALTHCHECK 与非 root；install.sh 增加启动前自检（环境文件在位、权限 600、白名单非占位值）、
  logrotate 安装与 `--uninstall`；systemd 增加 StartLimit / TimeoutStopSec / PYTHONUNBUFFERED。

### 测试

- bridge 34 → **77** 项；sidecar 14 → **21** 项；插件 11 → **22** 项；e2e 9 → **15** 项（T10–T14）。
- CI 增加 `deploy` job：`bash -n`、`install.sh --dry-run`、`systemd-analyze verify`，并对全部源码做 `node --check`。

### 兼容性

- 命令协议、回复文案格式、REST 路径均未变化（`/cost`、`/status` 仍返回 JSON，e2e 直接解析）。
- 新增环境变量全部有默认值，旧配置可直接运行；`BRIDGE_TOKEN` 未配置时行为与之前一致（无鉴权），但会打印警告。

[0.3.0]: https://github.com/bit-cook/shuji/compare/v0.2.0...v0.3.0
[0.4.0]: https://github.com/bit-cook/shuji/compare/v0.3.0...v0.4.0
