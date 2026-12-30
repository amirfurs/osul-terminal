#!/usr/bin/env node
// UI development server: `node tools/dev-server.mjs [port]`.
// It serves web/ live (no rebuild needed) and answers the same HTTP API as the OpenTick
// binary, backed by the browser engine in web/engine.js. Use it to work on the terminal
// UI without building Rattle; the page shows "LIVE · DEV SERVER" so it is never mistaken
// for the native binary.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RuleEngine } from './rule-engine.mjs';
import { NewsAggregator } from './news-feed.mjs';
import { StateDB } from './state-db.mjs';
import { PropShieldRunner } from './prop-shield.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OT = createRequire(import.meta.url)(path.join(root, 'web', 'engine.js'));
let be;
try {
  be = await OT.LiveBackend.create({ timeoutMs: 12000 });
  console.log(`Connected to live market data (${be.markets.length} instruments: Crypto, Gold, US Stocks/ETFs)`);
} catch (err) {
  console.warn(`Live Binance feed unavailable (${err.message}); falling back to synthetic LocalBackend`);
  be = new OT.LocalBackend();
}
const dbPath = process.env.OSUL_DB_PATH || path.join(root, '..', 'data', 'osul_trades.db');
const stateDb = new StateDB(dbPath);
if (stateDb.restore(be)) {
  const s = be.engine.snapshot();
  console.log(`Restored SQLite DB (${stateDb.dbPath}): balance=$${(s.balance / 1e6).toFixed(2)}, open=${be.engine.positions.length}, closed=${be.engine.closed.length}`);
} else {
  be.engine.reset();
  be.engine.balance = Math.round(10000 * 1e6);
  stateDb.initChallenge({ firm: 'FundingPips 2 Step Pro', phase: 1, startBalance: 10000, targetPct: 6.0, dailyLimitPct: 3.0, staticLimitPct: 6.0 });
  stateDb.save(be, Math.round(10000 * 1e6));
  console.log(`Initialized fresh $10,000 FundingPips SQLite DB at ${stateDb.dbPath}`);
}
let propRunner = null;
if (process.env.RENDER || process.env.ENABLE_EMBEDDED_PROP_BOT === '1') {
  propRunner = new PropShieldRunner({ be, stateDb, execute: true, intervalMs: 300_000 });
  propRunner.start();
  console.log('Embedded FundingPips $10k Prop Shield runner active (5m interval)');
}
be.subscribe((p) => {
  if (p.events && p.events.some((e) => e.type === 'close' || e.type === 'rejected')) {
    try { stateDb.save(be); } catch (err) { console.error('DB save error:', err.message); }
  }
});
setInterval(() => { try { stateDb.save(be); } catch {} }, 15000);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { propRunner?.stop(); stateDb.save(be); stateDb.close(); } catch {} process.exit(0); });
}
const port = Number(process.argv[2] || process.env.PORT || process.env.OPENTICK_PORT || 8080);
const bindHost = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const page = () => readFileSync(path.join(root, 'web', 'terminal.src.html'), 'utf8')
  .replace('<script>/*ENGINE*/</script>', `<script>${readFileSync(path.join(root, 'web', 'engine.js'), 'utf8')}</script>`);
