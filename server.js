import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { parseProxies, parseMeasuredProxies, rankNodes, applyReports, applyProbes } from './proxies.js';
import { reports } from './reports.js';
import { createFeedbackStore } from './feedback.js';
import { probeAll, parseDc, TG_DCS } from './tgprobe.js';
import { parseMtNodes, probeMtAll } from './mtprobe.js';
import { randomUUID } from 'node:crypto';

const feedback = await createFeedbackStore(new URL('./data/', import.meta.url));
const allReports = () => [...reports, ...feedback.reports()];

const source = 'https://raw.githubusercontent.com/watchttvv/free-proxy-list/refs/heads/main/proxy.txt';
const sources = [
  { name: '原公开列表', url: source, parse: parseProxies },
  { name: 'Proxmint', url: 'https://proxmint.com/api/free-proxies?protocol=socks5&sort=latency&pageSize=200&page=1', parse: text => parseMeasuredProxies(JSON.parse(text)) },
  { name: '精选实测', file: './public/featured.json', parse: text => parseFeatured(JSON.parse(text)) }
];

// 精选节点：本站全 DC SOCKS5 握手实测筛出的高速节点，作为持久源合并。
function parseFeatured(payload) {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes.map(node => ({
    ...node,
    source: '精选实测',
    featured: true,
    latencyMs: Number.isFinite(node.latencyMs) && node.latencyMs > 0 ? node.latencyMs : null,
    checkedAt: node.checkedAt || payload.updatedAt || null
  })) : [];
  return { nodes, rejected: 0, sourceUpdatedAt: payload?.updatedAt || null };
}
const sourceCache = new Map();
const ttl = 5 * 60 * 1000;
let cache;
let pending;
let retryAfter = 0;
let lastError = false;

// TG DC 实测：后台每 5 分钟对当前节点跑一轮，覆盖全部 DC × SOCKS5/HTTP 协议，结果按 id 缓存。
const probeOverrideDc = process.env.TG_PROBE_DC ? parseDc(process.env.TG_PROBE_DC) : null;
const probeDcs = probeOverrideDc ? [probeOverrideDc] : TG_DCS;
const probeConcurrency = Number(process.env.TG_PROBE_CONCURRENCY) || 10;
const probeTimeout = Number(process.env.TG_PROBE_TIMEOUT) || 5000;
const probeCache = new Map();
let probeLastAt = 0;
let probePending;
let probeProgress = { done: 0, total: 0 };

function runProbe() {
  if (probePending || !cache?.nodes?.length) return probePending;
  const nodes = [...cache.nodes];
  probeProgress = { done: 0, total: nodes.length };
  probePending = probeAll(nodes, { dcs: probeDcs, timeoutMs: probeTimeout, concurrency: probeConcurrency, onProgress: (done, total) => { probeProgress = { done, total }; } })
    .then(result => {
      for (const [id, value] of result) probeCache.set(id, value);
      probeLastAt = Date.now();
    })
    .catch(() => { /* Keep the previous probe snapshot on failure. */ })
    .finally(() => { probePending = undefined; });
  return probePending;
}

// MTProto 实测：后台每 5 分钟对 mtproto.json 节点跑一轮多轮握手测速（取最小 RTT）。
// 沙箱内经 start.sh 注入 SO_MARK 绕过透明代理，测得真实网络延迟（公网 RTT 通常 150~400ms）。
// 超时需覆盖真实网络：单次连接 4s × 3 轮，不可达节点约 12s 后判定失败。
const mtTimeout = Number(process.env.MT_PROBE_TIMEOUT) || 4000;
const mtRounds = Number(process.env.MT_PROBE_ROUNDS) || 3;
const mtConcurrency = Number(process.env.MT_PROBE_CONCURRENCY) || 25;
let mtNodes = [];
let mtCache = new Map();
let mtLastAt = 0;
let mtPending;
let mtProgress = { done: 0, total: 0 };

async function loadMtNodes() {
  try {
    const text = await readFile(new URL('./public/mtproto.json', import.meta.url), 'utf8');
    mtNodes = parseMtNodes(JSON.parse(text)).nodes;
  } catch { mtNodes = []; }
}

function runMtProbe() {
  if (mtPending || !mtNodes.length) return mtPending;
  const nodes = [...mtNodes];
  mtProgress = { done: 0, total: nodes.length };
  mtPending = probeMtAll(nodes, { timeoutMs: mtTimeout, rounds: mtRounds, concurrency: mtConcurrency, onProgress: (done, total) => { mtProgress = { done, total }; } })
    .then(result => {
      for (const [id, value] of result) mtCache.set(id, value);
      mtLastAt = Date.now();
    })
    .catch(() => { /* Keep the previous MT probe snapshot on failure. */ })
    .finally(() => { mtPending = undefined; });
  return mtPending;
}

