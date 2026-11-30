import { isIP } from 'node:net';

export function parseProxies(text) {
  const nodes = new Map();
  let rejected = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = line.trim().match(/^(socks5:\/\/\S+)\s*(.*)$/i);
    if (!match) { rejected++; continue; }
    try {
      const url = new URL(match[1]);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const port = Number(url.port);
      // Public lists may contain masked IPs. Keep only complete public IPv4 addresses.
      const octets = host.split('.').map(Number);
      if (isIP(host) !== 4 || !Number.isInteger(port) || port < 1 || port > 65535 ||
          octets[0] === 0 || octets[0] === 10 || octets[0] === 127 || octets[0] >= 224 ||
          (octets[0] === 169 && octets[1] === 254) ||
          (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
          (octets[0] === 192 && octets[1] === 168) ||
          (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)) { rejected++; continue; }
      const key = `${host}:${port}`;
      if (nodes.has(key)) { rejected++; continue; }
      const metadata = match[2];
      const addedAt = metadata.match(/入库时间[：:]\s*(\d{2}-\d{2}\s+\d{2}:\d{2})/)?.[1] || '';
      const location = metadata.replace(/入库时间[：:]\s*\d{2}-\d{2}\s+\d{2}:\d{2}/, '').replace(/\[[^\]]*\]/g, '').trim();
      const params = new URLSearchParams({ server: host, port: String(port) });
      if (url.username) params.set('user', decodeURIComponent(url.username));
      if (url.password) params.set('pass', decodeURIComponent(url.password));
      nodes.set(key, { id: key, host, port, addedAt, location, native: metadata.includes('[原生IP]'), network: metadata.includes('[家宽]') ? '家宽' : metadata.includes('[机房]') ? '机房' : '未知', link: `tg://socks?${params}`, source: '原公开列表', latencyMs: null, checkedAt: null, uptimePct: null });
    } catch { rejected++; }
  }
  return { nodes: [...nodes.values()].sort((a, b) => b.addedAt.localeCompare(a.addedAt)), rejected, sourceUpdatedAt: text.match(/代理列表更新时间:\s*([^\r\n]+)/)?.[1] || null };
}

export function parseMeasuredProxies(payload, now = Date.now()) {
  if (!Array.isArray(payload.rows)) throw new Error('Invalid measured source');
  const nodes = [];
  let rejected = 0;
  for (const row of payload.rows) {
    if (!row || row.protocol !== 'socks5' || typeof row.ip !== 'string' || isIP(row.ip) !== 4 || !Number.isInteger(row.port)) { rejected++; continue; }
    const parsed = parseProxies(`socks5://${row.ip}:${row.port}`);
    if (!parsed.nodes.length) { rejected++; continue; }
    const checked = Date.parse(row.lastCheckedAt);
    if (!Number.isFinite(checked) || checked > now + 60000 || now - checked > 6 * 60 * 60 * 1000 || !Number.isFinite(row.latencyMs) || row.latencyMs <= 0) { rejected++; continue; }
    nodes.push({ ...parsed.nodes[0], location: typeof row.countryName === 'string' ? row.countryName : '', source: 'Proxmint', latencyMs: row.latencyMs, checkedAt: new Date(checked).toISOString(), uptimePct: Number.isFinite(row.uptimePct) && row.uptimePct >= 0 && row.uptimePct <= 100 ? row.uptimePct : null });
  }
  return { nodes, rejected, sourceUpdatedAt: nodes.map(node => node.checkedAt).sort().at(-1) || null };
}

export function rankNodes(nodes, now = Date.now()) {
  const unique = new Map();
  for (const original of nodes) {
    const checked = Date.parse(original.checkedAt);
    const measured = Number.isFinite(original.latencyMs) && original.latencyMs > 0 && Number.isFinite(checked) && now - checked <= 6 * 60 * 60 * 1000 && checked <= now + 60000;
    const node = { ...original, latencyMs: measured ? original.latencyMs : null };
    const previous = unique.get(node.id);
    if (!previous || node.latencyMs !== null && (previous.latencyMs === null || checked > Date.parse(previous.checkedAt))) unique.set(node.id, node);
  }
  return [...unique.values()].sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity) || (b.uptimePct ?? -1) - (a.uptimePct ?? -1) || a.id.localeCompare(b.id));
}

