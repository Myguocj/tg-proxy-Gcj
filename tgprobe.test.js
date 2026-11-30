import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { probeTg, probeNode, probeAll, parseDc, DEFAULT_DC, TG_DCS } from './tgprobe.js';

const dc = { host: '149.154.167.51', port: 443 };

// mockProxy 按 SOCKS5 协议答复。sentinelReject=false 时对所有目标回 0（模拟假代理）。
function mockProxy({ auth = false, reject = false, drop = false, sentinelReject = true } = {}) {
  const server = net.createServer(socket => {
    let stage = 'greeting', target = '';
    socket.on('data', chunk => {
      if (drop) return;
      if (stage === 'greeting') {
        stage = auth ? 'auth' : 'connect';
        socket.write(Buffer.from(auth ? [5, 2] : [5, 0]));
      } else if (stage === 'auth') {
        stage = 'connect';
        socket.write(Buffer.from([1, 0]));
      } else if (stage === 'connect') {
        if (chunk.length >= 5) {
          const atyp = chunk[3];
          if (atyp === 3) {
            const len = chunk[4];
            target = chunk.slice(5, 5 + len).toString();
          }
        }
        const isSentinel = target.includes('does-not-exist');
        const shouldReject = reject || (sentinelReject && isSentinel);
        socket.write(Buffer.from([5, shouldReject ? 4 : 0, 0, 1, 1, 1, 1, 1, 0, 80]));
        socket.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  return server;
}

async function withServer(options, fn) {
  const server = mockProxy(options);
  await once(server, 'listening');
  const port = server.address().port;
  try {
    await fn(port);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('parseDc validates host:port and falls back to default', () => {
  assert.deepEqual(parseDc('91.108.56.130:443'), { host: '91.108.56.130', port: 443 });
  assert.deepEqual(parseDc('149.154.175.53'), DEFAULT_DC);
  assert.deepEqual(parseDc('x:99999'), DEFAULT_DC);
  assert.equal(TG_DCS.length, 5);
});

test('probeTg completes SOCKS5 no-auth handshake and returns RTT', async () => {
  await withServer({}, async port => {
    const result = await probeTg({ host: '127.0.0.1', port, link: 'tg://socks?server=127.0.0.1' }, dc, 2000);
    assert.equal(result.ok, true);
    assert.equal(result.protocol, 'socks5');
    assert.ok(result.latencyMs >= 0);
    assert.equal(result.dc, '149.154.167.51:443');
  });
});

test('probeTg supports username/password authentication', async () => {
  await withServer({ auth: true }, async port => {
    const link = 'tg://socks?server=127.0.0.1&user=alice&pass=p%40ss';
    const result = await probeTg({ host: '127.0.0.1', port, link }, dc, 2000);
    assert.equal(result.ok, true);
  });
});

test('probeTg reports rejection and timeout without throwing', async () => {
  await withServer({ reject: true }, async port => {
    const result = await probeTg({ host: '127.0.0.1', port }, dc, 2000);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'dc-rejected-4');
    assert.equal(result.latencyMs, null);
  });
  await withServer({ drop: true }, async port => {
    const result = await probeTg({ host: '127.0.0.1', port }, dc, 120);
    assert.equal(result.ok, false);
    assert.ok(result.error.startsWith('timeout@'));
  });
});

test('probeNode takes fastest DC and records per-DC attempts', async () => {
  await withServer({}, async port => {
    const result = await probeNode({ host: '127.0.0.1', port }, { dcs: [TG_DCS[1], TG_DCS[4]], timeoutMs: 1500 });
    assert.equal(result.ok, true);
    assert.equal(result.fake, false);
    assert.equal(result.attempts.length, 2);
    assert.ok(result.attempts.every(a => a.protocol === 'socks5' && a.ok));
  });
});

test('probeNode flags fake proxies that accept the sentinel host', async () => {
  await withServer({ sentinelReject: false }, async port => {
    const result = await probeNode({ host: '127.0.0.1', port }, { dcs: [TG_DCS[1]], timeoutMs: 1500 });
    assert.equal(result.ok, false);
    assert.equal(result.fake, true);
    assert.equal(result.error, 'suspected-fake-proxy');
    assert.equal(result.attempts.length, 1);
  });
});

test('probeAll maps results by node id', async () => {
  await withServer({}, async port => {
    const nodes = [{ id: 'a', host: '127.0.0.1', port }, { id: 'b', host: '127.0.0.1', port }];
    const result = await probeAll(nodes, { dcs: [TG_DCS[1]], timeoutMs: 1500, concurrency: 2 });
    assert.equal(result.size, 2);
    assert.equal(result.get('a').ok, true);
    assert.equal(result.get('b').ok, true);
  });
});

test('probeAll reports progress from 0 to total', async () => {
  await withServer({}, async port => {
    const nodes = [1, 2, 3, 4].map(i => ({ id: `n${i}`, host: '127.0.0.1', port }));
    const seen = [];
    await probeAll(nodes, { dcs: [TG_DCS[1]], timeoutMs: 1500, concurrency: 2, onProgress: (done, total) => seen.push([done, total]) });
    assert.deepEqual(seen[0], [0, 4]);
    assert.deepEqual(seen.at(-1), [4, 4]);
    assert.ok(seen.every(([done, total]) => total === 4 && done >= 0 && done <= 4));
  });
});
