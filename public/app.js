// app.js — 调度台前端：1s 轮询 /api/state 渲染。
// 特效全部复刻 TransMobile：
//   乱码解码 cascade / shuffle —— SearchView.swift 的 ScrambleText（逐字 2 帧 33ms / 全体 12 步 35ms）
//   字符波纹 —— SearchView.swift 的 useASCIIShift（随机落水点，波前 360° 扩散）
//   像素星屑 —— Components.swift 的 CopiedSparkles（抢到撒 6 颗）
//   扫描线 / 抖动 / 暗角 / 辉光 —— style.css 的 .scanlines / .flicker / .vignette / .glow
'use strict';

const $ = (sel, el = document) => el.querySelector(sel);

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* --------------------------------- API --------------------------------- */

async function post(url, body) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`);
  return json;
}

/* ------------------------- 乱码引擎（ScrambleText） ------------------------- */

const POOL_ASCII = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'; // SearchView.swift: 572
const POOL_CJK = '的一是不了在人有我这中来到上大为和个'; // SearchView.swift: 843
const isCJK = (ch) => /[\u2E80-\u9FFF\uF900-\uFAFF]/.test(ch);
const mutable = (ch) => /[A-Za-z0-9]/.test(ch) || isCJK(ch); // 空格和标点保持原位
const rnd = (pool) => pool[(Math.random() * pool.length) | 0];
const glitchOf = (ch) => (isCJK(ch) ? rnd(POOL_CJK) : rnd(POOL_ASCII));

const running = new Map(); // el -> cancel()，新一轮开始前取消上一轮

/** mode: cascade=新增文字逐字解码；shuffle=修改文字徽章式洗牌 */
function scrambleTo(el, target, mode = 'cascade') {
  if (el.textContent === target) return;
  if (reduceMotion) { el.textContent = target; return; }
  running.get(el)?.();

  const from = [...el.textContent];
  const to = [...target];
  const first = to.findIndex((c, i) => mutable(c) && c !== from[i]);
  const settleAt = to.map((c, i) => {
    if (!mutable(c) || c === from[i]) return 0;
    if (mode === 'cascade' && first >= 0) return 2 * (i - first) + 2; // 每个字符乱码 2 帧
    return 12; // shuffle：全部变化位同时乱码 12 步
  });
  const frameMs = mode === 'shuffle' ? 35 : 33;
  let frame = 0;
  const timer = setInterval(() => {
    frame++;
    let done = true;
    el.textContent = to.map((c, i) => {
      if (frame >= settleAt[i]) return c;
      done = false;
      return glitchOf(c);
    }).join('');
    if (done) { clearInterval(timer); running.delete(el); }
  }, frameMs);
  running.set(el, () => clearInterval(timer));
}

/* -------------------- 字符波纹（useASCIIShift 移植） -------------------- */

/** 随机选一个字符当「石子落水点」，波前以 ~45 字/秒（≈380pt/s）360° 扩散，
    波前 2.2 字符半宽的环带里字符乱码，波过之后复原 */
function ripple(el) {
  if (reduceMotion) return;
  running.get(el)?.();
  const chars = [...el.textContent];
  if (!chars.length) return;
  const epic = (Math.random() * chars.length) | 0;
  const speed = 45, halfBand = 2.2, frameMs = 33;
  const t0 = performance.now();
  const timer = setInterval(() => {
    const front = ((performance.now() - t0) / 1000) * speed;
    el.textContent = chars.map((ch, i) => {
      const d = Math.abs(i - epic);
      if (d > front + halfBand) return ch; // 波还没到
      if (d < front - halfBand || !mutable(ch)) return ch; // 波已过 / 不可乱码
      return glitchOf(ch); // 波前环带：乱码
    }).join('');
    if (front - halfBand > chars.length) {
      clearInterval(timer);
      el.textContent = chars.join('');
      running.delete(el);
    }
  }, frameMs);
  running.set(el, () => clearInterval(timer));
}

/* -------------------- 像素星屑（CopiedSparkles） -------------------- */

function sparkles(row) {
  const pill = $('.pill', row);
  if (!pill) return;
  const colors = ['var(--amber)', 'var(--green)', 'var(--purple)'];
  for (let i = 0; i < 6; i++) {
    const s = document.createElement('span');
    s.className = 'sparkle';
    s.textContent = '✦';
    s.style.color = colors[i % 3];
    s.style.left = `${pill.offsetLeft + pill.offsetWidth / 2}px`;
    s.style.top = `${pill.offsetTop}px`;
    s.style.setProperty('--dx', `${(Math.random() - 0.5) * 96}px`);
    s.style.setProperty('--dy', `${-Math.random() * 48 - 8}px`);
    row.appendChild(s);
    setTimeout(() => s.remove(), 800);
  }
}

/* ---------- 弯曲点阵渲染核心 ----------
   借鉴 Curved Matrix — 5×5 Procedural AI Loaders：5×5 棋盘瓦片 + 反向桶形畸变
   （老电视玻璃感）+ 超椭圆圆角瓦片，ImageData 逐帧渲染。 */
function hexToRgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

// 屏幕正方形 → 曲面域的反映射（桶形畸变）
function unprojectCurvedSquare(sx, sy, curvature) {
  if (curvature <= 0.001) return { u: sx, v: sy };
  const r2 = sx * sx + sy * sy;
  const k = curvature * 0.28;
  const factor = (1 + k * r2) / (1 + k * 0.68);
  return { u: sx * factor, v: sy * factor };
}

// 连续亮度场，只在激活的棋盘格上采样
function cellLum(id, gx, gy, t) {
  const dx = gx - 2.5, dy = gy - 2.5;
  if (id === 'searching') {
    // 聚光在格心之间游走
    const path = [[4.5, 3.5], [3.5, 4.5], [2.5, 3.5], [4.5, 1.5], [3.5, 2.5], [1.5, 4.5], [0.5, 3.5], [0.5, 1.5], [1.5, 2.5], [2.5, 1.5]];
    const s = t * 1.5;
    const i = Math.floor(s) % path.length;
    const j = (i + 1) % path.length;
    let f = s - Math.floor(s);
    f = f * f * (3 - 2 * f);
    const px = path[i][0] + (path[j][0] - path[i][0]) * f;
    const py = path[i][1] + (path[j][1] - path[i][1]) * f;
    const q2 = (gx - px) * (gx - px) + (gy - py) * (gy - py);
    return 0.14 + 0.86 * Math.exp(-q2 / 1.0);
  }
  if (id === 'accelerating') {
    // 环绕火花，速度缓涨缓落、有界不频闪
    const a = 1.35 * t + 1.2 * Math.sin(t * 0.7);
    const R = 2.236;
    const hx = 2.5 + R * Math.cos(a);
    const hy = 2.5 + R * Math.sin(a);
    const q2 = (gx - hx) * (gx - hx) + (gy - hy) * (gy - hy);
    const dist = Math.sqrt(dx * dx + dy * dy);
    return 0.05 + 0.95 * Math.exp(-q2 / 1.0)
         + 0.06 * (0.5 + 0.5 * Math.sin(t * 1.3 - dist * 1.2));
  }
  if (id === 'generating') {
    // 生成波：逐行错相的全格脉动，小尺寸下依然醒目
    const w = 0.5 + 0.5 * Math.sin(t * 2.8 - gy * 1.25 + gx * 0.22);
    return 0.15 + 0.85 * (w * w * (3 - 2 * w));
  }
  return 0.2;
}

// 渲染一帧（ctx.__img 跨帧复用 ImageData）
function renderMatrixFrame(ctx, cssSize, id, t, curvature, fgHex, bgHex) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const px = Math.round(cssSize * dpr);
  if (ctx.canvas.width !== px || ctx.canvas.height !== px) {
    ctx.canvas.width = px;
    ctx.canvas.height = px;
    ctx.__img = null;
  }
  if (!ctx.__img) ctx.__img = ctx.createImageData(px, px);
  const img = ctx.__img, data = img.data;
  const fg = hexToRgb(fgHex), bg = hexToRgb(bgHex);

  const table = new Float64Array(25);
  for (let r = 0; r < 5; r++)
    for (let c = 0; c < 5; c++)
      table[r * 5 + c] = cellLum(id, c + 0.5, r + 0.5, t);

  const extent = 0.84;
  const rot = 0.048 * Math.sin(t * 0.33); // 整体慢摆 + 微呼吸
  const cosR = Math.cos(rot), sinR = Math.sin(rot);
  const breathe = 1 + 0.016 * Math.sin(t * 0.5);
  const T_IN = 0.84, T_OUT = 1.10, TILE_R = 0.465; // 超椭圆圆角瓦片
  const shear = id === 'generating' ? 0.22 : (id === 'accelerating' ? 0.12 : 0); // 逐行错切
  const shearT = id === 'generating' ? t * 3.2 : t * 2.6;

  for (let py = 0; py < px; py++) {
    const sy = (((py + 0.5) * 2) / px - 1) / (extent * breathe);
    for (let pxi = 0; pxi < px; pxi++) {
      const sx = (((pxi + 0.5) * 2) / px - 1) / (extent * breathe);
      const idx = (py * px + pxi) * 4;
      const m = unprojectCurvedSquare(sx, sy, curvature);
      let u = m.u, v = m.v;
      const ru = u * cosR - v * sinR, rv = u * sinR + v * cosR;
      u = ru; v = rv;

      const out = Math.max(Math.abs(u), Math.abs(v)) - 1;
      let sil = 1;
      if (out > 0.014) sil = 0;
      else if (out > -0.014) sil = (0.014 - out) / 0.028;

      let lum = 0;
      if (sil > 0) {
        const gy = (v + 1) * 2.5;
        let gx = (u + 1) * 2.5;
        if (shear) gx += shear * Math.sin(shearT - Math.floor(gy) * 1.1);
        let col = Math.floor(gx), row = Math.floor(gy);
        if (col < 0) col = 0; else if (col > 4) col = 4;
        if (row < 0) row = 0; else if (row > 4) row = 4;
        const active = (((col + row) & 1) === 0); // 棋盘奇偶：另一半保持空
        if (active) {
          const ax = Math.abs(gx - (col + 0.5)) / TILE_R;
          const ay = Math.abs(gy - (row + 0.5)) / TILE_R;
          const ax2 = ax * ax, ay2 = ay * ay;
          const d8 = (ax2 * ax2) * (ax2 * ax2) + (ay2 * ay2) * (ay2 * ay2);
          const d = Math.sqrt(Math.sqrt(Math.sqrt(d8)));
          let tile = 1;
          if (d >= T_OUT) tile = 0;
          else if (d > T_IN) { tile = (T_OUT - d) / (T_OUT - T_IN); tile = tile * tile * (3 - 2 * tile); }
          if (tile > 0) {
            lum = table[row * 5 + col] * tile;
            const dome = Math.max(Math.abs(u), Math.abs(v));
            lum *= 1 - 0.28 * curvature * dome * dome;
          }
        }
      }
      const mix = Math.max(0, Math.min(1, lum * sil));
      data[idx] = Math.round(bg.r + (fg.r - bg.r) * mix);
      data[idx + 1] = Math.round(bg.g + (fg.g - bg.g) * mix);
      data[idx + 2] = Math.round(bg.b + (fg.b - bg.b) * mix);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

/* 一个实例 = 一块画布：busy 工具栏用 26px，占用倒计时行用 14px（各自独立 rAF） */
function createMatrixLoader(canvas, { size = 26, curve = 0.78, fg = '#66FF88', bg = '#000000', t0 = 0, state: initState = 'searching' } = {}) {
  const ctx = canvas ? canvas.getContext('2d') : null;
  let raf = 0, t = t0, last = 0, state = initState;

  function frame(now) {
    if (!last) last = now;
    t += (now - last) / 1000;
    last = now;
    renderMatrixFrame(ctx, size, state, t, curve, fg, bg);
    raf = requestAnimationFrame(frame);
  }
  function start() {
    if (!ctx) return;
    if (reduceMotion) { renderMatrixFrame(ctx, size, state, 1, curve, fg, bg); return; } // 减弱动态：渲染一帧静止
    if (!raf) { last = 0; raf = requestAnimationFrame(frame); }
  }
  function stop() { if (raf) { cancelAnimationFrame(raf); raf = 0; } }
  function setState(id) { state = id; }
  return { start, stop, setState };
}

// 工具栏 busy 指示器（请求进行中才动）
const toolbarLoader = createMatrixLoader(document.getElementById('load-matrix'), { size: 26 });
window.LOADER = toolbarLoader; // 调试钩子：控制台可手动 start / setState('accelerating')

/* ---------- 点阵 loading：5×5 圆点，从中心向外扩散的涟漪 ----------
   移植 TransMobile 的 DotMatrixLoader（SwiftUI Canvas）：
     dot   = (size - gap*(cells-1)) / cells
     phase = (t*1.15 - dist*0.8) mod 1     ← 中心先亮，按径向距离依次脉冲
     pulse = 0.5 + 0.5*cos(phase*2π)
     alpha = 0.12 + 0.88*pulse
   倒数计时行的小矩阵用它（14px 下比曲面瓦片更清晰）。 */
function createDotMatrixLoader(canvas, { size = 16, color = '#66FF88', gap = 1.5, t0 = 0 } = {}) {
  const ctx = canvas ? canvas.getContext('2d') : null;
  const cells = 5;
  const rgb = hexToRgb(color);
  const gapPx = gap * (size / 16); // 原组件按 16pt 设计，间隙等比缩放
  let raf = 0, t = t0, last = 0;

  function draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.round(size * dpr);
    if (ctx.canvas.width !== px || ctx.canvas.height !== px) {
      ctx.canvas.width = px;
      ctx.canvas.height = px;
    }
    ctx.clearRect(0, 0, px, px);
    const g = gapPx * dpr;
    const dot = (px - g * (cells - 1)) / cells;
    const mid = (cells - 1) / 2;
    const maxDist = mid * Math.SQRT2;

    for (let row = 0; row < cells; row++) {
      for (let col = 0; col < cells; col++) {
        const dx = col - mid, dy = row - mid;
        const dist = Math.hypot(dx, dy) / maxDist;
        let phase = (t * 1.15 - dist * 0.8) % 1;
        if (phase < 0) phase += 1;
        const pulse = 0.5 + 0.5 * Math.cos(phase * 2 * Math.PI);
        const opacity = 0.12 + 0.88 * pulse;
        // 与原 Swift 版一致：从 0 开始、只有格间间隙（5*dot + 4*gap = 画布边长）。
        // 之前多加了起始 gap，整块方阵向右下偏一格，右边和下边被裁掉。
        ctx.beginPath();
        ctx.arc(col * (dot + g) + dot / 2, row * (dot + g) + dot / 2, dot / 2, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${rgb.r},${rgb.g},${rgb.b},${opacity.toFixed(3)})`;
        ctx.fill();
      }
    }
  }

  function frame(now) {
    if (!last) last = now;
    t += (now - last) / 1000;
    last = now;
    draw();
    raf = requestAnimationFrame(frame);
  }
  function start() {
    if (!ctx) return;
    if (reduceMotion) { draw(); return; } // 减弱动态：只画一帧
    if (!raf) { last = 0; raf = requestAnimationFrame(frame); }
  }
  function stop() { if (raf) { cancelAnimationFrame(raf); raf = 0; } }
  return { start, stop };
}

