// db.js — 数据层（Node 内置 node:sqlite，零 npm 依赖）
//
// 「多人同时抢同一单只能一人成功」的核心是一条带状态守卫的原子 UPDATE：
//     UPDATE orders SET status='taken', ... WHERE id = ? AND status = 'pending'
// 单条语句在 SQLite 里天然原子，外面再包 BEGIN IMMEDIATE 拿写锁：谁先把 pending
// 改成 taken，谁的 changes() = 1；其余并发请求 changes() = 0，必然返回 ORDER_TAKEN。
// 同库多进程场景下这条守卫依然成立（SQLite 文件级写锁兜底）。
//
// 超时取消：订单被抢后记录 expires_at（默认 15 分钟），server.js 每 1 秒调一次
// sweepExpired()，到期的占用被取消、骑手释放、订单回到待抢池（timeout_count + 1）。

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
mkdirSync(DATA_DIR, { recursive: true });

/** 抢单占用时长，默认 15 分钟；设 GRAB_TTL_MS 环境变量可调短，方便演示 */
export const DEFAULT_TTL_MS = Number(process.env.GRAB_TTL_MS || 15 * 60 * 1000);
const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 60 * 60 * 1000;

/** 占用超时后怎么办：release（回池，默认）/ cancel（订单作废） */
export const OCCUPY_TIMEOUT_POLICY = process.env.OCCUPY_TIMEOUT_POLICY === 'cancel' ? 'cancel' : 'release';

/** 进池后多久没人抢就自动取消（毫秒）；0 = 关闭（默认） */
export const UNCLAIMED_TTL_MS = Math.max(0, Number(process.env.UNCLAIMED_TTL_MS || 0));

