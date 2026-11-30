import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createFeedbackStore } from './feedback.js';
import { applyReports, parseProxies } from './proxies.js';

const node = parseProxies('socks5://alice:p%40ss@8.8.8.8:1080').nodes[0];
const now = Date.now();
async function store() {
  const directory = pathToFileURL(`${await mkdtemp('/tmp/opencode/tg-feedback-')}/`);
  return { directory, feedback: await createFeedbackStore(directory) };
}

test('feedback survives restart and preserves credentials and ranking', async () => {
  const { directory, feedback } = await store();
  await feedback.submit(feedback.start(node, 'a', now), 'a', true, 123, now);
  const restored = await createFeedbackStore(directory);
  const ranked = applyReports([], restored.reports(now), now);
  assert.equal(ranked[0].domesticLatencyMs, 123);
  assert.equal(ranked[0].domesticStatus, 'reported-available');
  assert.equal(ranked[0].link, node.link);
  assert.equal(restored.reports(now + 25 * 60 * 60 * 1000).length, 0);
});

test('feedback requires a valid unexpired single use attempt and measured latency', async () => {
  const { feedback } = await store();
  const token = feedback.start(node, 'a', now);
  await assert.rejects(feedback.submit(token, 'b', true, 100, now));
  for (const latency of [null, 0, -1, 60001, 1.5, '100']) await assert.rejects(feedback.submit(token, 'a', true, latency, now));
  await assert.rejects(feedback.submit(token, 'a', true, 100, now + 31 * 60 * 1000));
  await feedback.submit(token, 'a', true, 100, now);
  await assert.rejects(feedback.submit(token, 'a', true, 100, now));
});

test('latest browser feedback replaces its vote, majority and median drive ranking', async () => {
  const { feedback } = await store();
  await Promise.all(['a', 'b', 'c'].map((client, i) => feedback.submit(feedback.start(node, client, now), client, true, [100, 900, 200][i], now)));
  assert.equal(feedback.reports(now)[0].latencyMs, 200);
  await feedback.submit(feedback.start(node, 'c', now), 'c', false, null, now + 1);
  assert.equal(feedback.reports(now + 1)[0].latencyMs, 500);
  assert.equal(feedback.reports(now + 1)[0].reportCount, 3);
  await feedback.submit(feedback.start(node, 'b', now), 'b', false, null, now + 2);
  assert.equal(feedback.reports(now + 2)[0].available, false);
  assert.equal(applyReports([node], feedback.reports(now + 2), now + 2)[0].domesticStatus, 'reported-unavailable');
});

test('equal votes use latest result and expired votes leave the median', async () => {
  const { feedback } = await store();
  await feedback.submit(feedback.start(node, 'a', now), 'a', true, 100, now);
  const later = now + 23 * 60 * 60 * 1000;
  await feedback.submit(feedback.start(node, 'b', later), 'b', false, null, later);
  assert.equal(feedback.reports(later)[0].available, false);
  await feedback.submit(feedback.start(node, 'b', later), 'b', true, 300, later + 1);
  assert.equal(feedback.reports(later + 1)[0].latencyMs, 200);
  assert.equal(feedback.reports(now + 25 * 60 * 60 * 1000)[0].latencyMs, 300);
});
