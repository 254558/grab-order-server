# 抢单调度台（grab-order-server）

「抢单 + 15 分钟超时取消」的演示后端：**多人同时抢同一单，只有一个人能成功**；
抢到后 15 分钟内没完成配送，占用自动取消、订单回到待抢池。

纯 Node.js 实现，**零 npm 依赖**（`node:http` + Node 22.5+ 内置的 `node:sqlite`），
克隆即跑，不需要 `npm install`。

页面特效复刻自 [TransMobile（随译）](../../1f8c448e-b9a2-4c8a-bea1-9bdae894a87b/TransMobile)：
黑底 + 点阵字体 + CRT 老电视质感（扫描线 / 暗角 / 辉光 / 乱码解码 / 字符波纹 / 像素星屑）。

## 快速开始

```bash
node server.js        # 或 npm start
```

打开 <http://127.0.0.1:8791/> 就是调度台演示页。首次启动自动建库，种子数据故意做到最小：
**3 个骑手、2 张待抢单、0 条历史流水** —— 点一次「模拟 3 人同时抢」，
3 个人同时扑向这 2 张单：DD-1001 被 2 个人抢（1 赢 1 输），DD-1002 只有 1 个人抢（直接赢）。
终端里出现 2 条 `grabbed` + 1 条 `race_fail`：**每张单都只有一个主人**，不会有两个人抢到同一单。
点「重置」可以反复看。

本地默认用 SQLite（零依赖）；设置 `DATABASE_URL` 则自动切到 Postgres（见下节「部署到 Vercel」）。