const donchianPage = () => readFileSync(path.join(root, 'web', 'donchian.html'), 'utf8');
const newsPage = () => readFileSync(path.join(root, 'web', 'news.html'), 'utf8');
const iconSvg = () => readFileSync(path.join(root, 'web', 'osul-icon.svg'), 'utf8');
const manifestJson = () => readFileSync(path.join(root, 'web', 'manifest.webmanifest'), 'utf8');
const newsFeed = new NewsAggregator();
const readAudit = () => {
  try {
    const raw = readFileSync(path.join(root, '..', '.quants', 'trades.jsonl'), 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).slice(-50).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const readJsonSafe = (rel) => {
  try { return JSON.parse(readFileSync(path.join(root, '..', rel), 'utf8')); } catch { return null; }
};
const readStrategies = () => {
  const prop = (propRunner && propRunner.latestState) || readJsonSafe('.quants/prop_10k_state.json');
  if (prop && Array.isArray(prop.sleeves) && prop.sleeves.length) {
    return {
      ok: true,
      mode: 'FUNDINGPIPS_10K',
      shield_label: prop.shield_label,
      halted_reason: prop.halted_reason,
      updated_utc: prop.updated_utc,
      sleeves: prop.sleeves.map((s) => ({
        spec_rule: s.spec_rule,
        title: `${s.title} (${s.weight_pct}%)`,
        symbol: s.symbol,
        mt5_symbol: s.mt5_symbol,
        mode: s.mode,
        timeframe: '1D',
        last_closed_day: s.last_closed_day,
        live_price: s.live_price,
        ema12: s.ema12,
        ema40: s.ema40,
        rvol20_pct: s.rvol20_pct,
        target_side: s.target_side,
        effective_alloc_pct: s.effective_alloc_pct,
        copy_lots: s.copy_lots,
        stop_price: s.stop_price,
        max_risk_usd: s.max_risk_usd,
        open_side: s.open_side,
        updated_utc: prop.updated_utc,
        validated: `Copy: ${s.copy_lots} · Max Risk $${s.max_risk_usd}`,
      })),
    };
  }
  const sleeves = [];
  const g = readJsonSafe('.quants/gold_ema_state.json');
  if (g) {
    sleeves.push({
      spec_rule: 'gold_ema_1d_v1',
      title: 'Gold Daily Dual-EMA',
      symbol: g.symbol || 'PAXGUSDT',
      mode: 'Long/Short',
      timeframe: '1D',
      last_closed_day: g.last_closed_day,
      live_price: g.live_price,
      ema12: g.ema12,
      ema40: g.ema40,
      rvol20_pct: g.rvol20_pct,
      target_side: g.target_side,
      effective_alloc_pct: g.effective_alloc_pct,
      open_side: g.open_side,
      updated_utc: g.updated_utc,
      validated: '3Y +94.4% · Sharpe 1.21 · Hold-Out +29.2%',
    });
  }
  const ss = readJsonSafe('.quants/silver_spy_state.json');
  if (ss && ss.sleeves) {
    for (const sym of Object.keys(ss.sleeves)) {
      const s = ss.sleeves[sym];
      sleeves.push({
        spec_rule: s.spec_rule,
        title: sym === 'XAGUSD' ? 'Silver Daily Dual-EMA' : 'S&P 500 Daily Dual-EMA',
        symbol: s.symbol,
        mode: s.mode,
        timeframe: '1D',
        last_closed_day: s.last_closed_day,
        live_price: s.live_price,
        ema12: s.ema12,
        ema40: s.ema40,
        rvol20_pct: s.rvol20_pct,
        target_side: s.target_side,
        effective_alloc_pct: s.effective_alloc_pct,
        open_side: s.open_side,
        updated_utc: ss.updated_utc,
        validated: sym === 'XAGUSD'
          ? '3Y +75.3% · PF 1.78 · Hold-Out +10.6%'
          : '3Y +25.4% · PF 3.79 · MaxDD -10.6%',
      });
    }
  }
  return { ok: true, sleeves };
};
const sseClients = new Set();
const broadcastEvent = (ev) => {
  const payload = `data: ${JSON.stringify({ events: [ev] })}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
};
const ruleEngine = new RuleEngine({ be, root, onTrigger: broadcastEvent });

// The same request rules as the native server: a malformed number is an error, not a default.
const num = (q, k) => {
  if (!q.has(k)) return undefined;
  const v = q.get(k).trim(), n = Number(v);
  if (v === '' || !Number.isFinite(n)) throw new Error(`Parameter '${k}' must be a number`);
  return n;
};
const token = process.env.OPENTICK_TOKEN || '';
// Without a token, only requests addressed to localhost or an IP address are served, so a
// page that rebinds its domain name to this machine is refused.
const hostAllowed = (host = '') => {
  if (process.env.RENDER || process.env.ALLOW_ALL_HOSTS === '1') return true;
  if (host.startsWith('[')) return host.includes(']');
  const name = host.split(':')[0];
  if (process.env.RENDER_EXTERNAL_HOSTNAME && name === process.env.RENDER_EXTERNAL_HOSTNAME) return true;
  return name === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.endsWith('.onrender.com');
};
// A POST must come from the OpenTick page: it carries X-OpenTick, and any Origin or
// Sec-Fetch-Site the browser adds says same-origin.
const sameOriginPost = (req) => {
  const h = req.headers, origin = h.origin, site = h['sec-fetch-site'];
  if (h['x-opentick'] === undefined) return false;
  if (origin && origin !== `http://${h.host}` && origin !== `https://${h.host}`) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
};
const fail = (res, status, error) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ ok: false, error })); };
const routes = {
  'GET /api/health': () => ({ ok: true, name: 'opentick', server: 'dev' }),
  'GET /api/instruments': () => be.instruments(),
  'GET /api/candles': (q) => be.candles({ symbol: num(q, 'symbol') || 1, tf: q.get('tf') || '1m', limit: num(q, 'limit'), sma: num(q, 'sma'), ema: num(q, 'ema'),
    bb: num(q, 'bb'), bbk: num(q, 'bbk'), rsi: num(q, 'rsi'), atr: num(q, 'atr'), stochk: num(q, 'stochk'), stochd: num(q, 'stochd') }),
  'GET /api/dom': (q) => be.dom(num(q, 'symbol') || 1, num(q, 'levels') || 12),
  'GET /api/account': () => be.account(),
  'GET /api/alerts': (q) => be.alertsList(num(q, 'symbol') || 0),
  'GET /api/replay': (q) => be.replay(num(q, 'symbol') || 1),
  'GET /api/audit': () => readAudit(),
  'GET /api/donchian': () => {
    const st = readJsonSafe('.quants/donchian_state.json');
    if (st && Array.isArray(st.symbols)) return { ok: true, symbols: st.symbols };
    return { ok: true, symbols: [] };
  },
  'GET /api/strategies': () => readStrategies(),
  'GET /api/challenge': () => {
    const s = be.engine.snapshot();
    return { ok: true, ...stateDb.getChallenge(s.equity / 1e6) };
  },
  'GET /api/news': (q) => newsFeed.query({ category: q.get('category') || 'all', symbol: q.get('symbol') || '', q: q.get('q') || '', force: q.get('refresh') === '1' }),
  'GET /api/rules': () => ruleEngine.list(),
  'POST /api/rules': (q) => ruleEngine.create({
    symbol: num(q, 'symbol') || 1,
    tf: q.get('tf') || '4h',
    condition: q.get('condition') || '',
    value: q.has('value') && q.get('value') !== '' ? num(q, 'value') : undefined,
    period: q.has('period') && q.get('period') !== '' ? num(q, 'period') : undefined,
    mode: q.get('mode') || 'once',
    cooldownSec: q.has('cooldownSec') && q.get('cooldownSec') !== '' ? num(q, 'cooldownSec') : 300,
    label: q.get('label') || '',
  }),
  'POST /api/rules/toggle': (q) => ruleEngine.toggle(num(q, 'id')),
  'POST /api/rules/delete': (q) => ruleEngine.remove(num(q, 'id')),
  'POST /api/rules/test': (q) => ruleEngine.fireTest(q.has('id') && q.get('id') !== '' ? num(q, 'id') : undefined),
  'POST /api/orders': async (q) => {
    const out = await be.placeOrder({ symbol: num(q, 'symbol') || 1, side: q.get('side') ?? undefined, kind: q.get('kind') || 'MARKET', qty: num(q, 'qty'),
      price: num(q, 'price'), stop: num(q, 'stop'), sl: num(q, 'sl'), tp: num(q, 'tp') });
    stateDb.save(be); return out;
  },
  'POST /api/orders/cancel': async (q) => { const out = await be.cancelOrder(num(q, 'id')); stateDb.save(be); return out; },
  'POST /api/positions/close': async (q) => { const out = await be.closePosition(num(q, 'id'), num(q, 'qty')); stateDb.save(be); return out; },
  'POST /api/positions/modify': async (q) => { const out = await be.modifyPosition(num(q, 'id'), num(q, 'sl'), num(q, 'tp')); stateDb.save(be); return out; },
  'POST /api/account/reset': async (q) => {
    const startBal = num(q, 'balance') || 10000;
    const out = await be.resetAccount();
    be.engine.balance = Math.round(startBal * 1e6);
    stateDb.initChallenge({ firm: 'FundingPips 2 Step Pro', phase: 1, startBalance: startBal, targetPct: 6.0, dailyLimitPct: 3.0, staticLimitPct: 6.0 });
    stateDb.save(be, Math.round(startBal * 1e6));
    return { ...out, balance: startBal };
  },
  'POST /api/alerts': async (q) => {
    const out = await be.createAlert({ symbol: num(q, 'symbol') || 1, kind: q.get('kind'), p1: num(q, 'p1'), t1: num(q, 't1'), p2: num(q, 'p2'), t2: num(q, 't2'), label: q.get('label') });
    stateDb.save(be); return out;
  },
  'POST /api/alerts/delete': async (q) => { const out = await be.deleteAlert(num(q, 'id')); stateDb.save(be); return out; },
  'POST /api/replay': (q) => be.replayAction({ symbol: num(q, 'symbol') || 1, action: q.get('action'), tf: q.get('tf'), index: num(q, 'index'), value: num(q, 'value') }),
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!token && !hostAllowed(req.headers.host)) return fail(res, 403, 'Open OpenTick by localhost or an IP address, or set OPENTICK_TOKEN');
  if (token && url.pathname.startsWith('/api/') && url.pathname !== '/api/health'
      && req.headers['x-opentick-token'] !== token && url.searchParams.get('token') !== token) return fail(res, 401, 'This server needs its access token: open the page with ?token=YOUR_TOKEN');
  if (req.method === 'POST' && !sameOriginPost(req)) return fail(res, 403, 'Cross-site requests are not allowed');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(page());
  }
  if (req.method === 'GET' && url.pathname === '/donchian') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(donchianPage());
  }
  if (req.method === 'GET' && url.pathname === '/news') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(newsPage());
  }
  if (req.method === 'GET' && url.pathname === '/osul-icon.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }); return res.end(iconSvg());
  }
  if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(manifestJson());
  }
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    sseClients.add(res);
    const off = be.subscribe((p) => res.write(`data: ${JSON.stringify(p)}\n\n`));
    return req.on('close', () => { sseClients.delete(res); off(); });
  }
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return fail(res, 404, 'Not found');
  try {
    const body = await route(url.searchParams);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body));
  } catch (e) {
    fail(res, 400, e.message);
  }
}).listen(port, bindHost, () => console.log(`Osul live server running on http://${bindHost}:${port}`));
