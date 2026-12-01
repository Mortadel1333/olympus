// Olympus local dashboard.
//
//   node dashboard.mjs            # serves http://127.0.0.1:4200
//   node dashboard.mjs --open     # also opens the browser
//   node dashboard.mjs --check    # starts, checks /api/state, exits
//
// Starts and stops `node bot.mjs`, reads the vault on Elysium and streams the
// agent/keeper events. It listens on loopback only, never reads or sends the
// private keys, and never exposes them through the API.
import './env.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPublicClient, http as viemHttp } from 'viem';
import { elysiumTestnet } from './bot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.join(here, 'ui');
const VAULT_ABI = JSON.parse(fs.readFileSync(new URL('./abi-OlympusVault.json', import.meta.url)));
const env = process.env;
const HOST = '127.0.0.1';
const PORT = Number(env.DASHBOARD_PORT || 4200);
const OPEN = process.argv.includes('--open');
const CHECK = process.argv.includes('--check');

const EVENTS = [];
const LOGS = [];
const clients = new Set();
let child = null;
let startedAt = 0;
let mode = 'both';

const client = createPublicClient({ chain: elysiumTestnet, transport: viemHttp(env.ELYSIUM_RPC) });

function broadcast(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(data);
}

function push(event) {
  EVENTS.push(event);
  if (EVENTS.length > 300) EVENTS.shift();
  broadcast(event);
}

function pushLog(line) {
  LOGS.push(line);
  if (LOGS.length > 500) LOGS.shift();
  broadcast({ type: 'log', line, at: Date.now() });
}

const config = {
  chainId: Number(env.CHAIN_ID || 99801),
  rpc: env.ELYSIUM_RPC || '',
  vault: env.VAULT || null,
  feed: env.FEED || null,
  coreAccount: env.CORE_ACCOUNT || null,
  mock: env.MOCK_CORE === '1',
  mainnet: env.HL_MAINNET === '1',
  envFile: fs.existsSync(new URL('./.env', import.meta.url)),
  keys: {
    agent: Boolean(env.AGENT_KEY),
    keeper: Boolean(env.KEEPER_KEY),
    hyperliquid: Boolean(env.HL_AGENT_KEY),
  },
};

async function vaultState() {
  if (!env.VAULT) return { configured: false };
  try {
    const address = env.VAULT;
    const read = (functionName) => client.readContract({ address, abi: VAULT_ABI, functionName });
    const [nav, sharePrice, nonce, railsRaw, halted, drawdown, paused, idle, transit, agent, keeper, owner] = await Promise.all([
      read('totalAssets'), read('sharePrice'), read('nonce'), read('rails'), read('halted'),
      read('inDrawdown'), read('paused'), read('idle'), read('inTransit'), read('agent'), read('keeper'), read('owner'),
    ]);
    const rails = Array.isArray(railsRaw)
      ? {
          maxOrderBps: railsRaw[0], maxGrossBps: railsRaw[1], maxSlippageBps: railsRaw[2],
          maxDrawdownBps: railsRaw[3], maxQuoteAge: railsRaw[4], maxAccountAge: railsRaw[5],
          maxOrdersPerWindow: railsRaw[6], window: railsRaw[7],
        }
      : railsRaw;
    return {
      configured: true,
      nav: Number(nav) / 1e6,
      sharePrice: Number(sharePrice) / 1e12,
      nonce: Number(nonce),
      idle: Number(idle) / 1e6,
      transit: Number(transit) / 1e6,
      halted: Boolean(halted),
      drawdown: Boolean(drawdown),
      paused: Boolean(paused),
      agent,
      keeper,
      owner,
      rails: {
        maxOrderBps: Number(rails.maxOrderBps),
        maxGrossBps: Number(rails.maxGrossBps),
        maxSlippageBps: Number(rails.maxSlippageBps),
        maxDrawdownBps: Number(rails.maxDrawdownBps),
        maxQuoteAge: Number(rails.maxQuoteAge),
        maxAccountAge: Number(rails.maxAccountAge),
        maxOrdersPerWindow: Number(rails.maxOrdersPerWindow),
        window: Number(rails.window),
      },
    };
  } catch (e) {
    return { configured: true, error: e.shortMessage || e.message };
  }
}

