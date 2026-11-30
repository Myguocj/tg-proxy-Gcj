import net from 'node:net';
import crypto from 'node:crypto';

// MTProto 探测标准（对齐 SOCKS5 的反假思路，但判据经过公网实测校准）：
// 1) 延迟：多轮 TCP 握手取最小 RTT —— 最小往返最能反映链路质量，抖动作为辅助信息。
// 2) 反假：真 MTProxy / 假代理在收到 obfuscated2 握手后都可能静默保持，
//    故「错误 secret 必断开」在公网不可靠。可靠的假信号是服务端返回 banner 数据
//    （HTTP/SSH 等服务特征）。错误 secret 哨兵作为辅助信号记录，不单独判假。

const PROTOCOL_TAG = 0xefefefef; // intermediate transport

export function parseSecretHex(secret) {
  if (typeof secret !== 'string') return null;
  const hex = secret.replace(/^(ee|dd)/i, '').slice(0, 32);
  return /^[0-9a-f]{32}$/i.test(hex) ? hex.toLowerCase() : null;
}

// 64 字节 obfuscated2 握手：前 56 字节明文（8..40 keySeed，40..56 IV），
// 后 8 字节用 AES-256-CTR(key=SHA256(keySeed‖secret), iv) 加密 protocol tag + DC。
export function buildHandshake(secretHex) {
  const buf = crypto.randomBytes(64);
  if (buf[0] === 0) buf[0] = 0xef;
  const keySeed = buf.subarray(8, 40);
  const iv = buf.subarray(40, 56);
  const secret = Buffer.from(secretHex, 'hex');
  const key = crypto.createHash('sha256').update(Buffer.concat([keySeed, secret])).digest();
  const tail = Buffer.alloc(8);
  tail.writeUInt32BE(PROTOCOL_TAG, 0);
  tail.writeUInt16BE(0, 4);
  buf[62] = crypto.randomBytes(1)[0];
  buf[63] = crypto.randomBytes(1)[0];
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  return Buffer.concat([buf.subarray(0, 56), Buffer.concat([cipher.update(tail), cipher.final()])]);
}

export function verifyHandshake(handshake, secretHex) {
  if (!Buffer.isBuffer(handshake) || handshake.length < 64 || !secretHex) return false;
  const keySeed = handshake.subarray(8, 40);
  const iv = handshake.subarray(40, 56);
  const secret = Buffer.from(secretHex, 'hex');
  const key = crypto.createHash('sha256').update(Buffer.concat([keySeed, secret])).digest();
  const decipher = crypto.createDecipheriv('aes-256-ctr', key, iv);
  const plain = Buffer.concat([decipher.update(handshake.subarray(56, 64)), decipher.final()]);
  return plain.readUInt32BE(0) === PROTOCOL_TAG;
}

function sentinelSecret(secretHex) {
  return (secretHex[0] === '0' ? 'f' : '0') + secretHex.slice(1);
}

// 单次握手采样：记录 TCP 建连耗时、是否收到服务端数据、是否被服务端主动断开。
function handshakeProbe(node, secretHex, timeoutMs) {
  return new Promise(resolve => {
    const started = performance.now();
    const socket = net.createConnection({ host: node.host, port: node.port });
    let done = false, connectMs = null, gotData = false;
    const finish = result => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ ...result, connectMs, gotData });
    };
    const timer = setTimeout(() => finish({ reason: 'timeout', rejected: false }), timeoutMs);
    socket.on('connect', () => {
      connectMs = Math.max(1, Math.round(performance.now() - started));
      socket.write(buildHandshake(secretHex));
    });
    socket.on('data', () => { gotData = true; });
    socket.on('error', () => finish({ reason: connectMs !== null ? 'server-reset' : 'connect-error', rejected: connectMs !== null }));
    socket.on('close', () => { if (!done) finish({ reason: connectMs !== null ? 'server-close' : 'connect-closed', rejected: connectMs !== null }); });
  });
}

