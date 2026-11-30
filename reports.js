// User-reported results for the seven addresses shown on 2026-11-26.
// This timestamp records receipt of the report, not the time of the user's test.
const receivedAt = '2026-11-26T17:48:57Z';
export const reports = [
  { id: '31.44.5.192:1081', available: true, latencyMs: 503, receivedAt },
  ...['70.38.101.182:40000', '107.174.30.94:1080', '107.174.30.93:1080', '68.233.8.123:1080', '69.55.49.177:38182', '24.121.176.155:1080'].map(id => ({ id, available: false, latencyMs: null, receivedAt })),
  ...[
    ['tg://socks?server=34.217.195.85&port=20000', 430],
    ['https://t.me/proxy?server=34.87.158.150&port=12432&secret=eeeaabea0b96a8e55f0f842afd282417d07777772e6d6963726f736f66742e636f6d', 230],
    ['tg://socks?server=171.253.90.204&port=1087', 170],
    ['tg://socks?server=220.158.232.118&port=1080', 560],
    ['tg://socks?server=8.40.19.133&port=1080', 560],
    ['tg://socks?server=171.253.90.204&port=1081', 322],
    ['tg://socks?server=202.62.50.52&port=1080', 287],
    ['tg://socks?server=209.160.241.5&port=1080', 430],
    ['tg://socks?server=160.191.49.84&port=1080', 312],
    ['tg://socks?server=110.235.240.223&port=1080', 196],
    ['tg://socks?server=43.155.143.227&port=1080', 200]
  ].map(([link, latencyMs]) => {
    const url = new URL(link);
    return { id: `${url.searchParams.get('server')}:${url.searchParams.get('port')}`, link, available: true, latencyMs, receivedAt: '2026-11-26T18:09:49Z' };
  })
];
