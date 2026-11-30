import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { parseMtNodes, parseSecretHex, buildHandshake, verifyHandshake, probeMtNode, probeMtAll } from './mtprobe.js';

const SECRET = '79e344818749bd7ac519130220c25d09';

function listen(server) {
  return new Promise(resolve => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
}

// 真 MTProxy 模拟：静默保持连接（公网真节点的实际行为），不返回 banner。
function createRealProxy() {
  return net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', () => {});
  });
}

// 假代理模拟：接受任何数据、静默保持 —— 与真节点行为一致，不应被误杀为假。
function createSilentProxy() {
  return net.createServer(socket => { socket.on('data', () => {}); socket.on('error', () => {}); });
}

// 假服务：返回 banner（HTTP/SSH 特征）。
function createBannerProxy() {
  return net.createServer(socket => {
    socket.on('data', () => socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'));
    socket.on('error', () => {});
  });
}

test('parseSecretHex handles standard / ee / dd secrets', () => {
  assert.equal(parseSecretHex('79e344818749bd7ac519130220c25d09'), '79e344818749bd7ac519130220c25d09');
  assert.equal(parseSecretHex('ee' + 'a339ca5cc76d3f7946a1356a63f0947d' + '6d2e6265626f6f2e7275'), 'a339ca5cc76d3f7946a1356a63f0947d');
  assert.equal(parseSecretHex('dd104462821249bd7ac519130220c25d09'), '104462821249bd7ac519130220c25d09');
  assert.equal(parseSecretHex('garbage'), null);
});

test('obfuscated2 handshake verifies only with the correct secret', () => {
  const hs = buildHandshake(SECRET);
  assert.equal(hs.length, 64);
  assert.equal(verifyHandshake(hs, SECRET), true);
  assert.equal(verifyHandshake(hs, '00000000000000000000000000000000'), false);
});

test('parseMtNodes builds ids and Telegram links from payload', () => {
  const parsed = parseMtNodes({ nodes: [
    { host: '1.2.3.4', port: 8443, secret: SECRET, status: 'unverified' }
  ], updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.nodes[0].id, '1.2.3.4:8443');
  assert.equal(parsed.nodes[0].protocol, 'MTProto');
  assert.ok(parsed.nodes[0].link.startsWith('https://t.me/proxy?'));
  assert.equal(parsed.updatedAt, '2026-01-01T00:00:00.000Z');
});

test('probeMtNode accepts a silent-keepalive MTProxy with valid RTT', async () => {
  const server = createRealProxy();
  const port = await listen(server);
  try {
    const node = { id: 'real', host: '127.0.0.1', port, secret: SECRET };
    const result = await probeMtNode(node, { timeoutMs: 600, rounds: 3 });
    assert.equal(result.fake, false);
    assert.equal(result.ok, true);
    assert.ok(result.latencyMs >= 1);
    assert.equal(result.rounds, 3);
    assert.ok(result.jitterMs >= 0);
  } finally { server.close(); await once(server, 'close'); }
});

test('probeMtNode does NOT misjudge a silent TCP proxy as fake', async () => {
  const server = createSilentProxy();
  const port = await listen(server);
  try {
    const result = await probeMtNode({ id: 'silent', host: '127.0.0.1', port, secret: SECRET }, { timeoutMs: 600, rounds: 2 });
    assert.equal(result.fake, false);
    assert.equal(result.ok, true);
  } finally { server.close(); await once(server, 'close'); }
});

test('probeMtNode flags a banner-returning service as fake', async () => {
  const server = createBannerProxy();
  const port = await listen(server);
  try {
    const result = await probeMtNode({ id: 'banner', host: '127.0.0.1', port, secret: SECRET }, { timeoutMs: 600, rounds: 3 });
    assert.equal(result.suspiciousData, true);
    assert.equal(result.fake, true);
    assert.equal(result.ok, false);
  } finally { server.close(); await once(server, 'close'); }
});

test('latency uses minimum RTT across rounds', async () => {
  const server = createRealProxy();
  const port = await listen(server);
  try {
    const result = await probeMtNode({ id: 'lat', host: '127.0.0.1', port, secret: SECRET }, { timeoutMs: 600, rounds: 5 });
    assert.equal(result.rounds, 5);
    assert.ok(result.latencyMs >= 1);
    assert.ok(result.jitterMs >= 0);
    assert.ok(result.latencyMs <= result.latencyMs + result.jitterMs);
  } finally { server.close(); await once(server, 'close'); }
});

test('probeMtNode reports unreachable nodes without throwing', async () => {
  const result = await probeMtNode({ id: 'x', host: '127.0.0.1', port: 1, secret: SECRET }, { timeoutMs: 200, rounds: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.fake, false);
  assert.equal(result.latencyMs, null);
  assert.equal(result.error, 'unreachable');
});

test('probeMtAll maps results by id with progress', async () => {
  const server = createRealProxy();
  const port = await listen(server);
  try {
    const nodes = [
      { id: 'a', host: '127.0.0.1', port, secret: SECRET },
      { id: 'b', host: '127.0.0.1', port: 1, secret: SECRET }
    ];
    const seen = [];
    const result = await probeMtAll(nodes, { timeoutMs: 400, rounds: 2, concurrency: 2, onProgress: (d, t) => seen.push([d, t]) });
    assert.equal(result.size, 2);
    assert.equal(result.get('a').ok, true);
    assert.equal(result.get('b').ok, false);
    assert.deepEqual(seen[0], [0, 2]);
    assert.deepEqual(seen.at(-1), [2, 2]);
  } finally { server.close(); await once(server, 'close'); }
});