可用环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8791` | 监听端口（127.0.0.1） |
| `GRAB_TTL_MS` | `900000`（15 分钟） | 抢单占用时长 |
| `OCCUPY_TIMEOUT_POLICY` | `release` | 占用超时后：`release` 回池 / `cancel` 订单作废 |
| `UNCLAIMED_TTL_MS` | `0`（关闭） | 进池后多久没人抢自动取消；设 `900000` 即 15 分钟 |
| `SWEEP_MS` | `1000` | 本地超时扫描间隔 |
| `DATA_DIR` | `./data` | SQLite 存放目录 |
| `DATABASE_URL` | 空 | 设置后走 Postgres，忽略 `DATA_DIR` |

## 部署到 Vercel

线上地址：<https://grab-order-server.vercel.app>

```bash
npx vercel@latest integration add neon --name grab-dispatch-db   # 建 Neon Postgres 并自动注入环境变量
npx vercel@latest --prod                                        # 部署
```

架构与本地一致，只有三处 serverless 适配：

| 本地 | Vercel | 原因 |
| --- | --- | --- |
| `node:sqlite` 文件库 | Neon Postgres（`@neondatabase/serverless` HTTP 驱动） | 函数文件系统只读且不持久 |
| `server.js` 的 1s `setInterval` 扫描 | 每个 API 请求先跑一次 `sweepExpired()`（`lib/routes.js` `handleApi` 入口） | 无常驻进程；页面 1 秒轮询 `/api/state`，等效每秒扫一轮 |
| 静态文件由 `server.js` 读盘 + 缓存 | `public/` 交给 Vercel CDN | 省一次函数调用，字体走 CDN |

入口是 `api/[...path].js`（catch-all）。**不要**用 `vercel.json` 的 `rewrites` 把 `/api/(.*)` 指到 `/api/index`：rewrite 会把 `req.url` 改成 `/api/index`，`/api/orders/:id/grab` 这类路由会全部失效。

数据层切换在 `lib/store.js`：两边都是**动态 import**，因为 `db.js` 模块顶层会 `mkdirSync('./data')`，Vercel 只读文件系统下静态 import 会让冷启动直接崩。

**连接健壮性**：Vercel 函数到 Neon 的 HTTPS 偶发在 TLS 握手阶段被重置（`ECONNRESET` / `TypeError: fetch failed`），
Neon 侧状态页无故障时也会出现，属边缘网络抖动。`lib/db-pg.js` 的 `runQuery()` 因此做了两级兜底：
同一端点重试一次 → 换非池化端点（`DATABASE_URL_UNPOOLED`，直连计算节点而非池化代理）再重试。
只对「连不上」类错误重试，SQL 逻辑错误立即抛出；池化与非池化同时不可用才会真的失败。

Postgres 版与 SQLite 版保持同样的原子语义：抢单是 `UPDATE … WHERE id=$1 AND status='pending' RETURNING id`，谁 RETURNING 到行谁抢到（Postgres 行锁串行化并发），其余 0 行 → `ORDER_TAKEN`。种子数据在每个冷启动跑一次 `ready()`，用显式 id + `ON CONFLICT DO NOTHING` + `setval` 校准序列，并发冷启动也不会写重。


## 抢单怎么保证只有一人成功

核心是 `db.js` 里这条**带状态守卫的原子 UPDATE**：

```sql
UPDATE orders SET status='taken', rider_id=?, taken_at=?, expires_at=?
WHERE id=? AND status='pending'
```

- 单条 UPDATE 在 SQLite 里天然原子；外层再包 `BEGIN IMMEDIATE` 写锁。
- 并发请求到达时，**谁先把 `pending` 改掉，谁的 `changes() == 1`**，即抢到；
  其余请求 `changes() == 0`，返回 `{ok:false, code:'ORDER_TAKEN'}`，并写入 `grab_events` 流水。
- 该守卫不依赖进程内锁，多个 Node 进程开同一个库文件也成立（SQLite 文件级写锁兜底）。

超时语义同样是一条带守卫的 UPDATE（`status='taken' AND expires_at <= now`），
每秒由后台扫描执行一次。

### 「15 分钟超时取消」的两种读法

这句话本身有歧义，两种语义本项目都支持，用环境变量切换：

| 语义 | 触发条件 | 结果 | 开关 | 默认 |
| --- | --- | --- | --- | --- |
| **占用超时释放** | 抢到后 15 分钟未完成 | 释放骑手、订单回待抢池、`timeout_count+1` | `OCCUPY_TIMEOUT_POLICY=release` | ✅ |
| **占用超时作废** | 抢到后 15 分钟未完成 | 订单直接 `cancelled` | `OCCUPY_TIMEOUT_POLICY=cancel` | |
| **无人抢超时取消** | 进池 15 分钟没人抢 | 订单 `cancelled`，记 `expired` 流水 | `UNCLAIMED_TTL_MS=900000` | 关闭（`0`） |

默认选「释放回池」的理由：抢单本质是一次**占位租约**，没有 TTL 就会出现「抢到的人永久锁死订单」的死锁，
所以并发抢单的配套约束通常是租约到期释放，而不是整单作废。
若题目指的是「没人抢的订单自动取消」，设 `UNCLAIMED_TTL_MS=900000` 即可；
`UNCLAIMED_TTL_MS` 默认关闭是为了让演示页的待抢池不会随时间被清空。

三种语义都实测过（本地分别用 `OCCUPY_TIMEOUT_POLICY=cancel`、`UNCLAIMED_TTL_MS=3000` 起三个实例）：
release → `pending` + `timeout_count=1`；cancel → `cancelled`；无人抢 → 3 秒后 `cancelled` 且流水为 `expired`。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 轮询快照：订单 + 骑手 + 最近 14 条流水 + 服务器时间 |
| POST | `/api/orders` | 建单进池 `{title, amountYuan, ttlMs?}`；ttlMs 是**该单**的占用时长（抢下后生效，缺省用全局 15 分钟） |
| POST | `/api/orders/:id/grab` | **抢单** `{riderId, ttlMs?}`；成功 `{ok:true, order}`，失败 `{ok:false, code:'ORDER_TAKEN'|…}`；ttlMs 可临时覆盖该单占用时长 |
| POST | `/api/orders/:id/deliver` | 完成配送 `{riderId}`，仅占用者本人 |
| POST | `/api/orders/:id/cancel` | 手动取消（pending / taken 均可） |
| POST | `/api/race` | 并发演示 `{n=8, orderId?}`：对同一单**真实同时**发 n 个 HTTP 抢单 |
| POST | `/api/reset` | 清空三张表、重新写入种子数据 |

curl 试一遍（3 个骑手抢 2 张种子单）：

```bash
# 3 人同时抢 2 单，结果必然 2 成功 / 1 失败，每单各 1 个赢家
curl -sX POST localhost:8791/api/race -H 'content-type: application/json' -d '{}'