// 单节点探测：多轮采样取最小 RTT + banner 反假。
export async function probeMtNode(node, options = {}) {
  const { timeoutMs = 2500, rounds = 3, now = Date.now() } = options;
  const checkedAt = new Date(now).toISOString();
  const secretHex = parseSecretHex(node.secret);
  if (!secretHex) {
    return { ok: false, fake: false, latencyMs: null, checkedAt, error: 'invalid-secret', sentinelRejected: false };
  }

  const samples = [];
  let gotData = false;
  let rejectedCount = 0;
  for (let i = 0; i < rounds; i++) {
    const r = await handshakeProbe(node, secretHex, timeoutMs);
    if (r.connectMs !== null) samples.push(r.connectMs);
    if (r.gotData) gotData = true;
    if (r.rejected) rejectedCount++;
    if (gotData) break; // 已发现 banner，提前判定为假。
  }

  // 错误 secret 哨兵：仅作辅助信号（记录服务端是否做了协议拒绝）。
  const sentinel = gotData ? { rejected: false, gotData: false } : await handshakeProbe(node, sentinelSecret(secretHex), timeoutMs);
  if (sentinel.gotData) gotData = true;

  if (!samples.length) {
    return { ok: false, fake: false, latencyMs: null, checkedAt, error: 'unreachable', sentinelRejected: false };
  }

  // 反假：服务端返回 banner 数据 → 非 MTProxy 服务，判为疑似虚假。
  if (gotData) {
    return { ok: false, fake: true, latencyMs: null, checkedAt, error: 'suspected-fake', sentinelRejected: sentinel.rejected, suspiciousData: true };
  }

  // 延迟判定优化：取多轮最小 RTT，抖动 = 最大 - 最小。
  const sorted = [...samples].sort((a, b) => a - b);
  const latencyMs = sorted[0];
  const jitterMs = sorted.at(-1) - sorted[0];
  return {
    ok: true,
    fake: false,
    latencyMs,
    jitterMs,
    rounds: samples.length,
    checkedAt,
    error: null,
    sentinelRejected: sentinel.rejected,
    suspiciousData: false,
    rejectedCount
  };
}

export function parseMtNodes(payload) {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes.map(node => ({
    id: `${node.host}:${node.port}`,
    host: node.host,
    port: Number(node.port),
    secret: node.secret,
    protocol: 'MTProto',
    link: `https://t.me/proxy?${new URLSearchParams({ server: node.host, port: String(node.port), secret: node.secret })}`,
    status: node.status || 'unverified'
  })) : [];
  return { nodes, updatedAt: payload?.updatedAt || null, source: payload?.source || null };
}

export async function probeMtAll(nodes, options = {}) {
  const { concurrency = 15, onProgress, deadlineMs = Infinity } = options;
  const results = new Map();
  const total = nodes.length;
  let cursor = 0, done = 0;
  if (typeof onProgress === 'function') onProgress(done, total);
  // 节点级硬超时封顶，避免单个节点拖垮整批。
  const nodeTimeoutMs = Math.max(1000, Math.min((options.timeoutMs || 3000) * (options.rounds || 3) + 1500, 8000));
  async function probeOne(node) {
    let timer;
    const guard = new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, fake: false, latencyMs: null, checkedAt: new Date().toISOString(), error: 'node-timeout', sentinelRejected: false }), nodeTimeoutMs); });
    try { return await Promise.race([probeMtNode(node, options), guard]); }
    finally { clearTimeout(timer); }
  }
  async function worker() {
    while (cursor < nodes.length && Date.now() < deadlineMs) {
      const node = nodes[cursor++];
      let result;
      try { result = await probeOne(node); }
      catch (error) { result = { ok: false, fake: false, latencyMs: null, checkedAt: new Date().toISOString(), error: error.message, sentinelRejected: false }; }
      results.set(node.id, result);
      done++;
      if (typeof onProgress === 'function') onProgress(done, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length || 1) }, worker));
  return results;
}