export const db = new DatabaseSync(path.join(DATA_DIR, 'grab.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS riders (
  id   INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS orders (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  code          TEXT    NOT NULL UNIQUE,             -- 展示单号 DD-1001
  title         TEXT    NOT NULL,                    -- 「取货地 → 送货地」
  amount_cents  INTEGER NOT NULL,                    -- 配送费（分）
  status        TEXT    NOT NULL DEFAULT 'pending',  -- pending / taken / delivered / cancelled
  rider_id      INTEGER REFERENCES riders(id),
  ttl_ms        INTEGER,                             -- 该单的占用时长；NULL → 用 GRAB_TTL_MS
  taken_at      TEXT,                                -- 抢单时间（ISO）
  expires_at    TEXT,                                -- 占用到期时间（ISO），到期未完成 → 超时取消
  timeout_count INTEGER NOT NULL DEFAULT 0,          -- 被超时释放过的次数
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS grab_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES orders(id),
  rider_id   INTEGER,
  result     TEXT NOT NULL, -- grabbed / race_fail / timeout / delivered / cancelled / created
  detail     TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status  ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_expires ON orders(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_events_order   ON grab_events(order_id);
`);

/* ------------------------------ 小工具 ------------------------------ */

const nowIso = () => new Date().toISOString();

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** 同步事务：node:sqlite 没有 helper，手动 BEGIN IMMEDIATE / COMMIT / ROLLBACK */
function withTxn(fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const out = fn();
    db.exec('COMMIT;');
    return out;
  } catch (e) {
    db.exec('ROLLBACK;');
    throw e;
  }
}

function clampTtl(ms) {
  const v = Math.round(Number(ms));
  if (!Number.isFinite(v)) return DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, v));
}

/** 占用时长的人类说法：≥1 分钟说「X 分钟」，否则说「X 秒」 */
function ttlLabel(ms) {
  return ms >= 60000 ? `${Math.round(ms / 60000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
}

/** 抢单失败原因（给控制台日志用） */
export const FAIL_TEXT = {
  ORDER_TAKEN: '已被别人抢走',
  ORDER_DELIVERED: '订单已完成',
  ORDER_CANCELLED: '订单已取消',
  ORDER_NOT_FOUND: '订单不存在',
  ORDER_STATE: '当前状态不可抢',
};

/* --------------------------- 预编译语句 --------------------------- */

const stmts = {
  riderById: db.prepare('SELECT * FROM riders WHERE id = ?'),
  orderById: db.prepare('SELECT * FROM orders WHERE id = ?'),
  orderFull: db.prepare(`
    SELECT o.*, r.name AS rider_name
      FROM orders o LEFT JOIN riders r ON r.id = o.rider_id
     WHERE o.id = ?`),
  ordersFull: db.prepare(`
    SELECT o.*, r.name AS rider_name
      FROM orders o LEFT JOIN riders r ON r.id = o.rider_id
     ORDER BY o.id`),
  grabGuard: db.prepare(`
    UPDATE orders
       SET status = 'taken', rider_id = ?, taken_at = ?, expires_at = ?
     WHERE id = ? AND status = 'pending'`),
  release: db.prepare(`
    UPDATE orders
       SET status = 'pending', rider_id = NULL, taken_at = NULL, expires_at = NULL,
           timeout_count = timeout_count + 1
     WHERE id = ? AND status = 'taken'`),
  deliver: db.prepare(`UPDATE orders SET status = 'delivered', expires_at = NULL WHERE id = ?`),
  cancel: db.prepare(`
    UPDATE orders
       SET status = 'cancelled', rider_id = NULL, taken_at = NULL, expires_at = NULL
     WHERE id = ? AND status IN ('pending', 'taken')`),
  expired: db.prepare(`SELECT id, rider_id, code FROM orders WHERE status = 'taken' AND expires_at <= ?`),
  // 占用超时策略 = cancel 时用：占用单据直接作废
  cancelExpired: db.prepare(`
    UPDATE orders
       SET status = 'cancelled', rider_id = NULL, taken_at = NULL, expires_at = NULL,
           timeout_count = timeout_count + 1
     WHERE id = ? AND status = 'taken'`),
  // 无人抢超时取消：进池超过 UNCLAIMED_TTL_MS 仍没人抢 → 作废
  unclaimed: db.prepare(`
    SELECT id, code FROM orders
     WHERE status = 'pending' AND created_at <= ?`),
  expireUnclaimed: db.prepare(`
    UPDATE orders SET status = 'cancelled'
     WHERE id = ? AND status = 'pending'`),
  codeSet: db.prepare('UPDATE orders SET code = ? WHERE id = ?'),
  eventAdd: db.prepare(`
    INSERT INTO grab_events (order_id, rider_id, result, detail, created_at)
    VALUES (?, ?, ?, ?, ?)`),
  eventsRecent: db.prepare(`
    SELECT e.*, r.name AS rider_name, o.code AS order_code
      FROM grab_events e
      LEFT JOIN riders r ON r.id = e.rider_id
      LEFT JOIN orders o ON o.id = e.order_id
     ORDER BY e.id DESC LIMIT ?`),
};

function logEvent(orderId, riderId, result, detail, at = nowIso()) {
  stmts.eventAdd.run(orderId, riderId ?? null, result, detail ?? null, at);
}

/* --------------------------- 种子数据 --------------------------- */

function seedData() {
  const riderNames = ['老周', '阿蓝', '小郭', '大山', 'Kiki'];
  const riderIds = {};
  const insRider = db.prepare('INSERT INTO riders (name) VALUES (?)');
  for (const name of riderNames) {
    riderIds[name] = Number(insRider.run(name).lastInsertRowid);
  }

  const t = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  const insOrder = db.prepare(`
    INSERT INTO orders (code, title, amount_cents, status, ttl_ms, rider_id, taken_at, expires_at, created_at)
    VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?)`);

  // [title, 配送费(分), status, 占用时长ms(或 null=默认15分钟), rider, takenAt(minAgo), expiresAt(minAgo 或 null), createdAt(minAgo)]
  const rows = [
    ['蓝瓶咖啡·三里屯太古里 → 幸福村中路 3 号院', 650,  'delivered', null, '老周', 46, null, 50],
    ['医院代取报告·协和 → 望京西园四区',          1200, 'cancelled', null, null,  122, null, 125],
    ['UPS 文件急送·国贸 → 上地产业园',            1800, 'pending',   null, null,  null, null, 30],
    ['深夜泡面补给·711 望京店 → 澳洲康都',        500,  'pending',   null, null,  null, null, 22],
    ['生鲜急送·盒马酒仙桥 → 将台路甲 2 号',       850,  'pending',   null, null,  null, null, 15],
    ['蛋糕定时达·朝阳大悦城 → 石佛营东里',        1000, 'pending',   null, null,  null, null, 9],
    ['合同加急·金融街 → 中关村软件园',            2200, 'pending',   null, null,  null, null, 4],
    ['(演示) 这单抢到后 3 秒就超时释放',           100, 'taken',     3000, '大山', 0.2, -0.05, 0.3],
  ];
  for (const [title, cents, status, ttl, rider, takenMin, expMin, createdMin] of rows) {
    const ins = insOrder.run(
      title, cents, status, ttl,
      rider ? riderIds[rider] : null,
      takenMin == null ? null : t(takenMin),
      expMin == null ? null : t(expMin),
      t(createdMin),
    );
    const id = Number(ins.lastInsertRowid);
    stmts.codeSet.run(`DD-${1000 + id}`, id);
  }

  // 历史流水，让 grab_events 一打开就有数据
  logEvent(1, riderIds['老周'], 'grabbed',  '老周 抢单成功，占用 15:00', t(46));
  logEvent(1, riderIds['老周'], 'delivered', '配送完成', t(31));
  logEvent(2, riderIds['阿蓝'], 'grabbed',  '阿蓝 抢单成功，占用 15:00', t(122));
  logEvent(2, riderIds['阿蓝'], 'cancelled', '订单取消，骑手释放', t(110));
  logEvent(3, riderIds['小郭'], 'race_fail', '小郭 抢单失败：已被别人抢走', t(28));
}

export function seedIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
  if (count > 0) return false;
  withTxn(seedData);
  return true;
}

/** 清空三张表并重新生成演示数据（页面「重置」按钮 / npm run reset） */
export function resetDemo() {
  withTxn(() => {
    db.exec('DELETE FROM grab_events; DELETE FROM orders; DELETE FROM riders;');
    seedData();
  });
}

/* ----------------------------- 对外操作 ----------------------------- */

/** 原子抢单：只有把 pending 改成 taken 的那个请求拿到 ok:true */
export function grabOrder(orderId, riderId, ttlMs) {
  const id = Number(orderId);
  if (!Number.isInteger(id)) throw httpError(400, 'orderId 必须是整数');
  const rider = stmts.riderById.get(Number(riderId));
  if (!rider) throw httpError(400, `骑手不存在: riderId=${riderId}`);

  return withTxn(() => {
    const cur = stmts.orderById.get(id);
    if (!cur) throw httpError(404, '订单不存在');
    // 占用时长：本次请求可临时覆盖 → 该单建单时定的 ttl_ms → 全局 GRAB_TTL_MS（15 分钟）
    const ttl = clampTtl(ttlMs ?? cur.ttl_ms ?? DEFAULT_TTL_MS);
    const now = nowIso();
    const upd = stmts.grabGuard.run(riderId, now, new Date(Date.now() + ttl).toISOString(), id);
    if (upd.changes === 1) {
      logEvent(id, rider.id, 'grabbed', `${rider.name} 抢单成功，占用 ${ttlLabel(ttl)}`);
      return { ok: true, order: stmts.orderFull.get(id) };
    }
    // 没抢到：重读订单状态再分类（不能用抢单前的 cur，那时读到的是 pending，
    // 会被误判成 ORDER_STATE；并发真相是「被别人抢先改成了 taken」）
    const after = stmts.orderById.get(id);
    let code = 'ORDER_NOT_FOUND';
    if (after) {
      code = after.status === 'taken' ? 'ORDER_TAKEN'
        : after.status === 'pending' ? 'ORDER_STATE'
        : 'ORDER_' + after.status.toUpperCase();
      logEvent(id, rider.id, 'race_fail', `${rider.name} 抢单失败：${FAIL_TEXT[code]}`);
    }
    return { ok: false, code, order: after ?? null };
  });
}

/** 超时扫描，两种语义都支持，靠环境变量选择：
 *
 *  1) 占用超时（抢到后 15 分钟没完成）—— OCCUPY_TIMEOUT_POLICY
 *     release（默认）：释放骑手、订单回待抢池、timeout_count+1
 *     cancel        ：订单直接作废（status=cancelled）
 *  2) 无人抢超时（进池 15 分钟没人抢）—— UNCLAIMED_TTL_MS（毫秒，默认 0 = 关闭）
 *     开启后：订单自动作废（status=cancelled），记 expired 流水
 *
 *  返回 { occupied: [{code, kind}], unclaimed: [{code}] }，供调用方打日志。 */
export function sweepExpired() {
  return withTxn(() => {
    const occupied = stmts.expired.all(nowIso()).map((o) => {
      if (OCCUPY_TIMEOUT_POLICY === 'cancel') {
        stmts.cancelExpired.run(o.id);
        logEvent(o.id, o.rider_id, 'timeout', `${o.code} 占用超时未完成，订单取消`);
        return { code: o.code, kind: 'cancelled' };
      }
      stmts.release.run(o.id);
      logEvent(o.id, o.rider_id, 'timeout', `${o.code} 占用超时未完成，释放占用、回到待抢池`);
      return { code: o.code, kind: 'released' };
    });

    const unclaimed = [];
    if (UNCLAIMED_TTL_MS > 0) {
      const cutoff = new Date(Date.now() - UNCLAIMED_TTL_MS).toISOString();
      for (const o of stmts.unclaimed.all(cutoff)) {
        stmts.expireUnclaimed.run(o.id);
        logEvent(o.id, null, 'expired', `${o.code} 超时无人抢单，订单自动取消`);
        unclaimed.push({ code: o.code });
      }
    }

    return { occupied, unclaimed };
  });
}

/** 完成配送：只有占用该单的骑手本人可以 */
export function deliverOrder(orderId, riderId) {
  const id = Number(orderId);
  const rider = stmts.riderById.get(Number(riderId));
  if (!rider) throw httpError(400, `骑手不存在: riderId=${riderId}`);
  return withTxn(() => {
    const cur = stmts.orderById.get(id);
    if (!cur) throw httpError(404, '订单不存在');
    if (cur.status !== 'taken') throw httpError(409, `当前状态 ${cur.status}，不能完成配送`);
    if (cur.rider_id !== rider.id) throw httpError(403, '只有占用该单的骑手能完成配送');
    stmts.deliver.run(id);
    logEvent(id, rider.id, 'delivered', '配送完成');
    return { ok: true, order: stmts.orderFull.get(id) };
  });
}

/** 手动取消（待抢 / 占用中都可以取消；超时自动取消走 sweepExpired） */
export function cancelOrder(orderId) {
  const id = Number(orderId);
  return withTxn(() => {
    const upd = stmts.cancel.run(id);
    if (upd.changes !== 1) throw httpError(409, '订单不存在或已是终态');
    logEvent(id, null, 'cancelled', '订单取消，骑手释放');
    return { ok: true, order: stmts.orderFull.get(id) };
  });
}

/** 新建订单进池。ttlMs 只用于测试（最小 1s、最大 1h），线上默认 15 分钟 */
export function createOrder({ title, amountYuan, ttlMs }) {
  const t = String(title ?? '').trim();
  if (!t) throw httpError(400, 'title 不能为空');
  if (t.length > 60) throw httpError(400, 'title 太长（≤60 字）');
  const cents = Math.round(Number(amountYuan) * 100);
  if (!Number.isFinite(cents) || cents < 0 || cents > 100000) throw httpError(400, 'amountYuan 不合法（0 ~ 1000 元）');
  const ttl = clampTtl(ttlMs ?? DEFAULT_TTL_MS);

  return withTxn(() => {
    const ins = db.prepare(`INSERT INTO orders (code, title, amount_cents, status, ttl_ms, created_at) VALUES ('', ?, ?, 'pending', ?, ?)`)
      .run(t, cents, ttl, nowIso());
    const id = Number(ins.lastInsertRowid);
    const code = `DD-${1000 + id}`;
    stmts.codeSet.run(code, id);
    logEvent(id, null, 'created', `${code} 进入待抢池（占用时长 ${Math.round(ttl / 1000)}s）`);
    return stmts.orderFull.get(id);
  });
}

export function close() {
  db.close();
}

/* ----------------------------- 查询快照 ----------------------------- */

export function getOrder(id) {
  return stmts.orderFull.get(Number(id));
}

export function listOrders() {
  return stmts.ordersFull.all();
}

export function listRiders() {
  return db.prepare('SELECT * FROM riders ORDER BY id').all();
}

export function getRider(id) {
  return stmts.riderById.get(Number(id));
}

/** 页面轮询用的一份快照：订单 + 骑手 + 最近 14 条流水 + 服务器时间 */
export function snapshot() {
  return {
    now: nowIso(),
    ttlDefaultMs: DEFAULT_TTL_MS,
    riders: listRiders(),
    orders: listOrders(),
    events: stmts.eventsRecent.all(14),
  };
}
