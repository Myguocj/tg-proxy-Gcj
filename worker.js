// Cloudflare Workers 入口：静态资源由 Assets 托管，API 与定时任务在此处理。
import { parseProxies, parseMeasuredProxies, rankNodes, applyReports, applyProbes } from './proxies.js';
import { reports } from './reports.js';
import { probeAll, TG_DCS } from './tgprobe.js';
import { parseMtNodes, probeMtAll } from './mtprobe.js';
import { randomUUID } from 'node:crypto';
import { MT_DATA } from './mt-data.js';
import { FEATURED_DATA } from './featured-data.js';

const ttl = 5 * 60 * 1000;
const PROBE_TTL = 30 * 60 * 1000;
const MAX_SUBREQ = 45;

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

// ---------- 探测（结果与进度写 KV）----------
async function runTgProbe(env, nodes) {
  let state = await kvGet(env, K.probe, { results: {}, lastAt: 0, progress: { done: 0, total: 0 }, pending: false });
  if (state.pending) return state;
  state = { ...state, pending: true, progress: { done: 0, total: nodes.length } };
  await kvPut(env, K.probe, state);
  try {
    const result = await probeAll(nodes, {
      dcs: TG_DCS, timeoutMs: 4000, concurrency: 3,
      onProgress: (done, total) => kvPut(env, K.probe, { ...state, pending: true, progress: { done, total } })
    });
    const results = {};
    for (const [id, value] of result) results[id] = value;
    state = { results, lastAt: Date.now(), progress: { done: nodes.length, total: nodes.length }, pending: false };
    await kvPut(env, K.probe, state);
  } catch {
    await kvPut(env, K.probe, { ...state, pending: false });
  }
  return state;
}