// 合并探测结果到 MTProto 节点，仅保留探测可用且延迟有效的节点给"已测"栏。
// 反假：疑似虚假（不校验 secret 的万能 TCP）节点标记为 mtProbeFake，永不进入已测栏。
function getMtNodes() {
  const now = Date.now();
  return mtNodes.map(node => {
    const probe = mtCache.get(node.id);
    const fresh = probe && now - Date.parse(probe.checkedAt) <= 30 * 60 * 1000;
    const valid = fresh && probe.ok && !probe.fake && Number.isFinite(probe.latencyMs);
    return {
      ...node,
      mtLatencyMs: valid ? probe.latencyMs : null,
      mtJitterMs: valid && Number.isFinite(probe.jitterMs) ? probe.jitterMs : null,
      mtRounds: valid && Number.isFinite(probe.rounds) ? probe.rounds : null,
      mtCheckedAt: fresh ? probe.checkedAt : null,
      mtProbeOk: Boolean(valid),
      mtProbeFake: Boolean(fresh && probe.fake),
      mtProbeError: valid ? null : fresh ? probe.error || null : null
    };
  });
}

function refresh() {
  if (pending) return pending;
  pending = (async () => {
    const started = performance.now();
    try {
      const results = await Promise.allSettled(sources.map(async item => {
        let text;
        if (item.file) {
          text = await readFile(new URL(item.file, import.meta.url), 'utf8');
        } else {
          const response = await fetch(item.url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json, text/plain' } });
          if (!response.ok) throw new Error('Source unavailable');
          text = await response.text();
        }
        if (text.length > 1_000_000) throw new Error('Source too large');
        const parsed = item.parse(text);
        if (!parsed.nodes.length) throw new Error('Empty source');
        sourceCache.set(item.name, { ...parsed, fetchedAt: Date.now() });
      }));
      const snapshots = [...sourceCache.values()].filter(item => Date.now() - item.fetchedAt < 24 * 60 * 60 * 1000);
      if (!snapshots.length) throw new Error('All sources unavailable');
      const nodes = rankNodes(snapshots.flatMap(item => item.nodes));
      cache = { nodes, rejected: snapshots.reduce((sum, item) => sum + item.rejected, 0), sourceUpdatedAt: new Date(Math.max(...snapshots.map(item => item.fetchedAt))).toISOString(), fetchedAt: Date.now(), fetchMs: Math.round(performance.now() - started), sources: sources.map((item, index) => ({ name: item.name, ok: results[index].status === 'fulfilled', updatedAt: sourceCache.get(item.name)?.sourceUpdatedAt || null })) };
      lastError = results.some(result => result.status === 'rejected');
      retryAfter = lastError ? Date.now() + 30000 : 0;
    } catch {
      lastError = true;
      retryAfter = Date.now() + 30000;
      if (!cache && applyReports([], allReports()).length) cache = { nodes: [], rejected: 0, fetchedAt: 0, sources: sources.map(item => ({ name: item.name, ok: false })) };
    } finally { pending = undefined; }
  })();
  return pending;
}

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/mtproto.json', ['mtproto.json', 'application/json; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/latency.css', ['latency.css', 'text/css; charset=utf-8']]
]);

// 反代环境下 req.headers.host 会被改成内部地址，而浏览器 Origin 是公网域名。
// 同时信任 X-Forwarded-Host，并用 ALLOWED_ORIGINS 兜底，避免误判同源请求。
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost;
  try { originHost = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  const extra = [
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
    'ae02759aa6675b42b.app.workbuddy.host'
  ].map(s => s.trim().toLowerCase()).filter(Boolean);
  if (extra.includes(originHost)) return true;
  const candidates = [req.headers.host, req.headers['x-forwarded-host']]
    .filter(Boolean)
    .flatMap(value => String(value).split(','))
    .map(value => value.trim().split(':')[0].toLowerCase());
  return candidates.includes(originHost);
}

