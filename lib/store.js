// store.js — 数据层自动切换
//   设置了 DATABASE_URL → Postgres（Vercel / Neon，lib/db-pg.js）
//   未设置           → 本地 SQLite（db.js，零依赖，node server.js 直接跑）
//
// 重要：两边都用「动态 import」延迟加载。
//   db.js 在模块顶层会 mkdirSync('./data') 并打开 SQLite 文件，Vercel 文件系统只读，
//   若静态 import 会在冷启动时直接崩；只设置 DATABASE_URL 时绝不会加载 db.js。

export const DEFAULT_TTL_MS = Number(process.env.GRAB_TTL_MS || 15 * 60 * 1000);

/** 抢单失败原因（给控制台日志用） */
export const FAIL_TEXT = {
  ORDER_TAKEN: '已被别人抢走',
  ORDER_DELIVERED: '订单已完成',
  ORDER_CANCELLED: '订单已取消',
  ORDER_NOT_FOUND: '订单不存在',
  ORDER_STATE: '当前状态不可抢',
};

let implPromise;
function getImpl() {
  if (!implPromise) {
    implPromise = process.env.DATABASE_URL
      ? import('./db-pg.js').then((m) => m.ready().then(() => m))
      : import('../db.js');
  }
  return implPromise;
}

export const snapshot     = (...a) => getImpl().then((m) => m.snapshot(...a));
export const createOrder  = (...a) => getImpl().then((m) => m.createOrder(...a));
export const grabOrder    = (...a) => getImpl().then((m) => m.grabOrder(...a));
export const deliverOrder = (...a) => getImpl().then((m) => m.deliverOrder(...a));
export const cancelOrder  = (...a) => getImpl().then((m) => m.cancelOrder(...a));
export const sweepExpired = (...a) => getImpl().then((m) => m.sweepExpired(...a));
export const getOrder     = (...a) => getImpl().then((m) => m.getOrder(...a));
export const listOrders   = (...a) => getImpl().then((m) => m.listOrders(...a));
export const listRiders   = (...a) => getImpl().then((m) => m.listRiders(...a));
export const getRider     = (...a) => getImpl().then((m) => m.getRider(...a));
export const resetDemo    = (...a) => getImpl().then((m) => m.resetDemo(...a));
export const seedIfEmpty  = (...a) => getImpl().then((m) => m.seedIfEmpty?.(...a));
export const close        = (...a) => getImpl().then((m) => m.close?.(...a));
