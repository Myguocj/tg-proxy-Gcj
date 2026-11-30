// Cloudflare Workers 入口：静态资源由 Assets 托管，API 与定时任务在此处理。
import { parseProxies, parseMeasuredProxies, rankNodes, applyReports, applyProbes } from './proxies.js';
import { reports } from './reports.js';
import { probeAll, TG_DCS } from './tgprobe.js';
import { parseMtNodes, probeMtAll } from './mtprobe.js';
import { randomUUID } from 'node:crypto';
import { MT_DATA } from './mt-data.js';
import { FEATURED_DATA } from './featured-data.js';

const ttl = 35 * 60 * 1000;        // 数据源有效期，与 Cron 30 分钟周期对齐（留 5 分钟抖动余量）
const API_CACHE_TTL = 60;          // /api/nodes 边缘缓存秒数：命中直接返回，省掉 KV 读取与全量重算
const PROBE_TTL = 60 * 60 * 1000; // 30 分钟周期 + 分片累积，结果有效期放宽到 60 分钟
// Workers 后台任务有 wall-clock 上限，全量探测一次跑不完会被掐断并卡死 pending。
// 改为分片游标：每次调用只探测一批，结果累积到 KV，多批凑成一整轮。
const TG_BATCH = 20;
const MT_BATCH = 16;
const PROBE_BUDGET_MS = 8000;       // 单批探测时间预算，留余量避免被平台掐断
const PROBE_WATCHDOG_MS = 45 * 1000; // pending 超过此时长视为卡死（平台掐断后快速自愈）
const KICK_SECRET = 'tg-proxy-kick-2026'; // 部署后触发测速的内部密钥（防外部滥用）
const KICK_BUDGET_MS = 22000;             // kick 后台连续推进预算（fetch 的 waitUntil 墙钟约 30s）

// KV 键：所有状态从模块变量搬到 KV（Workers 无持久内存）。
const K = {
  source: 'source:v1',      // { nodes, rejected, fetchedAt, sources, sourceUpdatedAt, fetchMs }
  probe: 'probe:v1',        // { results: {id: result}, lastAt, progress, pending }
  mtNodes: 'mtnodes:v1',    // { nodes }
  mtProbe: 'mtprobe:v1',    // { results, lastAt, progress, pending }
  feedback: 'feedback:v1'   // [{ id, link, client, available, latencyMs, receivedAt }]
};

const SOURCE_URLS = [
  { name: '原公开列表', url: 'https://raw.githubusercontent.com/watchttvv/free-proxy-list/refs/heads/main/proxy.txt', parse: parseProxies },
  { name: 'Proxmint', url: 'https://proxmint.com/api/free-proxies?protocol=socks5&sort=latency&pageSize=200&page=1', parse: t => parseMeasuredProxies(JSON.parse(t)) }
];

function parseFeatured(payload) {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes.map(node => ({
    ...node, source: '精选实测', featured: true,
    latencyMs: Number.isFinite(node.latencyMs) && node.latencyMs > 0 ? node.latencyMs : null,
    checkedAt: node.checkedAt || payload.updatedAt || null
  })) : [];
  return { nodes, rejected: 0, sourceUpdatedAt: payload?.updatedAt || null };
}

// ---------- KV 读写 ----------
async function kvGet(env, key, fallback) {
  try { const v = await env.STATE.get(key, 'json'); return v ?? fallback; }
  catch { return fallback; }
}
async function kvPut(env, key, value) {
  await env.STATE.put(key, JSON.stringify(value));
}

// ---------- 反馈聚合（从 feedback.js 抽出为纯函数，去掉 fs 依赖）----------
const day = 24 * 60 * 60 * 1000;
function aggregateFeedback(entries, seed, now = Date.now()) {
  const grouped = new Map();
  for (const entry of [...seed, ...entries]) {
    const t = Date.parse(entry.receivedAt);
    if (!Number.isFinite(t) || now - t > day || t > now) continue;
    const group = grouped.get(entry.id) || [];
    group.push(entry);
    grouped.set(entry.id, group);
  }
  return [...grouped.values()].map(group => {
    group.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
    const successful = group.filter(e => e.available);
    const available = successful.length * 2 === group.length ? group[0].available : successful.length * 2 > group.length;
    const latencies = successful.map(e => e.latencyMs).sort((a, b) => a - b);
    const middle = Math.floor(latencies.length / 2);
    const latencyMs = available ? Math.round(latencies.length % 2 ? latencies[middle] : (latencies[middle - 1] + latencies[middle]) / 2) : null;
    return { id: group[0].id, link: group[0].link, receivedAt: group[0].receivedAt, available, latencyMs, reportCount: group.length };
  });
}

