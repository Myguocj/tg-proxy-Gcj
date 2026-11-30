import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const day = 24 * 60 * 60 * 1000;

export async function createFeedbackStore(directory) {
  const file = new URL('reports.json', directory);
  let entries = [];
  try {
    entries = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error('Invalid feedback data');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const attempts = new Map();
  let writing = Promise.resolve();
  return {
    start(node, client, now = Date.now()) {
      for (const [key, value] of attempts) if (now - value.createdAt > 30 * 60 * 1000) attempts.delete(key);
      if (attempts.size >= 10000) throw new Error('当前反馈繁忙，请稍后重试');
      const token = randomUUID();
      attempts.set(token, { id: node.id, link: node.link, client, createdAt: now });
      return token;
    },
    submit(token, client, available, latencyMs, now = Date.now()) {
      const operation = writing.then(async () => {
        const attempt = attempts.get(token);
        if (!attempt || attempt.client !== client || now - attempt.createdAt > 30 * 60 * 1000) throw new Error('反馈已过期，请重新点击连接');
        if (typeof available !== 'boolean' || available && (!Number.isInteger(latencyMs) || latencyMs < 1 || latencyMs > 60000)) throw new Error('请输入 1 至 60000 的整数延迟（ms）');
        const next = entries.filter(entry => now - Date.parse(entry.receivedAt) <= day && !(entry.id === attempt.id && entry.client === client));
        next.push({ id: attempt.id, link: attempt.link, client, available, latencyMs: available ? latencyMs : null, receivedAt: new Date(now).toISOString() });
        await mkdir(directory, { recursive: true });
        await writeFile(new URL('reports.json.tmp', directory), JSON.stringify(next), { mode: 0o600 });
        await rename(new URL('reports.json.tmp', directory), file);
        entries = next;
        attempts.delete(token);
      });
      writing = operation.catch(() => {});
      return operation;
    },
    reports(now = Date.now()) {
      const grouped = new Map();
      for (const entry of entries) {
        if (now - Date.parse(entry.receivedAt) > day || Date.parse(entry.receivedAt) > now) continue;
        const group = grouped.get(entry.id) || [];
        group.push(entry);
        grouped.set(entry.id, group);
      }
      return [...grouped.values()].map(group => {
        group.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
        const successful = group.filter(entry => entry.available);
        const available = successful.length * 2 === group.length ? group[0].available : successful.length * 2 > group.length;
        const latencies = successful.map(entry => entry.latencyMs).sort((a, b) => a - b);
        const middle = Math.floor(latencies.length / 2);
        const latencyMs = available ? Math.round(latencies.length % 2 ? latencies[middle] : (latencies[middle - 1] + latencies[middle]) / 2) : null;
        return { id: group[0].id, link: group[0].link, receivedAt: group[0].receivedAt, available, latencyMs, reportCount: group.length };
      });
    }
  };
}
