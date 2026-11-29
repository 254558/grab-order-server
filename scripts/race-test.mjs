#!/usr/bin/env node
// 并发抢单验收脚本
//
// 验证两件事：
//   1. N 个请求同时抢同一张单，恰好 1 个成功，其余全部 ORDER_TAKEN
//   2. 抢到后占用到期，订单自动释放回待抢池（timeout_count +1）
//
// 用法：
//   node scripts/race-test.mjs                        # 本地 http://127.0.0.1:8791，20 路并发
//   node scripts/race-test.mjs https://xxx.vercel.app # 线上，20 路并发
//   node scripts/race-test.mjs http://127.0.0.1:8791 50
//
// 退出码 0 = 全部断言通过，1 = 有断言失败。

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8791').replace(/\/$/, '');
const N = Math.min(50, Math.max(2, Number(process.argv[3] || 20)));
const TTL_MS = 3000; // 该测试单的占用时长（服务端最小 1s）

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[90m${s}\x1b[0m`;

let failed = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? green('✔') : red('✘')} ${name}${extra ? dim(' — ' + extra) : ''}`);
  if (!ok) failed++;
}

async function api(path, init) {
  const res = await fetch(BASE + path, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status} ${JSON.stringify(body)}`);
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(dim(`目标 ${BASE} · ${N} 路并发\n`));

  const { riders } = await api('/api/state');
  if (!riders?.length) throw new Error('没有骑手数据，先启动服务');

  // 建一张短占用的测试单
  const created = await api('/api/orders', {
    method: 'POST',
    body: JSON.stringify({ title: `并发验收 · ${new Date().toISOString().slice(11, 19)}`, amountYuan: 9.9, ttlMs: TTL_MS }),
  });
  const order = created.order;
  console.log(dim(`测试单 ${order.code}（id=${order.id}，占用 ${TTL_MS / 1000}s）\n`));

  // —— 1. 并发抢单 ——
  const t0 = performance.now();
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      api(`/api/orders/${order.id}/grab`, {
        method: 'POST',
        body: JSON.stringify({ riderId: riders[i % riders.length].id }),
      }),
    ),
  );
  const elapsed = Math.round(performance.now() - t0);
  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);
  const notTaken = losers.filter((r) => r.code !== 'ORDER_TAKEN');

  console.log(dim(`  ${N} 个请求全部返回，耗时 ${elapsed}ms\n`));
  check('恰好 1 个请求抢单成功', winners.length === 1, `实际 ${winners.length} 个`);
  check('失败请求全部是 ORDER_TAKEN', notTaken.length === 0,
    notTaken.length ? notTaken.map((r) => r.code).join(',') : `${losers.length} 个都是 ORDER_TAKEN`);

  // —— 2. 数据库状态一致 ——
  const state = (await api('/api/state')).orders.find((o) => o.id === order.id);
  if (state) {
    check('订单状态为 taken', state.status === 'taken', state.status);
    check('占用者是唯一胜者', state.rider_id === winners[0]?.order?.rider_id,
      `rider ${state.rider_id}`);
    check('记录了到期时间', !!state.expires_at, state.expires_at);
  }

  // —— 3. 超时自动释放 ——
  console.log('');
  await sleep(TTL_MS + 2000);
  await api('/api/state'); // 触发一次惰性扫描（serverless 无定时器）
  const { orders } = await api('/api/state');
  const released = orders.find((o) => o.id === order.id);
  check('占用到期后自动释放回待抢池', released?.status === 'pending', released?.status);
  check('超时次数 +1', (released?.timeout_count ?? 0) >= 1, `timeout_count=${released?.timeout_count}`);
  check('骑手已释放', released?.rider_id === null, String(released?.rider_id));

  console.log('');
  if (failed) {
    console.log(red(`✘ ${failed} 项断言失败`));
    process.exit(1);
  }
  // 收尾：把演示数据恢复成「1 单 3 骑手」的干净状态，避免测试单污染演示页
  if (!process.argv.includes('--keep')) {
    await api('/api/reset', { method: 'POST', body: '{}' });
    console.log(dim('  已重置演示数据（加 --keep 可保留测试单）'));
  }
  console.log(green(`✔ 全部断言通过（${order.code}）`));
}

main().catch((e) => {
  console.error(red('✘ 执行失败：'), e.message);
  process.exit(1);
});