// ---------- 数据源刷新（Cron 与 API 共用）----------
async function refresh(env) {
  const started = performance.now();
  const results = await Promise.allSettled([
    ...SOURCE_URLS.map(async item => {
      const response = await fetch(item.url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json, text/plain' } });
      if (!response.ok) throw new Error('Source unavailable');
      const text = await response.text();
      if (text.length > 1_000_000) throw new Error('Source too large');
      const parsed = item.parse(text);
      if (!parsed.nodes.length) throw new Error('Empty source');
      return { name: item.name, ...parsed, fetchedAt: Date.now(), remote: true };
    }),
    Promise.resolve().then(() => {
      const parsed = parseFeatured(FEATURED_DATA);
      if (!parsed.nodes.length) throw new Error('Empty featured');
      return { name: '精选实测', ...parsed, fetchedAt: Date.now(), remote: false };
    })
  ]);

  const okSnapshots = results.filter(r => r.status === 'fulfilled').map(r => r.value)
    .filter(item => Date.now() - item.fetchedAt < 24 * 60 * 60 * 1000);
  if (!okSnapshots.length) throw new Error('All sources unavailable');

  const nodes = rankNodes(okSnapshots.flatMap(item => item.nodes));
  const state = {
    nodes,
    rejected: okSnapshots.reduce((s, item) => s + (item.rejected || 0), 0),
    sourceUpdatedAt: new Date(Math.max(...okSnapshots.map(i => i.fetchedAt))).toISOString(),
    fetchedAt: Date.now(),
    fetchMs: Math.round(performance.now() - started),
    sources: [...SOURCE_URLS.map(i => i.name), '精选实测'].map((name, idx) => ({
      name, ok: results[idx]?.status === 'fulfilled', updatedAt: okSnapshots.find(s => s.name === name)?.sourceUpdatedAt || null
    }))
  };
  await kvPut(env, K.source, state);
  return state;
}

// ---------- 探测（分片游标 + 看门狗，结果与进度写 KV）----------
// 平台会在后台任务超时后掐断进程，导致 pending 永久卡 true。
// 用 startedAt 看门狗：任何一轮超过 PROBE_WATCHDOG_MS 未完成即判定为僵尸并重置。
function healthyState(state) {
  const now = Date.now();
  const startedAt = state.startedAt || 0;
  // 旧版僵尸：pending=true 但没有 startedAt（旧代码写入），直接判死。
  if (state.pending && !startedAt) {
    return { ...state, pending: false, startedAt: 0, cursor: 0, results: {}, progress: { done: 0, total: 0, stalled: true } };
  }
  if (state.pending && startedAt && now - startedAt > PROBE_WATCHDOG_MS) {
    return { ...state, pending: false, startedAt: 0, cursor: 0, results: {}, progress: { done: 0, total: 0, stalled: true } };
  }
  return state;
}

// 单轮完成标志：游标走完，或本轮已累积足够结果。
function roundComplete(state, nodes) {
  return state.cursor >= nodes.length || Object.keys(state.results || {}).length >= nodes.length;
}

// 游标走完后开启新一轮：清空本轮结果重新累计，避免旧结果让 roundComplete 恒真。
function freshRound(state, nodes) {
  return { ...state, cursor: 0, results: {}, progress: { done: 0, total: nodes.length }, startedAt: 0, pending: false };
}

async function runTgProbe(env, nodes) {
  let state = healthyState(await kvGet(env, K.probe, { results: {}, lastAt: 0, cursor: 0, progress: { done: 0, total: 0 }, pending: false, startedAt: 0 }));
  if (state.pending) return state;

  // 上一轮已完成 → 开新一轮；节点数变化也重置。
  if (state.cursor >= nodes.length || state.cursor > nodes.length) state = freshRound(state, nodes);

  const batch = nodes.slice(state.cursor, state.cursor + TG_BATCH);
  if (!batch.length) return state;

  const cursorAtStart = state.cursor;
  state = { ...state, pending: true, startedAt: Date.now(), progress: { done: cursorAtStart, total: nodes.length } };
  await kvPut(env, K.probe, state);
  try {
    const deadline = Date.now() + PROBE_BUDGET_MS;
    let processed = 0;
    const result = await probeAll(batch, {
      dcs: TG_DCS, timeoutMs: 3500, concurrency: 3, deadlineMs: deadline,
      // 不在每个节点写 KV：免费版 1000 写/天，逐节点写会超限。
      // 进度只在批次结束时更新一次（阶梯式），不影响探测结果。
      onProgress: (done) => { processed = done; }
    });
    const results = { ...(state.results || {}) };
    for (const [id, value] of result) results[id] = value;
    const cursor = cursorAtStart + Math.max(processed, result.size);
    const complete = cursor >= nodes.length;
    state = {
      results, cursor, lastAt: complete ? Date.now() : (state.lastAt || 0),
      lastBatchAt: Date.now(), roundDone: complete,
      progress: { done: cursor, total: nodes.length }, pending: false, startedAt: 0
    };
    await kvPut(env, K.probe, state);
  } catch {
    await kvPut(env, K.probe, { ...state, pending: false, startedAt: 0 });
  }
  return state;
}

async function runMtProbe(env, nodes) {
  let state = healthyState(await kvGet(env, K.mtProbe, { results: {}, lastAt: 0, cursor: 0, progress: { done: 0, total: 0 }, pending: false, startedAt: 0 }));
  if (state.pending) return state;
  if (state.cursor >= nodes.length || state.cursor > nodes.length) state = freshRound(state, nodes);

  const batch = nodes.slice(state.cursor, state.cursor + MT_BATCH);
  if (!batch.length) return state;

  const cursorAtStart = state.cursor;
  state = { ...state, pending: true, startedAt: Date.now(), progress: { done: cursorAtStart, total: nodes.length } };
  await kvPut(env, K.mtProbe, state);
  try {
    const deadline = Date.now() + PROBE_BUDGET_MS;
    let processed = 0;
    const result = await probeMtAll(batch, {
      timeoutMs: 3000, rounds: 3, concurrency: 3, deadlineMs: deadline,
      // 同上：避免逐节点写 KV 触发免费版写入上限，进度按批次更新。
      onProgress: (done) => { processed = done; }
    });
    const results = { ...(state.results || {}) };
    for (const [id, value] of result) results[id] = value;
    const cursor = cursorAtStart + Math.max(processed, result.size);
    const complete = cursor >= nodes.length;
    state = {
      results, cursor, lastAt: complete ? Date.now() : (state.lastAt || 0),
      lastBatchAt: Date.now(), roundDone: complete,
      progress: { done: cursor, total: nodes.length }, pending: false, startedAt: 0
    };
    await kvPut(env, K.mtProbe, state);
  } catch {
    await kvPut(env, K.mtProbe, { ...state, pending: false, startedAt: 0 });
  }
  return state;
}

// 统一推进器：刷新数据源 + 在预算内连续推进多批 TG/MT 探测，尽量跑完整轮。
// resetFirst=true 时先清空游标开全新一轮（部署后 kick 用），Cron 用 false 连续累积。
async function advanceRounds(env, budgetMs, resetFirst) {
  let state;
  try { state = await refresh(env); }
  catch { state = await kvGet(env, K.source, null); }
  if (!state?.nodes?.length) return;

  const fallback = { results: {}, lastAt: 0, cursor: 0, progress: { done: 0, total: 0 }, pending: false, startedAt: 0 };
  const probe = healthyState(await kvGet(env, K.probe, fallback)) || fallback;
  const mtNodes = parseMtNodes(MT_DATA).nodes;
  const mtp = healthyState(await kvGet(env, K.mtProbe, fallback)) || fallback;

  // 部署后 kick：把两栏游标归零，确保跑的是部署后的全新一轮。
  if (resetFirst) {
    await kvPut(env, K.probe, freshRound(probe, state.nodes));
    await kvPut(env, K.mtProbe, freshRound(mtp, mtNodes));
  }
  await kvPut(env, K.mtNodes, { nodes: mtNodes });

  const deadline = Date.now() + budgetMs;
  let g = 0;
  while (Date.now() < deadline && g++ < 30) {
    const s = await runTgProbe(env, state.nodes);
    if (s.cursor >= state.nodes.length || s.pending) break;
  }
  g = 0;
  while (Date.now() < deadline && g++ < 30) {
    const s = await runMtProbe(env, mtNodes);
    if (s.cursor >= mtNodes.length || s.pending) break;
  }
}

function getMtNodes(mtNodes, probeState) {
  const now = Date.now();
  return mtNodes.map(node => {
    const p = probeState?.results?.[node.id];
    const fresh = p && now - Date.parse(p.checkedAt) <= PROBE_TTL;
    const valid = fresh && p.ok && !p.fake && Number.isFinite(p.latencyMs);
    return {
      ...node,
      mtLatencyMs: valid ? p.latencyMs : null,
      mtJitterMs: valid && Number.isFinite(p.jitterMs) ? p.jitterMs : null,
      mtRounds: valid && Number.isFinite(p.rounds) ? p.rounds : null,
      mtCheckedAt: fresh ? p.checkedAt : null,
      mtProbeOk: Boolean(valid),
      mtProbeFake: Boolean(fresh && p.fake),
      mtProbeError: valid ? null : fresh ? p.error || null : null
    };
  });
}

// ---------- HTTP ----------
// ---------- 无状态一次性凭证（HMAC 签名，不写 KV，规避 KV 写入配额）----------
const ATTEMPT_SECRET = 'tg-proxy-list-attempt-v1';
function b64urlEncode(bytes) {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function b64urlDecode(s) {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(norm + '='.repeat((4 - norm.length % 4) % 4)), c => c.charCodeAt(0));
}
async function signAttempt(payload) {
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(ATTEMPT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}
async function verifyAttempt(token, client) {
  const parts = (token || '').split('.');
  if (parts.length !== 2) throw new Error('反馈已过期，请重新点击连接');
  const [body, sig] = parts;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(ATTEMPT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), new TextEncoder().encode(body));
  if (!valid) throw new Error('反馈已过期，请重新点击连接');
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
  if (payload.client !== client || Date.now() - payload.createdAt > 1800 * 1000) throw new Error('反馈已过期，请重新点击连接');
  return payload;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra }
  });
}

