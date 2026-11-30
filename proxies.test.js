import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProxies, parseMeasuredProxies, rankNodes, applyReports, applyProbes } from './proxies.js';
import { reports } from './reports.js';

test('filters invalid, masked, private and duplicate addresses', () => {
  const result = parseProxies('socks5://8.8.8.8:1080\nsocks5://8.8.8.8:1080\nsocks5://46.2.X.1:1080\nsocks5://127.0.0.1:1080\nsocks5://8.8.4.4:99999\nhttp://8.8.4.4:80\nsocks5://10.0.0.1:80\nsocks5://100.64.1.2:80');
  assert.equal(result.nodes.length, 1);
  assert.equal(result.rejected, 7);
});

test('domestic user reports override source ranking and expire after 24 hours', () => {
  const now = Date.parse('2026-11-26T18:00:00Z');
  const nodes = parseProxies(reports.map(report => `socks5://${report.id}`).join('\n')).nodes;
  const result = applyReports(nodes.reverse(), reports, now);
  assert.equal(result[0].id, '31.44.5.192:1081');
  assert.equal(result[0].domesticLatencyMs, 503);
  assert.equal(result.filter(node => node.domesticStatus === 'reported-unavailable').length, 6);
  assert.ok(applyReports(nodes, reports, now + 25 * 60 * 60 * 1000).every(node => node.domesticStatus === 'unverified' && node.domesticLatencyMs === null));
  assert.ok(applyReports(nodes, [{ id: nodes[0].id, available: true, latencyMs: -1, receivedAt: reports[0].receivedAt }], now).every(node => node.domesticStatus === 'unverified'));
});

test('user supplied Telegram links work independently of public sources', () => {
  const nodes = applyReports([], reports, Date.parse('2026-11-26T19:00:00Z'));
  const available = nodes.filter(node => node.domesticStatus === 'reported-available');
  assert.equal(available.length, 11);
  assert.deepEqual(available.slice(0, 7).map(node => node.domesticLatencyMs), [170, 196, 200, 230, 287, 312, 322]);
  const mtproto = available.find(node => node.protocol === 'MTProto');
  assert.equal(mtproto.id, '34.87.158.150:12432');
  assert.equal(mtproto.link, reports.find(report => report.id === mtproto.id).link);
  assert.equal(available.filter(node => node.host === '171.253.90.204').length, 2);
});

test('measured source rejects stale, invalid and future measurements', () => {
  const now = Date.parse('2026-11-26T18:00:00Z');
  const valid = { ip: '8.8.8.8', port: 1080, protocol: 'socks5', latencyMs: 120, uptimePct: 99, lastCheckedAt: '2026-11-26T17:00:00Z' };
  const result = parseMeasuredProxies({ rows: [valid, { ...valid, latencyMs: -1 }, { ...valid, latencyMs: '120' }, { ...valid, lastCheckedAt: '2026-11-25T17:00:00Z' }, { ...valid, lastCheckedAt: '2026-11-27T17:00:00Z' }, { ...valid, ip: '127.0.0.1' }, null] }, now);
  assert.equal(result.nodes.length, 1);
  assert.equal(result.rejected, 6);
  assert.equal(result.nodes[0].latencyMs, 120);
  assert.equal(result.nodes[0].uptimePct, 99);
});

test('ranking deduplicates, expires measurements and prioritizes the fastest seven', () => {
  const now = Date.parse('2026-11-26T18:00:00Z');
  const measured = parseMeasuredProxies({ rows: Array.from({ length: 9 }, (_, i) => ({ ip: `8.8.8.${i + 1}`, port: 1080, protocol: 'socks5', latencyMs: 900 - i * 100, lastCheckedAt: '2026-11-26T17:00:00Z' })) }, now).nodes;
  const unknown = parseProxies('socks5://8.8.8.9:1080\nsocks5://1.1.1.1:1080').nodes;
  const nodes = rankNodes([...unknown, ...measured], now);
  assert.equal(nodes.length, 10);
  assert.deepEqual(nodes.slice(0, 7).map(node => node.latencyMs), [100, 200, 300, 400, 500, 600, 700]);
  assert.equal(nodes.at(-1).latencyMs, null);
  assert.ok(rankNodes(nodes, now + 7 * 60 * 60 * 1000).every(node => node.latencyMs === null));
});

test('TG DC probe latency dominates candidate ranking and domestic reports stay first', () => {
  const now = Date.parse('2026-11-27T03:00:00Z');
  const recent = new Date(now).toISOString();
  const nodes = parseProxies('socks5://1.1.1.1:1080\nsocks5://2.2.2.2:1080\nsocks5://3.3.3.3:1080').nodes;
  const probes = new Map([
    ['1.1.1.1:1080', { ok: true, latencyMs: 400, checkedAt: recent, dc: '149.154.167.51:443' }],
    ['2.2.2.2:1080', { ok: true, latencyMs: 120, checkedAt: recent, dc: '149.154.167.51:443' }],
    ['3.3.3.3:1080', { ok: false, latencyMs: null, checkedAt: recent, error: 'timeout@connect' }]
  ]);
  const ranked = applyProbes(nodes, probes, now);
  assert.deepEqual(ranked.map(node => node.id), ['2.2.2.2:1080', '1.1.1.1:1080', '3.3.3.3:1080']);
  assert.equal(ranked[0].tgLatencyMs, 120);
  assert.equal(ranked[0].tgProbeDc, '149.154.167.51:443');
  assert.equal(ranked[2].tgLatencyMs, null);
  assert.equal(ranked[2].tgProbeError, 'timeout@connect');
});

test('stale or failed probes fall back to source latency without misclassifying', () => {
  const now = Date.parse('2026-11-27T03:00:00Z');
  const old = new Date(now - 31 * 60 * 1000).toISOString();
  const nodes = parseProxies('socks5://1.1.1.1:1080\nsocks5://2.2.2.2:1080').nodes;
  const probes = new Map([
    ['1.1.1.1:1080', { ok: true, latencyMs: 50, checkedAt: old }],
    ['2.2.2.2:1080', { ok: false, latencyMs: 90, checkedAt: new Date(now).toISOString(), error: 'auth-rejected' }]
  ]);
  const ranked = applyProbes(nodes, probes, now);
  assert.ok(ranked.every(node => node.tgLatencyMs === null));
  assert.equal(ranked[1].tgProbeError, 'auth-rejected');
});

test('preserves metadata and actual credentials and sorts by source recency', () => {
  const result = parseProxies('# 代理列表更新时间: 2026-11-27 01:00:06\nsocks5://8.8.8.8:1080 入库时间：11-26 11:00 [机房] 德国\nsocks5://alice:p%40ss@1.1.1.1:1080 入库时间：11-27 00:21 [家宽] [原生IP] 新加坡');
  assert.equal(result.nodes[0].host, '1.1.1.1');
  assert.equal(result.nodes[0].location, '新加坡');
  assert.equal(result.nodes[0].native, true);
  assert.equal(result.sourceUpdatedAt, '2026-11-27 01:00:06');
  assert.equal(new URL(result.nodes[0].link).searchParams.get('pass'), 'p@ss');
  assert.equal(new URL(result.nodes[1].link).searchParams.has('user'), false);
});