/* ------------------------------- 渲染 ------------------------------- */

const listEl = $('#orders');
const eventsEl = $('#events');
const toastEl = $('#toast');

const STATUS_TEXT = { pending: '待抢', taken: '占用中', delivered: '已送达', cancelled: '已取消' };
const ORDER_SEQ = { pending: 0, taken: 1, delivered: 2, cancelled: 3 };
const FAIL_TEXT = {
  ORDER_TAKEN: '已被别人抢走',
  ORDER_DELIVERED: '订单已完成',
  ORDER_CANCELLED: '订单已取消',
  ORDER_NOT_FOUND: '订单不存在',
  ORDER_STATE: '当前状态不可抢',
};

let state = null;
let skew = 0; // 服务器时钟 - 本地时钟
const rowEls = new Map(); // orderId -> row

const fmtYuan = (cents) => `¥${(cents / 100).toFixed(1).replace(/\.0$/, '')}`;
const hhmmss = (iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String((s / 60) | 0).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function buildRow(o) {
  const row = document.createElement('div');
  row.className = 'order';
  row.dataset.id = o.id;
  row.innerHTML = `
    <span class="code"></span>
    <span class="title"></span>
    <span class="amt"></span>
    <span class="pill"></span>
    <span class="meta dim"></span>
    <span class="cd"></span>
    <span class="actions"></span>`;
  // 「占用中」光束：SVG 描边走马灯（stroke-dasharray + dashoffset），
  // 文本单独放在 .pill-txt 里 —— 乱码动画只改文本，不会冲掉 SVG
  {
    const pill = $('.pill', row);
    const txt = document.createElement('span');
    txt.className = 'pill-txt';
    const beam = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    beam.setAttribute('class', 'pill-beam');
    beam.setAttribute('aria-hidden', 'true');
    beam.innerHTML = '<rect></rect>';
    pill.append(txt, beam);
  }
  row.$refs = {
    code: $('.code', row),
    title: $('.title', row),
    amt: $('.amt', row),
    pill: $('.pill', row),
    pillTxt: $('.pill-txt', row),
    meta: $('.meta', row),
    cd: $('.cd', row),
    actions: $('.actions', row),
  };
  row.$refs.code.textContent = o.code;
  row.$refs.title.textContent = o.title;
  return row;
}

function updateActions(row, o) {
  const riders = state?.riders ?? [];
  let sig, html;
  if (o.status === 'pending') {
    sig = 'p' + riders.map((r) => r.id).join(',');
    html = riders.map((r) =>
      `<button class="rbtn" data-act="grab" data-rider="${r.id}" title="${r.name} 抢单">${r.name}</button>`).join('');
  } else if (o.status === 'taken') {
    sig = 't' + o.rider_id;
    html = `<button class="rbtn owner" data-act="deliver" data-rider="${o.rider_id}" title="${o.rider_name ?? ''} 完成配送">完成配送</button>`;
  } else {
    sig = 'x';
    html = `<span class="dim">—</span>`;
  }
  if (row.dataset.actSig !== sig) {
    row.dataset.actSig = sig;
    row.$refs.actions.innerHTML = html;
  }
}

function updateRow(row, o) {
  const r = row.$refs;
  row.classList.remove('pending', 'taken', 'delivered', 'cancelled');
  row.classList.add(o.status);
  row.dataset.status = o.status;

  if (r.title.textContent !== o.title) scrambleTo(r.title, o.title, 'shuffle');
  r.amt.textContent = fmtYuan(o.amount_cents);
  scrambleTo(r.pillTxt, STATUS_TEXT[o.status], 'cascade');
  r.pill.dataset.status = o.status;
  // 占用中：把标签实际尺寸换算成 offset-path 像素路径
  // （offset-path 里的百分比相对元素自身盒子，直接写 100% 会跑偏）
  if (o.status === 'taken') syncBeamPath(r.pill);

  let meta = '';
  if (o.status === 'taken') meta = `骑手 ${o.rider_name ?? '?'}`;
  else if (o.status === 'delivered') meta = o.rider_name ? `${o.rider_name} 已送达` : '已送达';
  else if (o.status === 'cancelled') meta = '已取消';
  else if (o.timeout_count > 0) meta = `超时释放×${o.timeout_count}`;
  if (r.meta.textContent !== meta) r.meta.textContent = meta;
  if (o.status !== 'taken') { stopCdLoader(o.id); r.cd.textContent = ''; }

  updateActions(row, o);
}

function renderOrders(orders) {
  const sorted = [...orders].sort((a, b) => ORDER_SEQ[a.status] - ORDER_SEQ[b.status] || a.id - b.id);
  for (const o of sorted) {
    let row = rowEls.get(o.id);
    if (!row) { row = buildRow(o); rowEls.set(o.id, row); }
    updateRow(row, o);
  }
  for (const o of sorted) listEl.appendChild(rowEls.get(o.id)); // 按状态排序（移动既有节点）
  for (const [id, row] of rowEls) {
    if (!orders.some((o) => o.id === id)) { row.remove(); rowEls.delete(id); stopCdLoader(id); }
  }
}

/* ---------- 抢单流水：terminal replay ----------
   参考 reactbits TerminalReplay 的交互语言：❯ 提示符 + 时间 + 状态标签，
   输出逐字符敲出来、块状光标跟在文末、旧行向上滚出窗口。
   首屏历史一次性落定（不重放），只有轮询中新到的事件才打字。 */
const seenEventIds = new Set();
const typeQueue = [];
let termBootstrapped = false;
let maxSeenId = 0;
let typingNow = false;
let stickBottom = true; // 用户没往上翻才自动滚底

function appendTermLine(e, instant) {
  const line = document.createElement('div');
  line.className = `tline r-${e.result}`;
  line.dataset.eid = e.id;

  const prompt = document.createElement('span');
  prompt.className = 'tprompt';
  prompt.textContent = '❯';
  const time = document.createElement('span');
  time.className = 'ttime';
  time.textContent = hhmmss(e.created_at);
  const tag = document.createElement('span');
  tag.className = 'ttag';
  tag.textContent = e.result;
  const text = document.createElement('span');
  text.className = 'ttext';
  text.dataset.full = e.detail ?? '';

  line.append(prompt, time, tag, text);
  eventsEl.appendChild(line);

  if (instant) {
    text.textContent = text.dataset.full;
  } else {
    const cur = document.createElement('span');
    cur.className = 'tcur';
    text.appendChild(cur);
    typeQueue.push(line);
    pumpType();
  }
  return line;
}

/** 逐字符敲出下一行；每次间隔带随机抖动（对应 TerminalReplay 的 variance） */
let lastTypeTick = 0;

function pumpType() {
  if (typingNow || !typeQueue.length) return;
  typingNow = true;
  const line = typeQueue.shift();
  const textEl = $('.ttext', line);
  const full = textEl?.dataset.full ?? '';
  if (!full) { typingNow = false; pumpType(); return; }

  const cur = document.createElement('span');
  cur.className = 'tcur';
  let i = 0;
  const finish = () => { typingNow = false; pumpType(); };

  const step = () => {
    try {
      i += 1;
      textEl.textContent = full.slice(0, i); // 会清掉光标，紧接着重新挂上
      textEl.appendChild(cur);
      if (stickBottom) eventsEl.scrollTop = eventsEl.scrollHeight;
      lastTypeTick = performance.now();
      if (i >= full.length) finish();
      else setTimeout(step, 14 + Math.random() * 22);
    } catch (e) {
      // 行被移除 / 元素失效：放掉锁，别让整条队列永久卡住
      console.warn('terminal type aborted:', e);
      finish();
    }
  };
  step();
}

function resetTerminal() {
  typeQueue.length = 0;
  typingNow = false;
  seenEventIds.clear();
  maxSeenId = 0;
  termBootstrapped = false;
  eventsEl.innerHTML = '';
}

function renderEvents(events) {
  stickBottom = eventsEl.scrollHeight - eventsEl.scrollTop - eventsEl.clientHeight < 80;

  const sorted = [...events].sort((a, b) => a.id - b.id); // 旧 → 新，新行追加到底部
  for (const e of sorted) {
    if (seenEventIds.has(e.id)) continue;
    seenEventIds.add(e.id);
    const isNew = termBootstrapped && e.id > maxSeenId;
    appendTermLine(e, !isNew); // 首屏 / 补录的历史直接落定

    // 刚发生（<4s）的才带动效，避免首屏把历史全放一遍
    if (isNew && Date.now() + skew - Date.parse(e.created_at) < 4000) {
      const row = rowEls.get(e.order_id);
      if (e.result === 'grabbed' && row) { ripple(row.$refs.title); sparkles(row); }
      if (e.result === 'timeout' && row) {
        row.classList.add('timeout-flash');
        setTimeout(() => row.classList.remove('timeout-flash'), 1300);
      }
    }
  }
  if (sorted.length) maxSeenId = Math.max(maxSeenId, ...sorted.map((e) => e.id));
  termBootstrapped = true;

  // 只保留最近 60 行（连同 id 记录一起淘汰，避免重放）
  while (eventsEl.children.length > 60) {
    const old = eventsEl.firstElementChild;
    seenEventIds.delete(Number(old.dataset.eid));
    old.remove();
  }

  if (stickBottom) eventsEl.scrollTop = eventsEl.scrollHeight;

  // 自愈看门狗：标签页被冻结或某次异常后 typingNow 可能悬着，
  // 每轮轮询发现「队列有货但 3 秒没进度」就强制放锁重排
  if (typeQueue.length && performance.now() - lastTypeTick > 3000) {
    typingNow = false;
    pumpType();
  }
}

/* 「占用中」流光：把标签实际尺寸写成像素路径。
   offset-path 里的百分比是相对元素自身盒子（不是父级），所以 Magic UI 那种
   rect(0 100% 100% 0) 的写法在这里会跑到标题左上角；这里按实测宽高生成。 */
function syncBeamPath(pill) {
  const w = pill.offsetWidth;
  const h = pill.offsetHeight;
  const svg = pill.querySelector('.pill-beam');
  if (!w || !h || !svg) return;
  const rect = svg.querySelector('rect');
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  rect.setAttribute('x', '0.75');
  rect.setAttribute('y', '0.75');
  rect.setAttribute('width', Math.max(1, w - 1.5));
  rect.setAttribute('height', Math.max(1, h - 1.5));
  rect.setAttribute('rx', '2');
  rect.setAttribute('ry', '2');
  let len = 0;
  try { len = rect.getTotalLength(); } catch { len = 0; }
  if (!len) return;
  const dash = Math.min(14, len * 0.25);
  rect.setAttribute('stroke-dasharray', `${dash} ${len}`);
  rect.style.setProperty('--beam-len', `${len}px`);
}

/* 状态行右侧的「在线」指示：5×5 点阵呼吸（复用 createDotMatrixLoader 工厂） */
const statusDots = createDotMatrixLoader(document.getElementById('status-dots'), { size: 12 });
statusDots.start();

function renderStatusline() {
  const c = { pending: 0, taken: 0, delivered: 0, cancelled: 0 };
  state.orders.forEach((o) => c[o.status]++);
  const line = $('#statusline');
  line.classList.remove('offline');
  // 左边只放统计；右边是「点阵呼吸 + 在线」
  $('#status-text').textContent = `待抢 ${c.pending} · 占用 ${c.taken} · 已送达 ${c.delivered}`;
  $('#status-online').textContent = '在线';
  statusDots.start(); // 恢复在线时把点阵动画跑起来（start 幂等）
}

function toast(text, color = 'purple') {
  toastEl.className = `toast ${color}`;
  scrambleTo(toastEl, text, 'shuffle');
}

/* ------------------------------ 轮询 + 倒计时 ------------------------------ */

async function poll() {
  try {
    const s = await fetch('/api/state').then((r) => r.json());
    state = s;
    skew = Date.parse(s.now) - Date.now();
    renderStatusline();
    renderOrders(s.orders);
    renderEvents(s.events);
  } catch {
    const line = $('#statusline');
    line.classList.add('offline');
    $('#status-text').textContent = '调度台没有响应，稍后自动重试';
    $('#status-online').textContent = '离线';
    statusDots.stop(); // 离线时停掉点阵，改由红色静态圆点表示
  }
}
setInterval(poll, 1000);
poll();

/* 占用倒计时：每行一块迷你 5×5 曲面矩阵（相位按单号错开），替代静态时钟图标 */
const cdLoaders = new Map(); // orderId -> loader

function stopCdLoader(id) {
  cdLoaders.get(id)?.stop();
  cdLoaders.delete(id);
}

setInterval(() => {
  if (!state) return;
  for (const [id, row] of rowEls) {
    if (row.dataset.status !== 'taken') continue;
    const o = state.orders.find((x) => x.id === id);
    if (!o?.expires_at) continue;
    const cd = row.$refs.cd;
    if (!cdLoaders.has(id)) { // 点阵只建一次，秒数单独更新
      cd.innerHTML = '<canvas class="cd-dots"></canvas><span class="cd-t"></span>';
      // 圆点涟漪（从中心向外扩散）：相位按单号错开，多行不会整齐同拍
      cdLoaders.set(id, createDotMatrixLoader($('.cd-dots', cd), { size: 14, t0: (id % 5) * 0.35 }));
      cdLoaders.get(id).start();
    }
    const remain = Date.parse(o.expires_at) - (Date.now() + skew);
    $('.cd-t', cd).textContent = mmss(remain);
    cd.classList.toggle('warn', remain <= 60000 && remain > 15000);
    cd.classList.toggle('danger', remain <= 15000);
  }
}, 250);

/* -------------------------------- 交互 -------------------------------- */

let busyCount = 0;
const setBusy = (on) => {
  busyCount += on ? 1 : -1;
  const busy = busyCount > 0;
  document.body.classList.toggle('busy', busy);
  if (busy) toolbarLoader.start(); else toolbarLoader.stop();
};

listEl.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn || btn.disabled) return;
  const row = btn.closest('.order');
  const id = Number(row.dataset.id);
  btn.disabled = true;
  setBusy(true);
  try {
    if (btn.dataset.act === 'grab') {
      const j = await post(`/api/orders/${id}/grab`, { riderId: Number(btn.dataset.rider) });
      if (!j.ok) toast(`✗ ${j.order?.code ?? ''} ${btn.textContent}没抢到：${FAIL_TEXT[j.code] ?? j.code}`, 'red');
    } else if (btn.dataset.act === 'deliver') {
      await post(`/api/orders/${id}/deliver`, { riderId: Number(btn.dataset.rider) });
    }
    await poll();
  } catch (e) {
    toast(`✗ ${e.message}`, 'red');
  } finally {
    btn.disabled = false;
    setBusy(false);
  }
});

