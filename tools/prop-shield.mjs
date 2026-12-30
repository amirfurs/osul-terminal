// Pure Node.js FundingPips $10,000 Prop Shield Evaluator for cloud/Render deployments.
// Mirrors trader/live_prop_10k.py (Daily Dual-EMA 12/40 + 12% Vol-Targeting + Prop Shield guardrails)
// with zero Python or npm dependencies.

const TARGET_VOL = 0.12;
const DAILY_STOP_PCT = 0.015;
const SLEEVE_MAX_DAY_RISK = 0.010;
const FINISH_LOCK_EQUITY_MULT = 1.0605;

const SLEEVES = [
  { spec_rule: 'prop_gold_ema12_40', title: 'Gold · XAUUSD', symbol: 'XAUUSD', mt5_symbol: 'XAUUSD', source: 'yahoo', ticker: 'GC=F', weight: 0.50, allowShort: true, mt5OzPerLot: 100.0 },
  { spec_rule: 'prop_us500_ema12_40', title: 'S&P 500 · US500 (Long-Only)', symbol: 'SPY', mt5_symbol: 'US500', source: 'yahoo', ticker: 'SPY', weight: 0.30, allowShort: false, mt5OzPerLot: null },
  { spec_rule: 'prop_btc_ema12_40', title: 'Bitcoin · BTCUSD', symbol: 'BTCUSDT', mt5_symbol: 'BTCUSD', source: 'binance', ticker: 'BTCUSDT', weight: 0.20, allowShort: true, mt5OzPerLot: 1.0 },
];

async function fetchDailyClosed(be, instId, source, ticker) {
  // Primary: use LiveBackend's built-in cached 1d candle fetcher (already timeout-guarded)
  try {
    const res = await be.candles({ symbol: instId, tf: '1d', limit: 150 });
    const raw = (res && res.candles) || [];
    if (raw.length >= 46) return raw.slice(0, -1);
  } catch {}

  const signal = AbortSignal.timeout(10000);
  if (source === 'binance') {
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(ticker)}&interval=1d&limit=120`, {
      headers: { 'User-Agent': 'Osul-PropShield/1.0' },
      signal,
    });
    if (!r.ok) throw new Error(`Binance 1d HTTP ${r.status}`);
    const rows = await r.json();
    const bars = rows.map((k) => ({ t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
    return bars.length > 1 ? bars.slice(0, -1) : bars;
  }
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=6mo`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal,
  });
  if (!r.ok) throw new Error(`Yahoo 1d HTTP ${r.status}`);
  const d = await r.json();
  const res = d?.chart?.result?.[0];
  if (!res) return [];
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
    if (o == null || h == null || l == null || c == null || o <= 0 || c <= 0) continue;
    bars.push({ t: Number(ts[i]), o: +o, h: +h, l: +l, c: +c });
  }
  return bars.length > 1 ? bars.slice(0, -1) : bars;
}

function emaLast(vals, p) {
  const k = 2 / (p + 1);
  let e = vals.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
  return e;
}

function atr14Last(bars) {
  const trs = [bars[0].h - bars[0].l];
  for (let i = 1; i < bars.length; i++) {
    trs.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c)));
  }
  let a = trs.slice(0, 14).reduce((x, y) => x + y, 0) / 14;
  for (let i = 14; i < trs.length; i++) a = (a * 13 + trs[i]) / 14;
  return a;
}

function rvol20Last(closes, annDays) {
  const rets = [];
  for (let i = closes.length - 20; i < closes.length; i++) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(v) * Math.sqrt(annDays);
}

const snapTick = (v, tick) => (tick > 0 ? +(Math.round(v / tick) * tick).toFixed(6) : +v.toFixed(2));

export class PropShieldRunner {
  constructor({ be, stateDb, execute = true, intervalMs = 300_000 }) {
    this.be = be;
    this.stateDb = stateDb;
    this.execute = execute;
    this.intervalMs = intervalMs;
    this.latestState = null;
    this.timer = null;
    this.retryTimer = null;
  }

