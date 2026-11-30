const $ = (id) => document.getElementById(id);
let data;
let loading = false;
let toastTimer;
const storageKey = 'tg-public-nodes-v4';
const pendingKey = 'tg-pending-feedback';
let pendingFeedback;
let leftPage = false;

function savePending() {
  try {
    if (pendingFeedback) sessionStorage.setItem(pendingKey, JSON.stringify(pendingFeedback));
    else sessionStorage.removeItem(pendingKey);
  } catch { /* Feedback still works when browser storage is unavailable. */ }
  $('pending-feedback').hidden = !pendingFeedback;
}

async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true, signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '提交失败，请稍后重试');
  return result;
}

let probePolling = false;

function updateProbeButton(progress = data?.probeProgress) {
  const btn = $('probe-now');
  if (!btn) return;
  const span = btn.querySelector('span');
  btn.disabled = probePolling;
  const done = progress?.done || 0, total = progress?.total || 0;
  span.textContent = probePolling ? total ? `测速中 ${done}/${total}` : '测速中...' : '一键测延迟';
  btn.title = probePolling ? '正在用 SOCKS5 连接全部 Telegram 官方 DC 实测' : '立即对全部候选节点跑一轮 TG DC 实测';
}

async function manualProbe() {
  if (probePolling) return;
  probePolling = true;
  updateProbeButton();
  try {
    const response = await fetch('/api/probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '测速触发失败，请稍后重试');
    const deadline = Date.now() + 6 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      let status;
      try {
        const check = await fetch('/api/nodes', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        status = await check.json();
      } catch { continue; }
      if (status.probing) { updateProbeButton(status.probeProgress); continue; }
      if (status.probeLastAt && status.probeLastAt > (data?.probeLastAt || 0) || result.started === false && status.probeLastAt) break;
      if (!status.probing) break;
    }
    await load();
    if ($('filter').value === 'candidates') { $('filter').value = 'tested'; render(); }
    const ok = data.nodes.filter(node => node.tgProbeOk && Number.isFinite(node.tgLatencyMs)).length;
    toast(`测速完成，${ok} 个可用节点已同步至「已测试」栏`);
  } catch (error) {
    toast(error.message || '测速失败，请稍后重试');
  } finally {
    probePolling = false;
    updateProbeButton();
  }
}

let mtProbePolling = false;

function updateMtProbeButton(progress = data?.mtProgress) {
  const btn = $('mt-probe-now');
  if (!btn) return;
  const span = btn.querySelector('span');
  btn.disabled = mtProbePolling;
  const done = progress?.done || 0, total = progress?.total || 0;
  span.textContent = mtProbePolling ? total ? `测速中 ${done}/${total}` : '测速中...' : '一键测 MTProto';
  btn.title = mtProbePolling ? '正在多轮握手测速（取最小 RTT 并反假）' : '立即对全部 MTProto 节点跑一轮多轮握手测速';
}

async function manualMtProbe() {
  if (mtProbePolling) return;
  mtProbePolling = true;
  updateMtProbeButton();
  try {
    const response = await fetch('/api/mtprobe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '测速触发失败，请稍后重试');
    const deadline = Date.now() + 6 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      let status;
      try {
        const check = await fetch('/api/nodes', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        status = await check.json();
      } catch { continue; }
      if (status.mtProbing) { updateMtProbeButton(status.mtProgress); continue; }
      if (status.mtLastAt && status.mtLastAt > (data?.mtLastAt || 0) || result.started === false && status.mtLastAt) break;
      if (!status.mtProbing) break;
    }
    await load();
    const ok = (data.mtNodes || []).filter(node => node.mtProbeOk && Number.isFinite(node.mtLatencyMs)).length;
    toast(`MTProto 校验完成，${ok} 个通过反假校验的节点已同步至「MTProto 已测」栏`);
  } catch (error) {
    toast(error.message || '测速失败，请稍后重试');
  } finally {
    mtProbePolling = false;
    updateMtProbeButton();
  }
}

function renderMtNodeRow(node, index, selfTest = false) {
  const row = document.createElement('article');
  row.className = 'node';
  row.innerHTML = '<div class="node-main"><div class="number"></div><div class="node-content"><div class="node-top">MTProto NODE<span class="mini-dot"></span><span class="port"></span></div><p class="address"></p><div class="latency"></div></div></div><div class="actions"><button class="copy" aria-label="复制 MTProto 连接链接" title="复制 MTProto 连接链接"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v13h5"/></svg></button><a class="connect">连接<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></a></div>';
  row.querySelector('.number').textContent = String(index + 1).padStart(2, '0');
  row.querySelector('.port').textContent = `PORT:${node.port}`;
  row.querySelector('.address').textContent = node.host;
  const latency = row.querySelector('.latency');
  if (selfTest) {
    // 待测栏为纯自测清单：不混入服务端探测判定，交给用户在 Telegram 里实测。
    latency.textContent = '点击「连接」在 Telegram 中自测';
    latency.classList.add('tg-pending');
    latency.title = '服务端测速受沙箱网络限制，请以你在 Telegram 里的实测结果为准；测完可在反馈中登记延迟';
  } else if (node.mtProbeOk && Number.isFinite(node.mtLatencyMs)) {
    const jitter = Number.isFinite(node.mtJitterMs) ? ` · 抖动 ${node.mtJitterMs} ms` : '';
    const rounds = Number.isFinite(node.mtRounds) ? ` · ${node.mtRounds} 轮最小 RTT` : '';
    latency.textContent = `${node.mtLatencyMs} ms · TCP 握手可达${jitter}`;
    latency.classList.add('tg-measured');
    latency.title = `服务端 ${node.mtRounds || 3} 轮 TCP 握手取最小往返耗时${jitter}${rounds}；secret 格式与 obfuscated2 握手已校验，检测于 ${node.mtCheckedAt ? new Date(node.mtCheckedAt).toLocaleString('zh-CN') : '最近一轮'}；请在 Telegram 中复核`;
  } else if (node.mtProbeFake) {
    latency.textContent = '疑似虚假节点 · 已排除';
    latency.classList.add('tg-failed');
    latency.title = '该节点对错误 secret 的握手未做协议校验（不拒绝），疑似普通 TCP 转发或假代理，已排除出已测栏';
  } else {
    latency.textContent = '探测不可达 · 待测';
    latency.classList.add('tg-failed');
    latency.title = `服务端探测状态：${node.mtProbeError || '等待下一轮'}`;
  }
  if (!selfTest && node.mtProbeFake) {
    const badge = document.createElement('span');
    badge.className = 'featured-badge fake-badge';
    badge.textContent = '疑似虚假';
    badge.title = '错误 secret 握手未被拒绝，未通过 MTProxy 协议校验';
    row.querySelector('.node-top').append(badge);
  }
  const secretKind = (node.secret || '').startsWith('ee') ? 'FakeTLS' : (node.secret || '').startsWith('dd') ? 'Padded' : '标准';
  const meta = document.createElement('div');
  meta.className = 'measurement';
  meta.textContent = selfTest ? `secret ${secretKind} · ${node.secret || '无'}` : `secret ${secretKind} · ${node.secret ? node.secret.slice(0, 12) + '…' : '无'}`;
  if (selfTest) meta.title = '完整 secret，可直接复制上方链接在 Telegram 中添加';
  row.querySelector('.node-content').append(meta);
  row.querySelector('.connect').href = node.link;
  row.querySelector('.connect').addEventListener('click', () => startFeedback(node));
  row.querySelector('.connect').setAttribute('aria-label', `在 Telegram 中连接 MTProto ${node.host}`);
  row.querySelector('.copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(node.link); toast('MTProto 连接链接已复制'); }
    catch { toast('复制失败，请使用连接按钮打开 Telegram'); }
  });
  return row;
}

function renderMt(filter) {
  if (!data) return;
  const search = $('search').value.trim().toLowerCase();
  const all = Array.isArray(data.mtNodes) ? data.mtNodes : [];
  const tested = all.filter(node => node.mtProbeOk && Number.isFinite(node.mtLatencyMs));
  const selfTest = filter === 'mtpending';
  // 待测栏为纯自测清单：展示全部节点、保持入库顺序，不按服务端探测延迟排序，避免沙箱测速误导自测。
  const source = filter === 'mttested' ? tested : all;
  const matched = source.filter(node => `${node.host}:${node.port}`.toLowerCase().includes(search)).sort((a, b) => filter === 'mttested' ? (a.mtLatencyMs ?? Infinity) - (b.mtLatencyMs ?? Infinity) || a.host.localeCompare(b.host) : 0);
  const nodes = filter === 'mttested' ? matched.slice(0, 10) : matched;
  const list = $('node-list');
  list.replaceChildren();
  $('total').textContent = all.length;
  $('rejected').textContent = '—';
  const fakeCount = all.filter(node => node.mtProbeFake).length;
  const countLabel = filter === 'mttested' ? 'MTProto 已测' : 'MTProto 待测';
  $('count').textContent = `${countLabel} ${nodes.length} / ${matched.length}`;
  $('count-hint').textContent = filter === 'mttested' ? '校验可达 · 多轮最小 RTT 升序 · 最多 10 个' : '全部节点 · 按入库顺序 · 点「连接」在 Telegram 中自测';
  if (!nodes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = filter === 'mttested' ? '暂无通过校验的 MTProto 节点，可切换「MTProto 待测」一键测速。' : '暂无 MTProto 候选节点。';
    list.append(empty);
  }
  for (const [index, node] of nodes.entries()) list.append(renderMtNodeRow(node, index, selfTest));
  if (filter === 'mtpending') {
    const bar = document.createElement('div');
    bar.className = 'probe-bar';
    bar.innerHTML = '<button id="mt-probe-now" class="refresh probe-btn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/><circle cx="12" cy="12" r="4"/></svg><span>一键测 MTProto</span></button><p class="probe-hint">自动按钮：服务端跑一轮多轮握手测速（取最小 RTT，含反假），通过者同步至「MTProto 已测」栏。你也可直接点每个节点的「连接」在 Telegram 中手动验证</p>';
    list.append(bar);
    $('mt-probe-now').addEventListener('click', manualMtProbe);
    updateMtProbeButton();
  }
  const okCount = tested.length;
  $('sync-info').textContent = selfTest ? `待测清单 ${all.length} 个节点 · 请点「连接」在 Telegram 中自测 · 测完可在反馈中登记延迟` : `MTProto 节点 ${all.length} 个 · 校验通过 ${okCount} 个 · 疑似虚假 ${fakeCount} 个${data.mtLastAt ? ` · 最近探测 ${new Date(data.mtLastAt).toLocaleString('zh-CN')}` : ''} · 每 5 分钟自动实测`;
}

function startFeedback(node) {
  const attempt = { id: node.id || `${node.host}:${node.port}`, createdAt: Date.now() };
  pendingFeedback = attempt;
  leftPage = false;
  savePending();
  $('feedback-dialog').close();
  $('feedback-form').reset();
  updateLatencyField();
  post('/api/attempts', { id: attempt.id }).then(result => {
    if (pendingFeedback !== attempt) return;
    attempt.token = result.token;
    savePending();
    if ($('feedback-dialog').open || leftPage && !document.hidden) showFeedback();
  }).catch(() => {
    if (pendingFeedback !== attempt) return;
    attempt.error = '连接记录保存失败，请刷新页面后重新点击连接';
    savePending();
    toast(attempt.error);
  });
}

function showFeedback() {
  if (!pendingFeedback) return;
  if (Date.now() - pendingFeedback.createdAt > 30 * 60 * 1000) {
    pendingFeedback = null;
    savePending();
    toast('反馈已过期，请重新点击连接');
    return;
  }
  $('feedback-node').textContent = pendingFeedback.id;
  $('feedback-error').textContent = pendingFeedback.error || (pendingFeedback.token ? '' : '正在保存连接记录，请稍候');
  $('feedback-submit').disabled = !pendingFeedback.token;
  if (!$('feedback-dialog').open) $('feedback-dialog').showModal();
}

function updateLatencyField() {
  const success = $('feedback-result').value === 'success';
  $('feedback-latency').hidden = !success;
  $('feedback-latency-label').hidden = !success;
  $('feedback-latency').required = success;
  $('feedback-latency').disabled = !success;
}

function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2400);
}

