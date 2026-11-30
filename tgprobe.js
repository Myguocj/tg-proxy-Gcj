import net from 'node:net';

// Telegram 官方文档列出的生产环境 DC。探测覆盖全部 DC，避免单 DC 误判。
export const TG_DCS = [
  { name: 'DC1', host: '149.154.175.53' },
  { name: 'DC2', host: '149.154.167.51' },
  { name: 'DC3', host: '149.154.175.100' },
  { name: 'DC4', host: '149.154.167.91' },
  { name: 'DC5', host: '91.108.56.130' }
];
export const DEFAULT_DC = TG_DCS[1];
export const PROBE_TTL = 30 * 60 * 1000;
// 哨兵：合法 DNS 语法但必然不存在的主机。真代理会拒绝，假代理会回成功。
const SENTINEL = 'this-host-does-not-exist.invalid';

export function parseDc(value) {
  if (!value || typeof value !== 'string') return DEFAULT_DC;
  const match = value.trim().match(/^([^:]+):(\d{1,5})$/);
  if (!match) return DEFAULT_DC;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return DEFAULT_DC;
  return { host: match[1], port };
}

function credentials(node) {
  try {
    const url = new URL(node.link || '');
    if (url.protocol !== 'tg:' || url.hostname !== 'socks') return { user: '', pass: '' };
    return { user: url.searchParams.get('user') || '', pass: url.searchParams.get('pass') || '' };
  } catch {
    return { user: '', pass: '' };
  }
}

function parseIpv4(host) {
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

// SOCKS5 CONNECT 到目标，返回握手耗时。target 可为 IPv4 或哨兵主机名。
function socksConnect(node, target, targetPort, timeoutMs) {
  return new Promise(resolve => {
    const started = performance.now();
    const { user, pass } = credentials(node);
    const hasAuth = !!(user || pass);
    const socket = net.createConnection({ host: node.host, port: node.port });
    let phase = 'connect', offset = 0, done = false, buf = Buffer.alloc(0);
    let timer;

    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const latencyMs = Math.round(performance.now() - started);
      socket.destroy();
      resolve({ ok, latencyMs: ok ? latencyMs : null, error: error || null, phase, target: `${target}:${targetPort}` });
    };

    timer = setTimeout(() => finish(false, `timeout@${phase}`), timeoutMs);
    socket.setTimeout(timeoutMs, () => finish(false, `timeout@${phase}`));
    socket.on('error', error => finish(false, error.code || error.message));

    const sendConnect = () => {
      phase = 'connect';
      const ip = parseIpv4(target);
      const payload = ip
        ? Buffer.from(ip)
        : Buffer.concat([Buffer.from([target.length]), Buffer.from(target)]);
      const port = Buffer.alloc(2);
      port.writeUInt16BE(targetPort);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, ip ? 1 : 3]), payload, port]));
    };

    socket.on('connect', () => {
      phase = 'greeting';
      socket.write(hasAuth ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]));
    });

    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (!done) {
        if (phase === 'greeting') {
          if (buf.length - offset < 2) break;
          const method = buf[offset + 1];
          offset += 2;
          if (method === 0xff) { finish(false, 'no-acceptable-auth'); break; }
          if (method === 0x02) {
            phase = 'auth';
            const u = Buffer.from(user), p = Buffer.from(pass);
            socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
          } else {
            sendConnect();
          }
        } else if (phase === 'auth') {
          if (buf.length - offset < 2) break;
          const status = buf[offset + 1];
          offset += 2;
          if (status !== 0) { finish(false, 'auth-rejected'); break; }
          sendConnect();
        } else if (phase === 'connect') {
          if (buf.length - offset < 4) break;
          const rep = buf[offset + 1];
          offset += 4;
          if (rep !== 0) { finish(false, `dc-rejected-${rep}`); break; }
          finish(true);
          break;
        } else {
          break;
        }
      }
    });
  });
}

// 单 DC 探测（对外兼容）。
export function probeTg(node, dc = DEFAULT_DC, timeoutMs = 5000) {
  return socksConnect(node, dc.host, dc.port || 443, timeoutMs).then(r => ({ ...r, dc: `${dc.host}:${dc.port || 443}`, protocol: 'socks5' }));
}

// 新标准：先做哨兵反假检测，再对所有 DC 做 SOCKS5 探测，取最快可达。
export async function probeNode(node, options = {}) {
  const { dcs = TG_DCS, timeoutMs = 5000, now = Date.now() } = options;
  const checkedAt = new Date(now).toISOString();

  // 哨兵：真 SOCKS5 代理解析不到该域名会拒绝（reply≠0）；假代理会对任何目标回 0。
  const sentinel = await socksConnect(node, SENTINEL, 443, timeoutMs);
  if (sentinel.ok) {
    return {
      ok: false, latencyMs: null, dc: null, protocol: 'socks5', fake: true,
      checkedAt, attempts: [{ dc: `${SENTINEL}:443`, protocol: 'socks5', ok: true, latencyMs: sentinel.latencyMs, error: 'sentinel-accepted' }],
      error: 'suspected-fake-proxy'
    };
  }

  const attempts = [];
  const tasks = dcs.map(dc => socksConnect(node, dc.host, 443, timeoutMs).then(result => {
    attempts.push({ dc: `${dc.name}(${dc.host}:443)`, protocol: 'socks5', ok: result.ok, latencyMs: result.latencyMs, error: result.error });
  }));
  await Promise.all(tasks);

  const ok = attempts.filter(item => item.ok).sort((a, b) => a.latencyMs - b.latencyMs);
  const best = ok[0];
  return {
    ok: Boolean(best),
    latencyMs: best?.latencyMs ?? null,
    dc: best?.dc ?? null,
    protocol: 'socks5',
    fake: false,
    checkedAt,
    attempts,
    error: best ? null : attempts[0]?.error || 'unreachable'
  };
}

// 并发受限地批量探测，结果按 node.id 索引。
export async function probeAll(nodes, options = {}) {
  const { concurrency = 10, now = Date.now(), onProgress, deadlineMs = Infinity } = options;
  const results = new Map();
  const total = nodes.length;
  let cursor = 0;
  let done = 0;
  if (typeof onProgress === 'function') onProgress(done, total);

  // 节点级硬超时：单节点最坏要连 6 次（哨兵+5DC），必须封顶，否则拖垮整批。
  const nodeTimeoutMs = Math.max(1000, Math.min(options.timeoutMs || 5000, 6000));
  async function probeOne(node) {
    let timer;
    const guard = new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, latencyMs: null, checkedAt: new Date().toISOString(), error: 'node-timeout', attempts: [], fake: false }), nodeTimeoutMs); });
    try { return await Promise.race([probeNode(node, options), guard]); }
    finally { clearTimeout(timer); }
  }
  async function worker() {
    while (cursor < nodes.length && Date.now() < deadlineMs) {
      const node = nodes[cursor++];
      let result;
      try {
        result = await probeOne(node);
      } catch (error) {
        result = { ok: false, latencyMs: null, checkedAt: new Date(now).toISOString(), error: error.message, attempts: [], fake: false };
      }
      results.set(node.id, result);
      done++;
      if (typeof onProgress === 'function') onProgress(done, total);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length || 1) }, worker));
  return results;
}
