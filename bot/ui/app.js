const $ = (id) => document.getElementById(id);
const els = {
  mode: $('mode'), start: $('start'), stop: $('stop'), pill: $('pill'),
  banner: $('banner'), nav: $('nav'), share: $('share'), idle: $('idle'),
  nonce: $('nonce'), counters: $('counters'), vstate: $('vstate'), uptime: $('uptime'),
  vault: $('vault'), rails: $('rails'), feed: $('feed'), console: $('console'),
};

const fmtUsd = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 }));
const fmtPx = (n) => (n == null ? '—' : Number(n) >= 1000 ? Number(n).toFixed(2) : Number(n).toFixed(4));
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
const hhmmss = (at) => new Date(at || Date.now()).toLocaleTimeString('en-GB', { hour12: false });
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

function row(dl, label, value, cls = '') {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  if (cls) dd.className = cls;
  dl.append(dt, dd);
}

function renderVault(cfg) {
  const dl = els.vault;
  dl.replaceChildren();
  row(dl, 'Vault', short(cfg.vault));
  dl.lastChild.title = cfg.vault || '';
  row(dl, 'Feed', short(cfg.feed));
  row(dl, 'Core account', short(cfg.coreAccount));
  row(dl, 'Chain', String(cfg.chainId));
  row(dl, 'Network', cfg.mock ? 'mock HyperCore' : cfg.mainnet ? 'Hyperliquid mainnet' : 'Hyperliquid testnet');
  const keys = [
    `agent ${cfg.keys.agent ? '✓' : '✗'}`,
    `keeper ${cfg.keys.keeper ? '✓' : '✗'}`,
    `hyperliquid ${cfg.keys.hyperliquid ? '✓' : '✗'}`,
  ].join(' · ');
  row(dl, 'Keys', keys, cfg.keys.agent && cfg.keys.keeper ? 'ok' : 'no');
}

function renderRails(r) {
  const dl = els.rails;
  dl.replaceChildren();
  if (!r) {
    row(dl, 'Guardrails', 'not configured');
    return;
  }
  row(dl, 'One order', `≤ ${(r.maxOrderBps / 100).toFixed(2)}% of NAV`);
  row(dl, 'Gross exposure', `≤ ${(r.maxGrossBps / 100).toFixed(2)}% of NAV`);
  row(dl, 'Price band', `± ${(r.maxSlippageBps / 100).toFixed(2)}% from mid`);
  row(dl, 'Drawdown breaker', `${(r.maxDrawdownBps / 100).toFixed(2)}% below high-water mark`);
  row(dl, 'Quote age', `≤ ${r.maxQuoteAge} s`);
  row(dl, 'Account age', `≤ ${r.maxAccountAge} s`);
  row(dl, 'Rate limit', `${r.maxOrdersPerWindow} orders / ${r.window} s`);
}

function setBanner(text, error = false) {
  if (!text) {
    els.banner.hidden = true;
    return;
  }
  els.banner.hidden = false;
  els.banner.textContent = text;
  els.banner.className = 'banner' + (error ? ' error' : '');
}

function renderState(s) {
  const cfg = s.config || {};
  const v = s.vault || {};

  if (!cfg.vault) {
    setBanner(cfg.envFile
      ? 'No vault configured. Create one in the Olympus app, then paste VAULT, FEED and CORE_ACCOUNT into bot/.env.'
      : 'bot/.env not found. Run 1-create-wallets.bat first.');
  } else if (v.error) setBanner(`Vault read failed: ${v.error}`, true);
  else setBanner('');

  els.start.disabled = Boolean(s.running) || !cfg.vault;
  els.stop.disabled = !s.running;
  els.pill.textContent = s.running ? `running · ${s.mode}` : 'stopped';
  els.pill.className = 'pill ' + (s.running ? 'on' : 'off');
  els.uptime.textContent = s.running ? `pid ${s.pid} · ${s.uptime}s` : 'not running';

  if (v.configured && !v.error) {
    els.nav.textContent = fmtUsd(v.nav);
    els.share.textContent = Number(v.sharePrice).toFixed(6);
    els.idle.textContent = `idle ${fmtUsd(v.idle)} · transit ${fmtUsd(v.transit)}`;
    els.nonce.textContent = String(v.nonce);
    els.vstate.textContent = v.paused ? 'Paused' : v.halted ? 'Drawdown halt' : 'Normal';
    els.vstate.style.color = v.paused || v.halted ? 'var(--red)' : 'var(--green)';
    renderVault(cfg);
    renderRails(v.rails);
  } else {
    els.nav.textContent = '—';
    els.share.textContent = '—';
    els.idle.textContent = 'idle —';
    els.nonce.textContent = '—';
    els.vstate.textContent = '—';
    els.vstate.style.color = '';
    renderVault(cfg);
    renderRails(null);
  }

  const c = s.counters || {};
  els.counters.textContent = `session: ${c.proposed || 0} proposed · ${c.refused || 0} refused · ${c.filled || 0} filled`;
}