/* 星形光标：✦ 就是 caret —— 隐藏原生光标，用同字体镜像元素量出光标前缀宽度，
   让星标精确落在光标处（方向键也能跟着走；对照 TransMobile 的星形光标输入画布） */
const starEl = $('#star');
const inputEl = $('#title');
const phEl = $('#title-ph');
const mirror = document.createElement('span');
mirror.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;left:-9999px;top:0;';
document.body.appendChild(mirror);

const TEXT_PAD = 10;    // 输入框 padding-left —— 文字起点，也是空框时 ✦ 的位置
const STAR_GAP = 4;     // ✦ 与文字之间的呼吸间隙（原来贴死）
const STAR_W = 15;      // ✦ 字号，用于右侧不越界

function syncStar() {
  const s = getComputedStyle(inputEl);
  mirror.style.font = s.font;
  mirror.style.letterSpacing = s.letterSpacing;
  const val = inputEl.value;
  const caret = inputEl.selectionStart ?? val.length;
  mirror.textContent = val.slice(0, caret);
  const w = mirror.getBoundingClientRect().width;
  // 光标 ← 文字起点 + 前缀宽度 + 间隙（无前缀时不加，纯起点）
  const raw = TEXT_PAD + w + (w > 0 ? STAR_GAP : 0) - inputEl.scrollLeft;
  const maxX = inputEl.clientWidth - TEXT_PAD - STAR_W; // 不压到内边距外
  starEl.style.left = `${Math.max(TEXT_PAD, Math.min(raw, maxX))}px`;
  // 有输入就藏起自定义 placeholder（✦ 空框时停在起点，placeholder 排在它后面）
  phEl.style.display = val ? 'none' : '';
}
inputEl.addEventListener('input', syncStar);
inputEl.addEventListener('keydown', () => setTimeout(syncStar, 0)); // 方向键/退格后重新落位
inputEl.addEventListener('click', syncStar);
inputEl.addEventListener('selectionchange', syncStar);
inputEl.addEventListener('scroll', syncStar);
addEventListener('resize', syncStar);
syncStar();