function render() {
  if (!data) return;
  const filter = $('filter').value;
  if (filter === 'mttested' || filter === 'mtpending') { renderMt(filter); return; }
  const search = $('search').value.trim().toLowerCase();
  const latency = node => Number.isFinite(node.latencyMs) && node.checkedAt && Date.now() - Date.parse(node.checkedAt) <= 6 * 60 * 60 * 1000 ? node.latencyMs : Infinity;
  const tgLatency = node => Number.isFinite(node.tgLatencyMs) && node.tgLatencyMs > 0 && node.tgCheckedAt && Date.now() - Date.parse(node.tgCheckedAt) <= 30 * 60 * 1000 ? node.tgLatencyMs : Infinity;
  const measured = node => tgLatency(node) < Infinity ? tgLatency(node) : latency(node) < Infinity ? latency(node) + 100000 : Infinity;
  const reported = node => node.domesticStatus === 'reported-available' && Date.now() - Date.parse(node.reportReceivedAt) <= 24 * 60 * 60 * 1000;
  const unavailable = node => node.domesticStatus === 'reported-unavailable' && Date.now() - Date.parse(node.reportReceivedAt) <= 24 * 60 * 60 * 1000;
  // 已测试栏只收录探测可用且有有效延迟的节点；假代理/失败/延迟过期者同步剔除。
  const testedReady = node => !unavailable(node) && node.tgProbeOk === true && tgLatency(node) < Infinity;
  const matched = data.nodes.filter(node => !unavailable(node) && `${node.host}:${node.port} ${node.location}`.toLowerCase().includes(search) && (filter === 'domestic' ? reported(node) : filter === 'tested' ? testedReady(node) : !reported(node))).sort((a, b) => {
    if (filter === 'tested') return tgLatency(a) - tgLatency(b) || (b.uptimePct ?? -1) - (a.uptimePct ?? -1);
    return Number(reported(b)) - Number(reported(a)) || (reported(a) ? a.domesticLatencyMs - b.domesticLatencyMs : measured(a) - measured(b)) || (b.uptimePct ?? -1) - (a.uptimePct ?? -1);
  });
  const nodes = filter === 'candidates' ? matched : matched.slice(0, filter === 'tested' ? 10 : 7);
  $('total').textContent = data.nodes.length;
  $('rejected').textContent = data.rejected;
  const countLabel = { domestic: '国内 TG 用户实测', tested: '已测试节点', candidates: '待验证候选' }[filter];
  $('count').textContent = `${countLabel} ${nodes.length} / ${matched.length}`;
  $('count-hint').textContent = filter === 'tested' ? '延迟最低 10 个 · 5 分钟自动更新' : filter === 'domestic' ? '国内反馈延迟优先' : filter === 'candidates' ? '待验证 · TG DC 实测升序' : '节点列表';
  const list = $('node-list');
  list.replaceChildren();
  if (!nodes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = filter === 'domestic' ? '当前暂无有效的国内可用反馈，可切换“已测试”或“待验证候选”查看公开节点。' : filter === 'tested' ? '暂无测试可用的节点，等待下一轮 TG DC 探测后自动同步。' : '暂无匹配节点，请调整搜索或筛选条件。';
    list.append(empty);
  }
  for (const [index, node] of nodes.entries()) {
    const row = document.createElement('article');
    row.className = 'node';
    row.innerHTML = '<div class="node-main"><div class="number"></div><div class="node-content"><div class="node-top">SOCKS5 NODE<span class="mini-dot"></span><span class="port"></span></div><p class="address"></p><div class="metadata"></div></div></div><div class="actions"><button class="copy" title="复制代理链接" aria-label="复制代理链接"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v13h5"/></svg></button><a class="connect">连接<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></a></div>';
    row.querySelector('.number').textContent = String(index + 1).padStart(2, '0');
    row.querySelector('.node-top').firstChild.textContent = `${node.protocol || 'SOCKS5'} NODE`;
    row.querySelector('.port').textContent = `PORT:${node.port}`;
    row.querySelector('.address').textContent = node.host;
    if (node.featured) {
      const badge = document.createElement('span');
      badge.className = 'featured-badge';
      badge.textContent = '精选';
      badge.title = '本站全 DC SOCKS5 握手实测筛出的高速节点';
      row.querySelector('.node-top').append(badge);
    }
    const timing = document.createElement('div');
    timing.className = 'latency';
    const proto = node.tgProbeProtocol === 'http' ? 'HTTP CONNECT' : node.tgProbeProtocol === 'socks5' ? 'SOCKS5' : '';
    timing.textContent = reported(node) ? `${node.domesticLatencyMs} ms · TG 用户反馈${node.reportCount > 1 ? ` · ${node.reportCount} 份` : ''}` : tgLatency(node) < Infinity ? `${tgLatency(node)} ms · TG 官方 DC 实测` : node.tgProbeFake ? '疑似虚假代理 · 已排除' : node.tgProbeError ? 'TG DC 探测失败' : 'TG 实测待更新';
    timing.classList.toggle('tg-measured', !reported(node) && tgLatency(node) < Infinity);
    timing.classList.toggle('tg-failed', !reported(node) && (node.tgProbeError || node.tgProbeFake));
    timing.title = reported(node) ? `用户反馈接收于 ${new Date(node.reportReceivedAt).toLocaleString('zh-CN')}；运营商、地区与测试时间未提供` : tgLatency(node) < Infinity ? `服务端经 ${proto || 'SOCKS5'} 连 ${node.tgProbeDc || 'TG DC'} 测得，检测于 ${new Date(node.tgCheckedAt).toLocaleString('zh-CN')}；非国内本地延迟，请在 Telegram 中复核` : node.tgProbeFake ? '该代理对不存在的哨兵主机也返回连接成功，疑似虚假代理，已排除' : `服务端探测状态：${node.tgProbeError || '等待下一轮'}`;
    row.querySelector('.node-content').append(timing);
    const quality = document.createElement('div');
    quality.className = 'measurement';
    quality.textContent = [node.source || '原公开列表', Number.isFinite(latency(node)) ? `来源 HTTP ${node.latencyMs} ms` : '来源延迟待更新', node.uptimePct !== null && node.uptimePct !== undefined ? `来源成功率 ${node.uptimePct}%` : '', node.checkedAt ? `来源检测 ${new Date(node.checkedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''].filter(Boolean).join(' · ');
    row.querySelector('.node-content').append(quality);
    if (filter === 'tested' && Array.isArray(node.tgProbeAttempts) && node.tgProbeAttempts.length) {
      const detail = document.createElement('div');
      detail.className = 'probe-detail';
      const tag = a => {
        const dcName = (a.dc || '').split(':')[0];
        const label = a.protocol === 'http' ? 'H' : 'S';
        if (a.ok) return `<span class="pd-ok">${dcName}/${label} ${a.latencyMs}ms</span>`;
        return `<span class="pd-fail" title="${a.error || 'unreachable'}">${dcName}/${label} ×</span>`;
      };
      detail.innerHTML = node.tgProbeAttempts.map(tag).join('');
      row.querySelector('.node-content').append(detail);
    }
    const metadata = [node.location || '地区未知', node.network, node.native ? '原生 IP' : '', node.addedAt ? `入库 ${node.addedAt}` : ''].filter(Boolean).join(' · ');
    row.querySelector('.metadata').textContent = metadata;
    row.querySelector('.metadata').title = metadata;
    row.querySelector('.connect').href = node.link;
    row.querySelector('.connect').addEventListener('click', () => startFeedback(node));
    row.querySelector('.connect').setAttribute('aria-label', `在 Telegram 中连接 ${node.host}`);
    row.querySelector('.copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(node.link); toast('代理链接已复制'); }
      catch { toast('复制失败，请使用连接按钮打开 Telegram'); }
    });
    list.append(row);
  }
  if (filter === 'candidates') {
    const bar = document.createElement('div');
    bar.className = 'probe-bar';
    bar.innerHTML = '<button id="probe-now" class="refresh probe-btn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/><circle cx="12" cy="12" r="4"/></svg><span>一键测延迟</span></button><p class="probe-hint">手动触发一轮全 DC 实测，测速可用的节点会自动同步至「已测试」栏</p>';
    list.append(bar);
    $('probe-now').addEventListener('click', manualProbe);
    updateProbeButton(data.probeProgress);
  }
  const failed = (data.sources || []).filter(source => !source.ok).map(source => source.name);
  const probedCount = data.nodes.filter(node => node.tgProbeOk === true || node.tgProbeOk === false).length;
  const okCount = data.nodes.filter(node => node.tgProbeOk).length;
  const fakeCount = data.nodes.filter(node => node.tgProbeFake).length;
  $('sync-info').textContent = `国内反馈可用 ${data.nodes.filter(reported).length} 个 · 已隐藏反馈不可用 ${data.nodes.filter(unavailable).length} 个 · 已测试栏同步可用 ${okCount}/${probedCount} 个（${(data.probeDcs || ['全 DC']).join('/')} × SOCKS5，已排除假代理 ${fakeCount} 个）${data.probeLastAt ? ` · 最近探测 ${new Date(data.probeLastAt).toLocaleString('zh-CN')}` : ''} · ${data.fetchedAt ? `最近同步 ${new Date(data.fetchedAt).toLocaleString('zh-CN')}` : '公开来源同步失败，保留用户节点'}${data.stale ? ' · 当前显示缓存' : ''}${failed.length ? ` · ${failed.join('、')} 暂不可用` : ''}`;
}

async function load(followUp = false) {
  if (loading) return;
  loading = true;
  $('refresh').disabled = true;
  $('refresh').querySelector('span').textContent = '正在同步...';
  $('status').textContent = '同步中...';
  $('status').classList.remove('error');
  const start = performance.now();
  try {
    const response = await fetch('/api/nodes', { signal: AbortSignal.timeout(10000), cache: 'no-store' });
    if (!response.ok) throw new Error('数据源暂时无法访问');
    const result = await response.json();
    if (!Array.isArray(result.nodes)) throw new Error('数据格式异常');
    data = result;
    render();
    loadMtproto();
    $('elapsed').replaceChildren(document.createTextNode(String(Math.round(performance.now() - start))));
    const unit = document.createElement('small');
    unit.textContent = ' ms';
    $('elapsed').append(unit);
    $('status').textContent = result.stale ? '缓存已就绪' : `已收录 ${data.nodes.length}`;
    if (result.sourceError) { $('status').classList.add('error'); $('status').textContent = '部分来源暂不可用'; }
    try { localStorage.setItem(storageKey, JSON.stringify(result)); } catch { /* Storage is optional. */ }
    if (result.refreshing && !followUp) setTimeout(() => load(true), 8500);
  } catch {
    $('status').textContent = data ? '同步失败 · 保留缓存' : '同步失败';
    $('status').classList.add('error');
    if (!data) { $('node-list').replaceChildren(); const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = '无法获取公开节点数据，请稍后点击“拉取最新节点”重试。'; $('node-list').append(empty); }
    $('sync-info').textContent = '上游数据源暂时无法访问，请稍后重试。';
  } finally {
    loading = false;
    $('refresh').disabled = false;
    $('refresh').querySelector('span').textContent = '拉取最新节点';
  }
}

try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved && Date.now() - saved.fetchedAt < 24 * 60 * 60 * 1000 && Array.isArray(saved.nodes) && saved.nodes.every(node => typeof node.host === 'string' && typeof node.link === 'string' && /^(tg:\/\/(socks|proxy)\?|https:\/\/t\.me\/proxy\?)/.test(node.link))) { data = { ...saved, stale: true }; render(); }
} catch { /* Fresh data will be requested below. */ }
$('search').addEventListener('input', render);
$('filter').addEventListener('change', render);
$('refresh').addEventListener('click', () => load());
$('pending-feedback').addEventListener('click', showFeedback);
$('feedback-result').addEventListener('change', updateLatencyField);
$('feedback-later').addEventListener('click', () => $('feedback-dialog').close());
$('feedback-form').addEventListener('submit', async event => {
  event.preventDefault();
  const attempt = pendingFeedback;
  if (!attempt?.token || $('feedback-submit').disabled) return;
  $('feedback-submit').disabled = true;
  $('feedback-error').textContent = '';
  try {
    await post('/api/feedback', { token: attempt.token, available: $('feedback-result').value === 'success', latencyMs: Number($('feedback-latency').value) });
    pendingFeedback = null;
    savePending();
    $('feedback-dialog').close();
    toast('反馈已保存，正在更新排行');
    await load();
  } catch (error) { $('feedback-error').textContent = error.message; }
  finally { $('feedback-submit').disabled = false; }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && pendingFeedback) leftPage = true;
  else if (leftPage) showFeedback();
});
window.addEventListener('blur', () => { if (pendingFeedback) leftPage = true; });
window.addEventListener('focus', () => { if (leftPage) showFeedback(); });
try {
  const saved = JSON.parse(sessionStorage.getItem(pendingKey));
  if (saved?.token && typeof saved.id === 'string' && Date.now() - saved.createdAt < 30 * 60 * 1000) pendingFeedback = saved;
} catch { /* A fresh connection can create another feedback attempt. */ }
savePending();
updateLatencyField();
setInterval(() => { if (!document.hidden) load(); }, 5 * 60 * 1000);
load();

async function loadMtproto() {
  const list = $('mtproto-list');
  list.replaceChildren();
  const all = Array.isArray(data?.mtNodes) ? data.mtNodes : [];
  const tested = all.filter(node => node.mtProbeOk && Number.isFinite(node.mtLatencyMs)).sort((a, b) => a.mtLatencyMs - b.mtLatencyMs);
  $('mtproto-section').hidden = tested.length === 0;
  for (const [index, node] of tested.slice(0, 7).entries()) list.append(renderMtNodeRow(node, index));
  $('mtproto-count').textContent = `${tested.length} 个可达`;
}