# 只让 3 个人抢其中一张单：结果必然 1 成功 / 2 失败
curl -sX POST localhost:8791/api/race -H 'content-type: application/json' -d '{"orderId":1}'

# 或者用命令行真并发（-P3 = 3 个进程同时发；先重置再跑）
curl -sX POST localhost:8791/api/reset -H 'content-type: application/json' -d '{}'
ID=$(curl -s localhost:8791/api/state | jq '.orders[] | select(.status=="pending") | .id' | head -1)
seq 3 | xargs -P3 -I{} curl -sX POST localhost:8791/api/orders/$ID/grab \
  -H 'content-type: application/json' -d '{"riderId":{}}'
```

想看超时取消：页面「建单」按钮建一张 20 秒占用的测试单，抢掉后什么都不做，
20 秒后它会自己回到待抢池，流水里多一条 `timeout`。

## 验收测试

```bash
node scripts/race-test.mjs                        # 本地 20 路并发
node scripts/race-test.mjs https://grab-order-server.vercel.app 30   # 线上 30 路
```

脚本会自动建一张 3 秒占用的测试单，然后：

1. 同时发起 N 个抢单请求，断言**恰好 1 个成功**、其余全部 `ORDER_TAKEN`
2. 断言数据库里订单为 `taken`、占用者是唯一胜者、记录了 `expires_at`
3. 等占用到期，断言订单自动回到 `pending`、`timeout_count + 1`、骑手已释放

全部通过退出码 0，任一断言失败退出码 1（可直接接 CI）。实测：本地 20 路 13ms 全通过；
线上 30 路 1045ms 全通过。

## 数据库

SQLite 文件在 `data/grab.db`（WAL 模式），三张表：

```
riders       骑手（种子 3 人：老周 / 阿蓝 / 小郭）
orders       订单：status ∈ pending / taken / delivered / cancelled
             占用字段 taken_at / expires_at，超时次数 timeout_count
grab_events  抢单流水：grabbed / race_fail / timeout / delivered / cancelled / created / expired
             detail 是排障用的结构化日志（请求 id / 状态码 / 影响行数 / DB 耗时 / 总耗时）：
               req=3fd61408 rider=2/阿蓝 order=DD-1002 op=grab status=200 rows=1 ttl=900s db=5.5ms total=10.0ms
               req=f2c463e7 rider=3/小郭 order=DD-1001 op=grab status=409 code=ORDER_TAKEN rows=0 state=taken db=3.8ms total=11.7ms
               job=sweep order=DD-1003 op=release rows=1 expired_ago=927ms
