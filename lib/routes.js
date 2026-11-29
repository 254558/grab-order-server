// routes.js — 路由表 + API 分发（本地 node:http 与 Vercel serverless 共用）
//
// 惰性超时扫描：serverless 没有常驻 setInterval，每次 API 请求先清一遍到期占用；
// 演示页每 1 秒轮询 /api/state，等效于每秒扫一轮。本地 server.js 另有定时扫描，
// sweepExpired 幂等，两者不冲突。

import * as store from './store.js';

/* ------------------------- 控制台日志（绿屏终端风） ------------------------- */

export const dim = (s) => `\x1b[90m${s}\x1b[0m`;
export const green = (s) => `\x1b[32m${s}\x1b[0m`;
export const amber = (s) => `\x1b[33m${s}\x1b[0m`;
export const red = (s) => `\x1b[31m${s}\x1b[0m`;
export const magenta = (s) => `\x1b[35m${s}\x1b[0m`;
export const cyan = (s) => `\x1b[36m${s}\x1b[0m`;

export function log(tag, msg, paint = dim) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`${paint('✦')} ${dim(ts)} ${paint(`[${tag}]`)} ${msg}`);
}

export const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/* ------------------------------- HTTP 基础件 ------------------------------- */

export function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n';
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(payload);
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(httpError(413, 'body 太大了')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

/* --------------------------------- 路由 --------------------------------- */

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const regex = new RegExp('^' + pattern.replace(/:[a-zA-Z]+/g, (s) => { keys.push(s.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, regex, keys, handler });
}

route('GET', '/api/state', async () => store.snapshot());

route('POST', '/api/orders', async ({ body }) => {
  const order = await store.createOrder(body);
  log('create', `${order.code} 进入待抢池（${order.title}）`, cyan);
  return { ok: true, order };
});

route('POST', '/api/orders/:id/grab', async ({ params, body }) => {
  const out = await store.grabOrder(params.id, body.riderId, body.ttlMs);
  if (out.ok) {
    log('grab', `${out.order.code} ← ${out.order.rider_name} 抢到，占用 ${mmss(Date.parse(out.order.expires_at) - Date.now())}`, green);
  } else {
    const who = (await store.getRider(body.riderId))?.name ?? `rider ${body.riderId ?? '?'}`;
    log('grab', `${who} 抢 ${(await store.getOrder(params.id))?.code ?? params.id} 失败：${store.FAIL_TEXT[out.code] ?? out.code}`, red);
  }
  return out;
});

route('POST', '/api/orders/:id/deliver', async ({ params, body }) => {
  const out = await store.deliverOrder(params.id, body.riderId);
  log('deliver', `${out.order.code} ${out.order.rider_name} 配送完成 ✓`, green);
  return out;
});

route('POST', '/api/orders/:id/cancel', async ({ params }) => {
  const out = await store.cancelOrder(params.id);
  log('cancel', `${out.order.code} 已取消`, amber);
  return out;
});

/** 并发演示：n 个骑手同时发起抢单
 *  - 不传 orderId：n 个骑手均摊到所有待抢单上（6 人 / 3 单 = 每单 2 人抢）
 *  - 传 orderId ：n 个骑手全扑这一张单
 *  无论哪种，每张单必然只有 1 个 ok:true。 */
route('POST', '/api/race', async ({ body, req }) => {
  const pending = body.orderId
    ? [await store.getOrder(Number(body.orderId))]
    : (await store.listOrders()).filter((o) => o.status === 'pending');
  if (!pending.length || pending.some((o) => !o)) {
    throw httpError(409, '没有可抢的待抢订单，先 POST /api/orders 建一单');
  }
  const notPending = pending.find((o) => o.status !== 'pending');
  if (notPending) throw httpError(409, `${notPending.code} 不在待抢状态（${notPending.status}）`);

  const riders = await store.listRiders();
  const n = Math.min(20, Math.max(2, Math.round(Number(body.n ?? riders.length))));

  // 本地打到 127.0.0.1，Vercel 上通过请求头还原自己的公网地址
  const proto = req.headers['x-forwarded-proto'] ?? 'http';
  const host = req.headers.host ?? `127.0.0.1:${process.env.PORT || 8791}`;
  const base = `${proto}://${host}`;

  // 第 i 个骑手 → 第 i%订单数 张单：每张单被 n/订单数 个人同时抢
  const plan = Array.from({ length: n }, (_, i) => ({
    rider: riders[i % riders.length],
    target: pending[i % pending.length],
  }));
  const raw = await Promise.all(plan.map(({ rider, target }) =>
    fetch(`${base}/api/orders/${target.id}/grab`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riderId: rider.id }),
    }).then((r) => r.json())));

  const results = raw.map((j, i) => ({
    rider: plan[i].rider.name,
    order: plan[i].target.code,
    ok: !!j.ok,
    code: j.ok ? 'OK' : (j.code ?? 'ERR'),
  }));
  const summary = {
    ok: results.filter((r) => r.ok).length,
    fail: results.filter((r) => !r.ok).length,
  };
  const codes = pending.map((o) => o.code).join('/');
  log('race', `${codes} ×${n} 人同时抢 → ${summary.ok} 抢到 / ${summary.fail} 失败`, magenta);
  return {
    ok: true,
    n,
    orders: pending.map((o) => ({ id: o.id, code: o.code })),
    results,
    summary,
  };
});

route('POST', '/api/reset', async () => {
  await store.resetDemo();
  log('reset', '演示数据已重置', cyan);
  return { ok: true };
});

/* ------------------------------ API 分发入口 ------------------------------ */

export async function handleApi(req, res) {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    if (!pathname.startsWith('/api/')) return send(res, 404, 'not found');
    await store.sweepExpired().catch(() => {}); // 惰性超时扫描（见文件头注释）
    const m = routes.find((r) => r.method === req.method && r.regex.test(pathname));
    if (!m) throw httpError(404, `no route: ${req.method} ${pathname}`);
    const params = {};
    const match = m.regex.exec(pathname);
    m.keys.forEach((k, i) => { params[k] = match[i + 1]; });
    const body = req.method === 'POST' ? await readJson(req) : {};
    const out = await m.handler({ params, body, req });
    return send(res, 200, out);
  } catch (e) {
    const status = e.status ?? 500;
    if (status >= 500) console.error(e);
    return send(res, status, { error: e.message ?? 'internal error' });
  }
}