  start() {
    setTimeout(() => {
      this.runOnce()
        .then((res) => {
          if (!res || !res.sleeves || res.sleeves.length < 3) {
            this.retryTimer = setTimeout(() => this.runOnce().catch(() => {}), 20_000);
          }
        })
        .catch((e) => console.warn('PropShield init warning:', e.message));
    }, 2000);
    this.timer = setInterval(() => {
      this.runOnce().catch((e) => console.warn('PropShield loop warning:', e.message));
    }, this.intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  async runOnce() {
    const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const insts = await this.be.instruments();
    const bySym = Object.fromEntries(insts.map((i) => [i.symbol, i]));
    const snap = this.be.engine.snapshot();
    const equity = snap.equity / 1e6;
    const ch = this.stateDb.getChallenge(equity);
    const startBal = Number(ch.startBalance);
    const sodEq = Number(ch.sodEquity);
    const dailyPnl = equity - sodEq;
    const dailyPnlPct = dailyPnl / Math.max(1, sodEq);

    let shieldMult = 1.0;
    let shieldLabel = 'NORMAL 1.0x';
    if (equity < startBal * 0.975) {
      shieldMult = 0.5;
      shieldLabel = 'SHIELD 0.5x (DD Defense)';
    } else if (equity >= startBal * 1.04) {
      shieldMult = 0.7;
      shieldLabel = 'FINISH LOCK 0.7x';
    }

    const out = {
      updated_utc: nowStr,
      challenge: ch,
      shield_label: shieldLabel,
      shield_mult: shieldMult,
      halted_reason: null,
      sleeves: [],
    };

    const acct = await this.be.account();
    const openPositions = acct.positions || [];

    if (equity >= startBal * FINISH_LOCK_EQUITY_MULT) {
      out.halted_reason = `PHASE TARGET PASSED (+${(((equity / startBal) - 1) * 100).toFixed(2)}% >= +6.05%)! All positions flattened.`;
      if (this.execute && openPositions.length) {
        for (const p of openPositions) await this.be.closePosition(p.id);
        this.stateDb.save(this.be);
      }
      this.latestState = out;
      return out;
    }

    if (dailyPnlPct <= -DAILY_STOP_PCT) {
      out.halted_reason = `DAILY SHIELD TRIGGERED (${(dailyPnlPct * 100).toFixed(2)}% <= -1.50%) — halted until 00:00 UTC reset.`;
      if (this.execute && openPositions.length) {
        for (const p of openPositions) await this.be.closePosition(p.id);
        this.stateDb.save(this.be);
      }
      this.latestState = out;
      return out;
    }

    const todayUtc = new Date().toISOString().slice(0, 10);

    for (const sl of SLEEVES) {
      const inst = bySym[sl.symbol];
      if (!inst || !(inst.last > 0)) continue;
      let bars;
      try { bars = await fetchDailyClosed(this.be, inst.id, sl.source, sl.ticker); } catch (e) { console.warn(`PropShield ${sl.symbol} fetch error:`, e.message); continue; }
      if (bars.length < 45) continue;

      const closes = bars.map((b) => b.c);
      const e12 = emaLast(closes, 12);
      const e40 = emaLast(closes, 40);
      const atr14 = atr14Last(bars);
      const rvol20 = rvol20Last(closes, sl.source === 'binance' ? 365 : 252);
      const lastDay = new Date(bars[bars.length - 1].t * 1000).toISOString().slice(0, 10);

      const target = e12 > e40 ? 'LONG' : (sl.allowShort ? 'SHORT' : 'FLAT');
      const livePx = Number(inst.last);
      const rawMult = Math.min(1.5, TARGET_VOL / Math.max(0.05, rvol20));
      let notional = equity * sl.weight * rawMult * shieldMult;
      let qty = Number((notional / livePx).toFixed(sl.symbol === 'BTCUSDT' ? 4 : 2));
      if (sl.symbol === 'XAUUSD' && target !== 'FLAT') {
        qty = Math.max(1.0, Number((notional / livePx).toFixed(2)));
        notional = qty * livePx;
      }

      const maxRiskUsd = equity * (SLEEVE_MAX_DAY_RISK * (sl.weight >= 0.4 ? 1.0 : 0.5)) * shieldMult;
      const stopDist = Math.min(2.5 * atr14, maxRiskUsd / Math.max(1e-6, qty));
      const stopPx = snapTick(target === 'LONG' ? livePx - stopDist : livePx + stopDist, inst.tick);
      const estRiskUsd = Math.abs(livePx - stopPx) * qty;
      const copyLots = sl.mt5OzPerLot
        ? `${Math.max(0.01, +(qty / sl.mt5OzPerLot).toFixed(2)).toFixed(2)} lot`
        : `Risk $${Math.round(estRiskUsd)} (~$${Math.round(notional).toLocaleString('en-US')})`;

      const curAcct = await this.be.account();
      const curPos = (curAcct.positions || []).find((p) => p.symbolId === inst.id) || null;
      const stoppedToday = (curAcct.closed || []).some((c) =>
        c.symbolId === inst.id && String(c.reason || '').toUpperCase() === 'STOP_LOSS'
        && new Date(Number(c.ms || 0)).toISOString().slice(0, 10) === todayUtc
      );

      out.sleeves.push({
        spec_rule: sl.spec_rule,
        title: sl.title,
        symbol: sl.symbol,
        mt5_symbol: sl.mt5_symbol,
        mode: sl.allowShort ? 'Long/Short' : 'Long-Only',
        weight_pct: Math.round(sl.weight * 100),
        last_closed_day: lastDay,
        live_price: +livePx.toFixed(2),
        ema12: +e12.toFixed(2),
        ema40: +e40.toFixed(2),
        rvol20_pct: +(rvol20 * 100).toFixed(1),
        target_side: stoppedToday && !curPos ? 'COOLDOWN' : target,
        copy_lots: stoppedToday && !curPos ? 'Wait 00:00 UTC (SL hit today)' : (target !== 'FLAT' ? copyLots : 'FLAT (Cash)'),
        stop_price: target !== 'FLAT' ? stopPx : null,
        max_risk_usd: target !== 'FLAT' ? +estRiskUsd.toFixed(2) : 0,
        effective_alloc_pct: target !== 'FLAT' ? +((notional / Math.max(1, equity)) * 100).toFixed(1) : 0,
        open_side: curPos ? curPos.side : null,
      });

      if (!this.execute) continue;
      if ((!curPos && (target === 'FLAT' || stoppedToday)) || (curPos && curPos.side === target)) continue;

      try {
        if (curPos) {
          await this.be.closePosition(curPos.id);
          this.stateDb.save(this.be);
        }
        if (target !== 'FLAT' && qty > 0) {
          await this.be.placeOrder({ symbol: inst.id, side: target, kind: 'MARKET', qty, sl: stopPx });
          this.stateDb.save(this.be);
        }
      } catch (err) {
        console.warn(`PropShield order warning (${sl.symbol}):`, err.message);
      }
    }

    if (out.sleeves.length) this.latestState = out;
    return out;
  }
}
