// api/[...path].js — Vercel serverless 入口（catch-all：/api/* 全部路由到这里）
// 用 catch-all 而不是 rewrite 到 /api/index，因为 rewrite 会把路径改写成 /api/index，
// 丢掉后续路由（/api/orders/:id/grab）需要的原始 URL；catch-all 保留 req.url 原样。
// 静态资源（public/）由 Vercel CDN 直接服务；数据层由 lib/store.js 按 DATABASE_URL 自动选择。

import { handleApi } from '../lib/routes.js';

export default async function handler(req, res) {
  return handleApi(req, res);
}