function counters() {
  const out = { proposed: 0, refused: 0, filled: 0, partial: 0, resting: 0, rejected: 0, cancelled: 0 };
  for (const e of EVENTS) {
    if (e.type === 'proposed') out.proposed++;
    else if (e.type === 'refused') out.refused++;
    else if (e.type === 'order' && e.status in out) out[e.status]++;
    else if (e.type === 'cancelled') out.cancelled++;
  }
  return out;
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function localPost(req) {
  // Blocks CSRF from other sites: a custom header cannot be sent cross-origin
  // without a preflight, and we never answer preflights.
  if (req.headers['x-olympus'] !== '1') return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${HOST}:${PORT}` && origin !== `http://localhost:${PORT}`) return false;
  return true;
}

function lineReader(stream) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
      if (!raw.trim()) continue;
      const at = raw.indexOf('@@OLYMPUS@@');
      if (at >= 0) {
        try { push(JSON.parse(raw.slice(at + 11))); continue; } catch { /* fall through to a log line */ }
      }
      pushLog(raw);
    }
  });
}

async function start(req, res) {
  if (!localPost(req)) return json(res, { error: 'forbidden' }, 403);
  if (child) return json(res, { error: 'already running' }, 409);
  let requested = 'both';
  try {
    const body = JSON.parse((await readBody(req)) || '{}');
    if (['both', 'keeper', 'agent'].includes(body.mode)) requested = body.mode;
  } catch { /* defaults to both */ }
  if (!env.VAULT) return json(res, { error: 'VAULT is missing in bot/.env' }, 400);

  child = spawn(process.execPath, ['bot.mjs', requested], {
    cwd: here,
    env: { ...env, OLYMPUS_EVENTS: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mode = requested;
  startedAt = Date.now();
  push({ type: 'start', mode: requested, pid: child.pid, at: startedAt });
  lineReader(child.stdout);
  lineReader(child.stderr);
  child.on('exit', (code, signal) => {
    push({ type: 'exit', code, signal, at: Date.now() });
    child = null;
  });
  child.on('error', (e) => {
    push({ type: 'error', role: 'dashboard', message: e.message, at: Date.now() });
    child = null;
  });
  return json(res, { ok: true, mode: requested, pid: child.pid });
}

function stop(req, res) {
  if (!localPost(req)) return json(res, { error: 'forbidden' }, 403);
  if (!child) return json(res, { ok: true, running: false });
  const pid = child.pid;
  child.kill();
  push({ type: 'stopping', pid, at: Date.now() });
  return json(res, { ok: true, running: false });
}

async function state() {
  const vault = await vaultState();
  return {
    running: Boolean(child),
    pid: child ? child.pid : null,
    mode,
    uptime: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0,
    config,
    vault,
    counters: counters(),
    at: Date.now(),
  };
}

function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  for (const event of EVENTS.slice(-120)) res.write(`data: ${JSON.stringify(event)}\n\n`);
  for (const line of LOGS.slice(-120)) res.write(`data: ${JSON.stringify({ type: 'log', line })}\n\n`);
  clients.add(res);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}

const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

function serveStatic(pathname, res) {
  const entry = staticFiles[pathname];
  if (!entry) return json(res, { error: 'not found' }, 404);
  fs.readFile(path.join(ui, entry[0]), (err, data) => {
    if (err) return json(res, { error: 'not found' }, 404);
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  try {
    if (url.pathname === '/api/state' && req.method === 'GET') return json(res, await state());
    if (url.pathname === '/api/events' && req.method === 'GET') return sse(req, res);
    if (url.pathname === '/api/start' && req.method === 'POST') return await start(req, res);
    if (url.pathname === '/api/stop' && req.method === 'POST') return stop(req, res);
    if (req.method === 'GET') return serveStatic(url.pathname, res);
    return json(res, { error: 'not found' }, 404);
  } catch (e) {
    return json(res, { error: e.message }, 500);
  }
});

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* opening the browser is best-effort */ }
}

if (CHECK) {
  server.listen(0, HOST, async () => {
    const port = server.address().port;
    try {
      const r = await fetch(`http://${HOST}:${port}/api/state`);
      const body = await r.json();
      const ok = r.ok && body && typeof body.running === 'boolean' && body.config;
      console.log(`dashboard check: ${ok ? 'ok' : 'failed'} (${r.status})`);
      server.close(() => process.exit(ok ? 0 : 1));
    } catch (e) {
      console.error('dashboard check failed:', e.message);
      server.close(() => process.exit(1));
    }
  });
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE'
      ? `port ${PORT} is already in use. Set DASHBOARD_PORT to another port.`
      : e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}`;
    console.log(`Olympus dashboard on ${url}`);
    console.log(env.VAULT ? `vault ${env.VAULT}` : 'no VAULT in bot/.env: open the app to create one first');
    if (OPEN) openBrowser(url);
  });
}