```

直接用 sqlite3 看：

```bash
sqlite3 data/grab.db 'SELECT code, status, rider_id, timeout_count FROM orders;'
sqlite3 data/grab.db 'SELECT * FROM grab_events ORDER BY id DESC LIMIT 10;'
npm run reset   # 或页面上点「重置」，恢复种子数据
```

## 页面特效对照（来自 TransMobile）

| TransMobile 特效 | 原实现 | 本项目位置 |
| --- | --- | --- |
| 扫描线（300 线上滚 + 明暗抖动） | `Views/Components.swift` `TVScanlines` | `style.css` `.scanlines` / `.flicker` |
| 暗角 | `CRTVignette` | `style.css` `.vignette` |
| 文字磷光辉光（25% 不透明模糊层） | `CRTTextEffect` | `style.css` `.glow` |
| 乱码解码（逐字 2 帧 33ms / 洗牌 12 步 35ms） | `Views/SearchView.swift` `ScrambleText` | `app.js` `scrambleTo()` |
| 字符波纹（380pt/s 360° 扩散） | `SearchView.swift` `useASCIIShift` 移植 | `app.js` `ripple()`（抢到时触发） |
| 像素星屑（6 颗） | `Components.swift` `CopiedSparkles` | `app.js` `sparkles()` |
| 星形光标 | `Views/TerminalInput.swift` | `index.html` `#star` |
| 加载省略号 | `Components.swift` `DotMatrixLoader` | `style.css` `#load`（已升级：见下行） |
| 弯曲点阵矩阵（5×5 曲面） | 借鉴 Curved Matrix — 5×5 Procedural AI Loaders（桶形畸变 + 超椭圆圆角瓦片 + 逐行错切，ImageData 逐帧） | 两处：工具栏 busy 加载器（26px，searching/加速环绕）；占用倒计时前的迷你矩阵（14px，**generating 全格行扫描波**，相位按单号错开） |
| 减弱动态效果 | `reduceMotion` | `app.js` 响应 `prefers-reduced-motion` |

配色取自 `Theme.swift`：黑底白字、光标绿 `#66FF88`、紫 `#D8B4FE`（占用中）、
琥珀 `#FFC107`（倒计时/星屑）、鱿鱼红 `#FF2B2B`（失败/离线）、浅蓝 `#9CDCFE`（金额）。
乱码字符池也照抄：ASCII 用 `A-Z`，汉字用「的一是不了在人有我这中来到上大为和个」，
空格和标点保持原位，宽度不跳。

## 字体与图标

- [Fusion Pixel 12px Monospaced zh_hans](https://github.com/TakWolf/fusion-pixel-font)（OFL 许可，见上游仓库）
- [PxPlus IBM VGA 8x16](https://int10h.org/oldschool-pc-fonts/)（作者 VileR，CC BY-SA 4.0，见 `public/fonts/LICENSE-PxPlus_IBM_VGA_8x16.txt`）
- [Pixelarticons](https://pixelarticons.com)（MIT 许可）：建单 / 重置两个 SVG 内联进页面（`index.html` 的 `<symbol>` 精灵），`fill=currentColor` 随文字变色，`crispEdges` 保住像素棱角 —— 与随译 `PixelIcon` 组件的「最近邻放大保锐利」同一思路。竞速按钮图标同样内联在同一精灵表里

两份 TTF 从 TransMobile 项目复制而来；英文走 IBM VGA、中文回退 Fusion Pixel，与随译一致。

## 文件结构

```
grab-order-server/
  server.js        本地入口：HTTP 服务 + 静态资源 + 每秒超时扫描
  api/[...path].js Vercel serverless 入口（catch-all /api/*）
  lib/
    routes.js      路由表 + API 分发（本地与 serverless 共用；惰性超时扫描在这里）
    store.js       数据层切换（按 DATABASE_URL 选 Postgres / SQLite，均动态 import）
    db-pg.js       Postgres 实现（Neon）
  db.js            本地 SQLite 实现（node:sqlite，零依赖）
  public/
    index.html     调度台页面骨架 + pixelarticons 内联精灵
    style.css      CRT 玻璃层（扫描线 / 暗角）+ 配色 + 布局
    app.js         轮询渲染 + 乱码引擎 + 波纹 + 星屑 + 5×5 曲面矩阵
    fonts/         两套点阵字体（含 PxPlus 许可文件）
  data/            grab.db（本地模式首次启动生成，含种子数据，已 .vercelignore）
  vercel.json      仅保留 schema
```