http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'POST' && path === '/api/probe') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!sameOrigin(req)) { res.writeHead(403).end(JSON.stringify({ error: '请通过本站操作' })); return; }
    const alreadyRunning = Boolean(probePending);
    if (!cache?.nodes?.length) { res.writeHead(503).end(JSON.stringify({ error: '节点列表尚未就绪，请稍后重试' })); return; }
    void runProbe();
    res.end(JSON.stringify({ ok: true, started: !alreadyRunning, probing: Boolean(probePending), progress: probeProgress }));
    return;
  }
  if (req.method === 'POST' && path === '/api/mtprobe') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!sameOrigin(req)) { res.writeHead(403).end(JSON.stringify({ error: '请通过本站操作' })); return; }
    if (!mtNodes.length) { res.writeHead(503).end(JSON.stringify({ error: 'MTProto 节点尚未就绪，请稍后重试' })); return; }
    const alreadyRunning = Boolean(mtPending);
    void runMtProbe();
    res.end(JSON.stringify({ ok: true, started: !alreadyRunning, probing: Boolean(mtPending), progress: mtProgress }));
    return;
  }
  if (req.method === 'POST' && (path === '/api/attempts' || path === '/api/feedback')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!sameOrigin(req)) { res.writeHead(403).end(JSON.stringify({ error: '请通过本站提交反馈' })); return; }
      if (!req.headers['content-type']?.startsWith('application/json')) { res.writeHead(415).end(JSON.stringify({ error: '需要 JSON 请求' })); return; }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) { res.writeHead(413).end(JSON.stringify({ error: '请求过大' })); return; }
      }
      const input = JSON.parse(body);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请求格式错误');
      let client = req.headers.cookie?.match(/(?:^|;\s*)tg_client=([a-f0-9-]{36})(?:;|$)/)?.[1];
      if (path === '/api/attempts') {
        client ||= randomUUID();
        res.setHeader('Set-Cookie', `tg_client=${client}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
        let node = applyReports(cache?.nodes || [], allReports()).find(item => item.id === input.id);
        if (!node) {
          const candidates = JSON.parse(await readFile(new URL('./public/mtproto.json', import.meta.url), 'utf8')).nodes;
          const candidate = candidates.find(item => `${item.host}:${item.port}` === input.id && item.status !== 'reported-unavailable');
          if (candidate) node = { id: input.id, link: `https://t.me/proxy?${new URLSearchParams({ server: candidate.host, port: String(candidate.port), secret: candidate.secret })}` };
        }
        if (!node) throw new Error('节点已更新，请刷新列表');
        res.end(JSON.stringify({ token: feedback.start(node, client) }));
      } else {
        await feedback.submit(input.token, client, input.available, input.latencyMs);
        res.end(JSON.stringify({ ok: true }));
      }
    } catch (error) {
      const message = error.code ? '反馈保存失败，请稍后重试' : error instanceof SyntaxError ? '请求格式错误' : error.message;
      res.writeHead(error.code ? 500 : 400).end(JSON.stringify({ error: message }));
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  if (path === '/api/nodes') {
    if ((!cache || Date.now() - cache.fetchedAt > ttl) && Date.now() >= retryAfter) {
      if (cache) void refresh();
      else await refresh();
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!cache) { res.writeHead(503).end(JSON.stringify({ error: '公开节点源暂时无法访问，请稍后重试。' })); return; }
    const nodes = applyProbes(applyReports(rankNodes(cache.nodes), allReports()), probeCache);
    const mt = getMtNodes();
    res.end(JSON.stringify({ ...cache, nodes, mtNodes: mt, domesticAvailable: nodes.filter(node => node.domesticStatus === 'reported-available').length, domesticUnavailable: nodes.filter(node => node.domesticStatus === 'reported-unavailable').length, stale: Date.now() - cache.fetchedAt > ttl, refreshing: Boolean(pending), sourceError: lastError, probeDcs: probeDcs.map(dc => dc.name), probeLastAt, probing: Boolean(probePending), probeProgress, mtLastAt, mtProbing: Boolean(mtPending), mtProgress }));
    return;
  }
  const asset = assets.get(path);
  if (!asset) { res.writeHead(404).end('Not found'); return; }
  try {
    const body = await readFile(new URL(`./public/${asset[0]}`, import.meta.url));
    res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'" });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch { res.writeHead(500).end('Unable to load page'); }
}).listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('TG proxy list listening on port ' + (process.env.PORT || 3000)));

setTimeout(() => { void loadMtNodes().then(() => void runMtProbe()); }, 0);
setTimeout(() => { void refresh().then(() => void runProbe()); }, 0);
setInterval(() => { if (Date.now() >= retryAfter) void refresh(); }, ttl).unref();
setInterval(() => { void runProbe(); }, ttl).unref();
setInterval(() => { void runMtProbe(); }, ttl).unref();