const probeTtl = 30 * 60 * 1000;

// 合并 TG DC 实测结果并按"国内反馈优先 → TG 实测延迟 → 来源延迟"排序。
export function applyProbes(nodes, probes, now = Date.now()) {
  const merged = nodes.map(node => {
    const probe = probes?.get(node.id);
    if (!probe) return node;
    const checked = Date.parse(probe.checkedAt);
    const valid = probe.ok && Number.isFinite(probe.latencyMs) && probe.latencyMs > 0 && Number.isFinite(checked) && checked <= now + 60000 && now - checked <= probeTtl;
    return {
      ...node,
      tgLatencyMs: valid ? probe.latencyMs : null,
      tgCheckedAt: probe.checkedAt,
      tgProbeDc: probe.dc || null,
      tgProbeProtocol: probe.protocol || null,
      tgProbeAttempts: probe.attempts || null,
      tgProbeFake: Boolean(probe.fake),
      tgProbeError: probe.ok ? null : probe.error || null,
      tgProbeOk: Boolean(probe.ok)
    };
  });
  const fresh = node => {
    const checked = Date.parse(node.checkedAt);
    return Number.isFinite(node.latencyMs) && node.latencyMs > 0 && Number.isFinite(checked) && now - checked <= 6 * 60 * 60 * 1000;
  };
  const rank = node => node.tgLatencyMs ?? (fresh(node) ? node.latencyMs + 100000 : Infinity);
  const available = node => node.domesticStatus === 'reported-available';
  return merged.sort((a, b) =>
    Number(available(b)) - Number(available(a)) ||
    (available(a) ? (a.domesticLatencyMs ?? Infinity) - (b.domesticLatencyMs ?? Infinity) : 0) ||
    rank(a) - rank(b) ||
    (b.uptimePct ?? -1) - (a.uptimePct ?? -1) ||
    a.id.localeCompare(b.id));
}

export function applyReports(nodes, reports, now = Date.now()) {
  const recent = new Map();
  for (const report of reports) {
    const received = Date.parse(report.receivedAt);
    if (!Number.isFinite(received) || received > now || now - received > 24 * 60 * 60 * 1000) continue;
    if (report.available !== false && !(report.available === true && Number.isFinite(report.latencyMs) && report.latencyMs > 0)) continue;
    const previous = recent.get(report.id);
    if (!previous || received >= Date.parse(previous.receivedAt)) recent.set(report.id, report);
  }
  const merged = new Map(nodes.map(node => [node.id, node]));
  for (const report of reports) {
    if (!report.link) continue;
    try {
      const url = new URL(report.link);
      const protocol = url.protocol === 'tg:' && url.hostname === 'socks' ? 'SOCKS5' : (url.protocol === 'https:' && url.hostname === 't.me' && url.pathname === '/proxy') || (url.protocol === 'tg:' && url.hostname === 'proxy') ? 'MTProto' : null;
      if (!protocol || protocol === 'MTProto' && !/^[a-f0-9]+$/i.test(url.searchParams.get('secret') || '')) continue;
      const parsed = parseProxies(`socks5://${url.searchParams.get('server')}:${url.searchParams.get('port')}`).nodes[0];
      if (!parsed || parsed.id !== report.id) continue;
      const previous = merged.get(parsed.id);
      merged.set(parsed.id, { ...parsed, ...previous, protocol, link: report.link, source: previous?.source || '用户提供' });
    } catch { /* Invalid reports do not become connection links. */ }
  }
  const result = [...merged.values()].map(node => {
    const report = recent.get(node.id);
    return { ...node, domesticStatus: report ? report.available ? 'reported-available' : 'reported-unavailable' : 'unverified', domesticLatencyMs: report?.available ? report.latencyMs : null, reportReceivedAt: report?.receivedAt || null, reportCount: report?.reportCount || (report ? 1 : 0) };
  });
  return result.sort((a, b) => (a.domesticStatus === 'reported-available' ? 0 : 1) - (b.domesticStatus === 'reported-available' ? 0 : 1) || (a.domesticLatencyMs ?? Infinity) - (b.domesticLatencyMs ?? Infinity));
}