function describe(ev) {
  switch (ev.type) {
    case 'start': return { title: `Bot started (${ev.mode})`, detail: `pid ${ev.pid}` };
    case 'ready': return { title: `${cap(ev.role)} ready`, detail: ev.core ? `on ${ev.core}` : '' };
    case 'proposed': return { title: `Agent proposes ${ev.side} ${fmtNum(ev.sz)} ${ev.coin}`, detail: ev.why || '' };
    case 'refused': return { title: `Vault refused ${ev.action} ${ev.coin}`, detail: ev.reason || '' };
    case 'order': return {
      title: `Keeper #${ev.id} ${ev.side} ${fmtNum(ev.sz)} ${ev.coin} @ ${fmtPx(ev.px)}`,
      detail: `${ev.status}${ev.error ? ` — ${ev.error}` : ''}`,
    };
    case 'cancelled': return { title: `Keeper cancelled #${ev.id} ${ev.coin}`, detail: '' };
    case 'error': return { title: `${cap(ev.role || 'bot')} error`, detail: ev.message || '' };
    case 'stopping': return { title: 'Stopping bot…', detail: '' };
    case 'exit': return { title: `Bot stopped (code ${ev.code ?? '—'})`, detail: ev.signal || '' };
    default: return { title: ev.type, detail: '' };
  }
}

const FEED_TYPES = new Set(['start', 'ready', 'proposed', 'refused', 'order', 'cancelled', 'error', 'stopping', 'exit']);

function addEvent(ev) {
  if (!FEED_TYPES.has(ev.type)) return;
  const empty = els.feed.querySelector('.empty');
  if (empty) empty.remove();

  const { title, detail } = describe(ev);
  const li = document.createElement('li');
  li.className = ev.type + (ev.status ? ` ${ev.status}` : '');

  const time = document.createElement('time');
  time.textContent = hhmmss(ev.at);

  const dot = document.createElement('span');
  dot.className = 'dot';

  const msg = document.createElement('div');
  msg.className = 'msg';
  const strong = document.createElement('strong');
  strong.textContent = title;
  msg.append(strong);
  if (detail) {
    const span = document.createElement('span');
    span.textContent = detail;
    msg.append(span);
  }

  li.append(time, dot, msg);
  els.feed.prepend(li);
  while (els.feed.children.length > 100) els.feed.lastChild.remove();
}

const MAX_CONSOLE = 300;
const consoleLines = [];
function appendConsole(line) {
  consoleLines.push(line);
  if (consoleLines.length > MAX_CONSOLE) consoleLines.shift();
  const pre = els.console;
  const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  pre.textContent = consoleLines.join('\n');
  if (stick) pre.scrollTop = pre.scrollHeight;
}

async function refresh() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (r.ok) renderState(await r.json());
  } catch { /* dashboard server down: keep the last state */ }
}

async function post(path, body = {}) {
  try {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-olympus': '1' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) setBanner(data.error || `Request failed (${r.status})`, true);
  } catch (e) {
    setBanner(`Dashboard unreachable: ${e.message}`, true);
  }
  await refresh();
}

els.start.addEventListener('click', () => post('/api/start', { mode: els.mode.value }));
els.stop.addEventListener('click', () => post('/api/stop'));

const stream = new EventSource('/api/events');
stream.addEventListener('message', (message) => {
  let ev;
  try { ev = JSON.parse(message.data); } catch { return; }
  if (ev.type === 'log') return appendConsole(ev.line);
  if (ev.type === 'nav') {
    els.nav.textContent = fmtUsd(ev.nav);
    return;
  }
  addEvent(ev);
  if (ev.type === 'exit' || ev.type === 'start') refresh();
});

refresh();
setInterval(refresh, 3000);