async function createOrder() {
  const title = $('#title').value.trim();
  if (!title) { toast('✗ 先输入「取货地 → 送货地」再建单', 'red'); return; }
  setBusy(true);
  try {
    await post('/api/orders', {
      title,
      amountYuan: Number((Math.random() * 20 + 5).toFixed(1)),
      ttlMs: 20000, // 演示单 20 秒占用，方便看超时释放
    });
    $('#title').value = '';
    syncStar(); // 复位 ✦ 位置并让 placeholder 回来
    toast('✦ 测试单已进池：占用 20s，超时自动取消回池', 'green');
    await poll();
  } catch (e) {
    toast(`✗ ${e.message}`, 'red');
  } finally { setBusy(false); }
}
$('#btnCreate').addEventListener('click', createOrder);
$('#title').addEventListener('keydown', (e) => { if (e.key === 'Enter') createOrder(); });

$('#btnRace').addEventListener('click', async () => {
  setBusy(true);
  toolbarLoader.setState('accelerating'); // 竞速抢单 → 环绕火花
  try {
    const j = await post('/api/race', {});
    toast(`[race] ${j.n} 人抢 ${j.orders.length} 单 → 抢到 ${j.summary.ok} · 失败 ${j.summary.fail}`, 'purple');
    await poll();
  } catch (e) {
    toast(`✗ ${e.message}`, 'red');
  } finally {
    toolbarLoader.setState('searching');
    setBusy(false);
  }
});

$('#btnReset').addEventListener('click', async () => {
  if (!confirm('清空三张表并重新生成演示数据？')) return;
  setBusy(true);
  try {
    await post('/api/reset');
    rowEls.forEach((r) => r.remove());
    rowEls.clear();
    cdLoaders.forEach((l) => l.stop());
    cdLoaders.clear();
    resetTerminal();
    toast('✦ 数据已重置：3 骑手 / 2 订单', 'green');
    await poll();
  } catch (e) {
    toast(`✗ ${e.message}`, 'red');
  } finally { setBusy(false); }
});
