// server.js — 本地开发入口：node:http + 静态资源 + 1s 超时扫描定时器
// （Vercel 部署见 api/index.js + vercel.json；路由与业务在 lib/routes.js）
//
// 跑起来：node server.js            → http://127.0.0.1:8791（演示页 + API）
// 可用环境变量：PORT、GRAB_TTL_MS（默认占用时长，15 分钟）、DATA_DIR、DATABASE_URL（切 Postgres）

import http from 'node:http';
import { readFileSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi, send, log, mmss, cyan, amber } from './lib/routes.js';
import * as store from './lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8791);
const SWEEP_MS = Number(process.env.SWEEP_MS || 1000);

/* ------------------------------- 静态资源 ------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};
const staticCache = new Map(); // 路径 -> {buf, mtimeMs}（字体有几 MB，避免每次读盘；按 mtime 失效，改文件即生效）

function serveStatic(res, pathname) {
  let p = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
  if (!existsSync(file) || !statSync(file).isFile()) return send(res, 404, 'not found');
  const mtimeMs = statSync(file).mtimeMs;
  let hit = staticCache.get(file);
  if (!hit || hit.mtimeMs !== mtimeMs) {
    hit = { buf: readFileSync(file), mtimeMs };
    staticCache.set(file, hit);
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
  res.end(hit.buf);
}

/* --------------------------------- 服务 --------------------------------- */

const server = http.createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res);
    if (req.method === 'GET') return serveStatic(res, pathname);
    return send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    const status = e.status ?? 500;
    if (status >= 500) console.error(e);
    return send(res, status, { error: e.message ?? 'internal error' });
  }
});

/* ------------------------------ 启动 + 超时扫描 ------------------------------ */

store.seedIfEmpty().catch((e) => console.error('seed error:', e));

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  log('boot', '抢单调度台就绪', cyan);
  log('boot', `演示页  http://127.0.0.1:${PORT}/`, cyan);
  log('boot', `占用时长 ${mmss(store.DEFAULT_TTL_MS)}（GRAB_TTL_MS 可改）· 超时扫描每 ${SWEEP_MS}ms 一轮`, cyan);
  log('boot', process.env.DATABASE_URL
    ? `数据库 Postgres（DATABASE_URL 已设置）`
    : '数据库 data/grab.db（WAL）· 种子：6 骑手 / 3 订单', cyan);
  console.log('');
});

// 每 1 秒扫一遍到期订单：
//   占用到期 → release（回池，默认）或 cancel（作废），由 OCCUPY_TIMEOUT_POLICY 决定
//   无人抢到期 → 订单作废（UNCLAIMED_TTL_MS > 0 时生效）
// （Vercel serverless 无定时器，由 routes.js 的每请求惰性扫描替代）
setInterval(() => {
  store.sweepExpired().then(({ occupied = [], unclaimed = [] }) => {
    for (const o of occupied) {
      log('timeout', o.kind === 'cancelled'
        ? `${o.code} 占用超时未完成 → 订单取消`
        : `${o.code} 占用超时未完成 → 释放占用，回到待抢池`, amber);
    }
    for (const o of unclaimed) log('expired', `${o.code} 超时无人抢单 → 订单自动取消`, amber);
  }).catch(() => {});
}, SWEEP_MS);

process.on('SIGINT', () => {
  server.close();
  store.close();
  process.exit(0);
});