async function runMtProbe(env, nodes) {
  let state = await kvGet(env, K.mtProbe, { results: {}, lastAt: 0, progress: { done: 0, total: 0 }, pending: false });
  if (state.pending) return state;
  state = { ...state, pending: true, progress: { done: 0, total: nodes.length } };
  await kvPut(env, K.mtProbe, state);
  try {
    const result = await probeMtAll(nodes, {
      timeoutMs: 4000, rounds: 3, concurrency: 3,
      onProgress: (done, total) => kvPut(env, K.mtProbe, { ...state, pending: true, progress: { done, total } })
    });
    const results = {};
    for (const [id, value] of result) results[id] = value;
    state = { results, lastAt: Date.now(), progress: { done: nodes.length, total: nodes.length }, pending: false };
    await kvPut(env, K.mtProbe, state);
  } catch {
    await kvPut(env, K.mtProbe, { ...state, pending: false });
  }
  return state;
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
      let source = await kvGet(env, K.source, null);
      if (!source || Date.now() - source.fetchedAt > ttl) {
        try { source = await refresh(env); }
        catch { if (!source) return json({ error: '公开节点源暂时无法访问，请稍后重试。' }, 503); }
      }
      const fb = await kvGet(env, K.feedback, []);
      const allReports = () => aggregateFeedback(fb, reports);
      const probe = await kvGet(env, K.probe, { results: {}, lastAt: 0, pending: false });
      const mtProbe = await kvGet(env, K.mtProbe, { results: {}, lastAt: 0, pending: false });
      const mtState = await kvGet(env, K.mtNodes, null);
      const mtNodes = mtState?.nodes?.length ? mtState.nodes : parseMtNodes(MT_DATA).nodes;
      const nodes = applyProbes(applyReports(rankNodes(source.nodes), allReports()), new Map(Object.entries(probe.results || {})));
      return json({
        ...source, nodes,
        mtNodes: getMtNodes(mtNodes, mtProbe),
        domesticAvailable: nodes.filter(n => n.domesticStatus === 'reported-available').length,
        domesticUnavailable: nodes.filter(n => n.domesticStatus === 'reported-unavailable').length,
        stale: Date.now() - source.fetchedAt > ttl,
        refreshing: false,
        sourceError: source.sources?.some(s => !s.ok) || false,
        probeDcs: TG_DCS.map(dc => dc.name),
        probeLastAt: probe.lastAt || 0, probing: Boolean(probe.pending), probeProgress: probe.progress || { done: 0, total: 0 },
        mtLastAt: mtProbe.lastAt || 0, mtProbing: Boolean(mtProbe.pending), mtProgress: mtProbe.progress || { done: 0, total: 0 }
      });
    }

    if (path === '/api/probe' && req.method === 'POST') {
      const source = await kvGet(env, K.source, null);
      const probe = await kvGet(env, K.probe, { pending: false, progress: { done: 0, total: 0 } });
      if (!source?.nodes?.length) return json({ error: '节点列表尚未就绪，请稍后重试' }, 503);
      const started = !probe.pending;
      if (!probe.pending) ctx.waitUntil(runTgProbe(env, source.nodes));
      return json({ ok: true, started, probing: true, progress: { done: 0, total: source.nodes.length } });
    }

    if (path === '/api/mtprobe' && req.method === 'POST') {
      const mtState = await kvGet(env, K.mtNodes, null);
      const mtNodes = mtState?.nodes?.length ? mtState.nodes : parseMtNodes(MT_DATA).nodes;
      const probe = await kvGet(env, K.mtProbe, { pending: false });
      if (!mtNodes.length) return json({ error: 'MTProto 节点尚未就绪，请稍后重试' }, 503);
      const started = !probe.pending;
      if (!probe.pending) ctx.waitUntil(runMtProbe(env, mtNodes));
      return json({ ok: true, started, probing: true, progress: { done: 0, total: mtNodes.length } });
    }

    if (path === '/api/attempts' || path === '/api/feedback') {
      if (req.method !== 'POST') return json({ error: '需要 POST' }, 405);
      if (!req.headers.get('content-type')?.startsWith('application/json')) return json({ error: '需要 JSON 请求' }, 415);
      try {
        const input = await readJson(req);
        let client = req.headers.get('cookie')?.match(/(?:^|;\s*)tg_client=([a-f0-9-]{36})(?:;|$)/)?.[1];
        if (path === '/api/attempts') {
          client ||= randomUUID();
          // 在节点源与 MTProto 中查找目标，生成一次性凭证（存 KV，30 分钟过期）。
          const source = await kvGet(env, K.source, null);
          let node = applyReports(source?.nodes || [], aggregateFeedback(await kvGet(env, K.feedback, []), reports)).find(i => i.id === input.id);
          if (!node) {
            const candidate = parseMtNodes(MT_DATA).nodes.find(i => `${i.host}:${i.port}` === input.id && i.status !== 'reported-unavailable');
            if (candidate) node = { id: input.id, link: candidate.link };
          }
          if (!node) throw new Error('节点已更新，请刷新列表');
          const token = randomUUID();
          await env.STATE.put(`attempt:${token}`, JSON.stringify({ id: node.id, link: node.link, client, createdAt: Date.now() }), { expirationTtl: 1800 });
          return json({ token }, 200, { 'Set-Cookie': `tg_client=${client}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
        }
        const attempt = await env.STATE.get(`attempt:${input.token}`, 'json');
        await env.STATE.delete(`attempt:${input.token}`);
        if (!attempt || attempt.client !== client || Date.now() - attempt.createdAt > 1800 * 1000) throw new Error('反馈已过期，请重新点击连接');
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

  // Cron: 每 5 分钟刷新数据源并重跑两轮探测。串行避免超出并发上限。
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      let state;
      try { state = await refresh(env); }
      catch { state = await kvGet(env, K.source, null); }
      if (!state?.nodes?.length) return;
      await runTgProbe(env, state.nodes);
      const mtNodes = parseMtNodes(MT_DATA).nodes;
      await kvPut(env, K.mtNodes, { nodes: mtNodes });
      await runMtProbe(env, mtNodes);
    })());
  }
};