function sameOrigin(req, env) {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  let host;
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  const allowed = [
    ...(env.ALLOWED_ORIGINS || '').split(','),
    req.headers.get('host') || '',
    req.headers.get('x-forwarded-host') || '',
    'ae02759aa6675b42b.app.workbuddy.host'
  ].map(s => s.trim().toLowerCase().split(':')[0]).filter(Boolean);
  return allowed.includes(host);
}

async function readJson(req, limit = 4096) {
  const text = await req.text();
  if (text.length > limit) throw Object.assign(new Error('请求过大'), { code: 413 });
  const input = JSON.parse(text);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请求格式错误');
  return input;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;

    // 静态资源交给 Assets（wrangler 配置 run_worker_first 只拦截 /api/*）
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);

    if (!sameOrigin(req, env)) return json({ error: '请通过本站操作' }, 403);

    if (path === '/api/nodes' && (req.method === 'GET' || req.method === 'HEAD')) {
      // 边缘缓存：同一节点 60 秒内所有请求共享，省掉 KV 读取与全量重算（TTFB 从 ~1s 降到边缘命中）。
      const cache = caches.default;
      const cacheReq = new Request(new URL('/api/nodes', req.url).toString(), { method: 'GET' });
      const hit = await cache.match(cacheReq);
      if (hit) return hit;

      // 5 次 KV 并行读取，避免串行叠加延迟。
      const [source0, fb, probe, mtProbe, mtState] = await Promise.all([
        kvGet(env, K.source, null),
        kvGet(env, K.feedback, []),
        kvGet(env, K.probe, { results: {}, lastAt: 0, pending: false, progress: { done: 0, total: 0 } }),
        kvGet(env, K.mtProbe, { results: {}, lastAt: 0, pending: false, progress: { done: 0, total: 0 } }),
        kvGet(env, K.mtNodes, null)
      ]);
      let source = source0;
      const stale = !source || Date.now() - source.fetchedAt > ttl;
      if (stale) {
        if (!source) {
          // 冷启动无任何数据，必须同步拉一次。
          try { source = await refresh(env); }
          catch { return json({ error: '公开节点源暂时无法访问，请稍后重试。' }, 503); }
        } else {
          // 有旧数据：后台刷新且不阻塞响应；刷新完成后清缓存让下一请求取到新数据。
          ctx.waitUntil(refresh(env).then(() => cache.delete(cacheReq)).catch(() => {}));
        }
      }
      const allReports = () => aggregateFeedback(fb, reports);
      const mtNodes = mtState?.nodes?.length ? mtState.nodes : parseMtNodes(MT_DATA).nodes;
      const nodes = applyProbes(applyReports(rankNodes(source.nodes), allReports()), new Map(Object.entries(probe.results || {})));
      const resp = json({
        ...source, nodes,
        mtNodes: getMtNodes(mtNodes, mtProbe),
        domesticAvailable: nodes.filter(n => n.domesticStatus === 'reported-available').length,
        domesticUnavailable: nodes.filter(n => n.domesticStatus === 'reported-unavailable').length,
        stale,
        refreshing: stale,
        sourceError: source.sources?.some(s => !s.ok) || false,
        probeDcs: TG_DCS.map(dc => dc.name),
        probeLastAt: probe.lastAt || 0, probing: Boolean(probe.pending), probeProgress: probe.progress || { done: 0, total: 0 }, probeRoundDone: Boolean(probe.roundDone), probeCursor: probe.cursor || 0,
        mtLastAt: mtProbe.lastAt || 0, mtProbing: Boolean(mtProbe.pending), mtProgress: mtProbe.progress || { done: 0, total: 0 }, mtRoundDone: Boolean(mtProbe.roundDone), mtCursor: mtProbe.cursor || 0
      }, 200, { 'Cache-Control': `public, s-maxage=${API_CACHE_TTL}, stale-while-revalidate=300` });
      ctx.waitUntil(cache.put(cacheReq, resp.clone()));
      return resp;
    }

    // 部署后自动触发一轮测速：由部署脚本带密钥调用，开启全新一轮并后台推进。
    // 只重置游标 + 后台推进，不在前台同步探测（前台探测会触发 CPU 上限 error 1101）。
    if (path === '/api/kick' && req.method === 'POST') {
      const input = await readJson(req).catch(() => ({}));
      if (input.secret !== KICK_SECRET) return json({ error: 'forbidden' }, 403);
      // 清 /api/nodes 边缘缓存，让下一请求取到本轮初始状态。
      const cache = caches.default;
      await cache.delete(new URL('/api/nodes', req.url).toString());
      ctx.waitUntil(advanceRounds(env, KICK_BUDGET_MS, true));
      return json({ ok: true, kicked: true, message: '已开启新一轮后台测速' });
    }

    // 手动一键测速已移除：Workers 前台同步探测会触发 CPU 上限（error 1101）。
    // 探测改为每 30 分钟后台 Cron 自动分片推进。
    if (path === '/api/probe' || path === '/api/mtprobe') {
      if (req.method !== 'POST') return json({ error: '需要 POST' }, 405);
      return json({ ok: false, auto: true, message: '测速已改为后台每 30 分钟自动运行，请查看最新结果' });
    }

    if (path === '/api/attempts' || path === '/api/feedback') {
      if (req.method !== 'POST') return json({ error: '需要 POST' }, 405);
      if (!req.headers.get('content-type')?.startsWith('application/json')) return json({ error: '需要 JSON 请求' }, 415);
      try {
        const input = await readJson(req);
        let client = req.headers.get('cookie')?.match(/(?:^|;\s*)tg_client=([a-f0-9-]{36})(?:;|$)/)?.[1];
        if (path === '/api/attempts') {
          client ||= randomUUID();
          // 在节点源与 MTProto 中查找目标，签发 HMAC 一次性凭证（无状态，不写 KV，规避写入配额）。
          const source = await kvGet(env, K.source, null);
          let node = applyReports(source?.nodes || [], aggregateFeedback(await kvGet(env, K.feedback, []), reports)).find(i => i.id === input.id);
          if (!node) {
            const candidate = parseMtNodes(MT_DATA).nodes.find(i => `${i.host}:${i.port}` === input.id && i.status !== 'reported-unavailable');
            if (candidate) node = { id: input.id, link: candidate.link };
          }
          if (!node) throw new Error('节点已更新，请刷新列表');
          const token = await signAttempt({ id: node.id, link: node.link, client, createdAt: Date.now() });
          return json({ token }, 200, { 'Set-Cookie': `tg_client=${client}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
        }
        const attempt = await verifyAttempt(input.token, client);
        const available = input.available;
        if (typeof available !== 'boolean' || (available && (!Number.isInteger(input.latencyMs) || input.latencyMs < 1 || input.latencyMs > 60000))) throw new Error('请输入 1 至 60000 的整数延迟（ms）');
        const entries = await kvGet(env, K.feedback, []);
        const now = Date.now();
        const next = entries.filter(e => now - Date.parse(e.receivedAt) <= day && !(e.id === attempt.id && e.client === client));
        next.push({ id: attempt.id, link: attempt.link, client, available, latencyMs: available ? input.latencyMs : null, receivedAt: new Date(now).toISOString() });
        await kvPut(env, K.feedback, next);
        return json({ ok: true });
      } catch (error) {
        const status = error.code === 413 ? 413 : error instanceof SyntaxError ? 400 : 400;
        return json({ error: error.code === 413 ? '请求过大' : error instanceof SyntaxError ? '请求格式错误' : error.message }, status);
      }
    }

    return json({ error: 'Not found' }, 404);
  },

  // Cron: 每 30 分钟自动刷新数据源并推进探测（连续累积，不重置游标）。
  // Workers 免费版单次调用有 CPU 与墙钟上限，故在预算内推进有限批，跨多次调度累积成整轮。
  async scheduled(event, env, ctx) {
    ctx.waitUntil(advanceRounds(env, KICK_BUDGET_MS, false));
  }
};
