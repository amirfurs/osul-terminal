// Server-side rule-based alert engine for Osul.
// Persists rules to .quants/rules.json and triggered events to .quants/alerts.jsonl.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const VALID_CONDITIONS = new Set([
  'price_above',
  'price_below',
  'close_above_hh20',
  'close_below_ll20',
  'dist_trigger_lt',
  'rsi_above',
  'rsi_below',
  'close_above_sma',
  'close_below_sma',
  'atr_above',
]);

const PRICE_CONDITIONS = new Set(['price_above', 'price_below']);
const VALUE_REQUIRED = new Set([
  'price_above',
  'price_below',
  'dist_trigger_lt',
  'rsi_above',
  'rsi_below',
  'atr_above',
]);

function computeRsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let avgG = 0;
  let avgL = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgG += d;
    else avgL -= d;
  }
  avgG /= period;
  avgL /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (avgL === 0) return 100;
  return 100 - 100 / (1 + avgG / avgL);
}

function computeAtr(bars, period = 14) {
  if (bars.length < 2) return null;
  let atr = bars[0].h - bars[0].l;
  let sum = atr;
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].h, l = bars[i].l, pc = bars[i - 1].c;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (i < period) {
      sum += tr;
      atr = sum / (i + 1);
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
  }
  return atr;
}

function computeSma(closes, period) {
  if (closes.length < period) return null;
  let s = 0;
  for (let i = closes.length - period; i < closes.length; i++) s += closes[i];
  return s / period;
}

function donchian20(bars, idx) {
  if (idx < 20) return null;
  let hh = -Infinity;
  let ll = Infinity;
  for (let i = idx - 20; i < idx; i++) {
    if (bars[i].h > hh) hh = bars[i].h;
    if (bars[i].l < ll) ll = bars[i].l;
  }
  return { hh, ll };
}

export class RuleEngine {
  constructor({ be, root, onTrigger }) {
    this.be = be;
    this.onTrigger = onTrigger || (() => {});
    this.quantsDir = process.env.OSUL_DATA_DIR || (process.env.RENDER ? path.join(root, 'data') : path.join(root, '..', '.quants'));
    this.rulesPath = path.join(this.quantsDir, 'rules.json');
    this.logPath = path.join(this.quantsDir, 'alerts.jsonl');
    this.rules = [];
    this.nextId = 1;
    this.candleCache = new Map();
    this.lastBarScanMs = 0;
    this.evaluating = false;

    mkdirSync(this.quantsDir, { recursive: true });
    this._load();
    this.timer = setInterval(() => this.tick(), 2000);
  }

  _load() {
    if (!existsSync(this.rulesPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.rulesPath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.rules = parsed;
        this.nextId = this.rules.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
      }
    } catch {
      this.rules = [];
    }
  }

  _save() {
    mkdirSync(this.quantsDir, { recursive: true });
    writeFileSync(this.rulesPath, JSON.stringify(this.rules, null, 2), 'utf8');
  }

  _appendHistory(ev) {
    mkdirSync(this.quantsDir, { recursive: true });
    appendFileSync(this.logPath, JSON.stringify(ev) + '\n', 'utf8');
  }

  readHistory(limit = 50) {
    if (!existsSync(this.logPath)) return [];
    try {
      const raw = readFileSync(this.logPath, 'utf8');
      return raw.split(/\r?\n/).filter(Boolean).slice(-limit).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  list() {
    return {
      rules: this.rules,
      history: this.readHistory(50).reverse(),
    };
  }

  async create({ symbol, tf = '4h', condition, value, period, mode = 'once', cooldownSec = 300, label = '' }) {
    const symId = Number(symbol) || 1;
    if (!VALID_CONDITIONS.has(condition)) throw new Error(`Unsupported condition '${condition}'`);
    const insts = (await Promise.resolve(this.be.instruments())) || [];
    const inst = insts.find((i) => i.id === symId);
    if (!inst) throw new Error(`Unknown symbol id ${symId}`);

    let numVal = value === undefined || value === null || value === '' ? null : Number(value);
    if (VALUE_REQUIRED.has(condition) && (numVal === null || !Number.isFinite(numVal))) {
      throw new Error(`Condition '${condition}' requires a numeric value`);
    }

    const numPeriod = period && Number.isFinite(Number(period)) ? Math.max(2, Math.min(500, Math.round(Number(period)))) : 300;
    const cleanMode = mode === 'repeat' ? 'repeat' : 'once';
    const cd = Math.max(10, Math.min(86400, Number(cooldownSec) || 300));
    const cleanTf = ['1m', '5m', '15m', '1h', '4h', '1d'].includes(tf) ? tf : '4h';

    const rule = {
      id: this.nextId++,
      symbolId: symId,
      symbol: inst.symbol,
      tf: PRICE_CONDITIONS.has(condition) ? 'live' : cleanTf,
      condition,
      value: numVal,
      period: (condition === 'close_above_sma' || condition === 'close_below_sma') ? numPeriod : null,
      mode: cleanMode,
      cooldownSec: cd,
      label: String(label || '').trim().slice(0, 120),
      enabled: true,
      status: 'active', // 'active' | 'paused' | 'triggered'
      wasTrue: false,
      lastTriggeredMs: 0,
      triggerCount: 0,
      createdMs: Date.now(),
    };
    this.rules.push(rule);
    this._save();
    return { ok: true, rule };
  }

  toggle(id) {
    const r = this.rules.find((x) => x.id === Number(id));
    if (!r) throw new Error(`Rule ${id} not found`);
    if (r.enabled && r.status === 'active') {
      r.enabled = false;
      r.status = 'paused';
    } else {
      r.enabled = true;
      r.status = 'active';
      r.wasTrue = false;
    }
    this._save();
    return { ok: true, rule: r };
  }

  remove(id) {
    const idx = this.rules.findIndex((x) => x.id === Number(id));
    if (idx === -1) throw new Error(`Rule ${id} not found`);
    this.rules.splice(idx, 1);
    this._save();
    return { ok: true, id: Number(id) };
  }

  fireTest(id) {
    const r = id ? this.rules.find((x) => x.id === Number(id)) : null;
    const ev = {
      type: 'rule_alert',
      test: true,
      ruleId: r ? r.id : 0,
      symbolId: r ? r.symbolId : 1,
      symbol: r ? r.symbol : 'BTCUSDT',
      condition: r ? r.condition : 'test',
      label: r?.label || 'Test Rule Alert',
      detail: r ? `Test trigger for ${r.symbol} (${r.condition})` : 'Notification test — toast, chime, and desktop alerts are working',
      value: r ? r.value : null,
      ts: new Date().toISOString(),
    };
    this.onTrigger(ev);
    return { ok: true, event: ev };
  }

  async _getCandles(symId, tf) {
    const key = `${symId}|${tf}`;
    const now = Date.now();
    const cached = this.candleCache.get(key);
    if (cached && now - cached.ms < 4500) return cached.bars;
    const res = await this.be.candles({ symbol: symId, tf, limit: 350 });
    const bars = res?.candles || [];
    this.candleCache.set(key, { ms: now, bars });
    return bars;
  }

  async _evaluateRule(rule, instById) {
    const inst = instById.get(rule.symbolId);
    if (!inst) return null;

    if (rule.condition === 'price_above') {
      const p = Number(inst.last);
      return { matched: p >= rule.value, detail: `Live ${p} >= ${rule.value}`, actual: p };
    }
    if (rule.condition === 'price_below') {
      const p = Number(inst.last);
      return { matched: p <= rule.value, detail: `Live ${p} <= ${rule.value}`, actual: p };
    }

    const bars = await this._getCandles(rule.symbolId, rule.tf || '4h');
    if (bars.length < 25) return null;
    // Evaluate strictly on the last CLOSED candle to avoid intra-bar repainting
    const idx = bars.length - 2;
    const closedBars = bars.slice(0, idx + 1);
    const closes = closedBars.map((b) => b.c);
    const c = closes[closes.length - 1];

    if (rule.condition === 'close_above_hh20' || rule.condition === 'close_below_ll20') {
      const ch = donchian20(bars, idx);
      if (!ch) return null;
      if (rule.condition === 'close_above_hh20') {
        return { matched: c > ch.hh, detail: `Closed ${c.toFixed(4)} > HH20 ${ch.hh.toFixed(4)} (${rule.tf})`, actual: c };
      }
      return { matched: c < ch.ll, detail: `Closed ${c.toFixed(4)} < LL20 ${ch.ll.toFixed(4)} (${rule.tf})`, actual: c };
    }

    if (rule.condition === 'dist_trigger_lt') {
      const ch = donchian20(bars, idx);
      const sma300 = computeSma(closes, 300);
      if (!ch || sma300 === null) return null;
      const bear = c <= sma300;
      const trig = bear ? ch.ll : ch.hh;
      const distPct = Math.abs((c - trig) / c) * 100;
      const sideTxt = bear ? 'LL20' : 'HH20';
      return {
        matched: distPct <= rule.value,
        detail: `${distPct.toFixed(2)}% from ${sideTxt} (${trig.toFixed(4)}) <= ${rule.value}%`,
        actual: Number(distPct.toFixed(3)),
      };
    }

    if (rule.condition === 'rsi_above' || rule.condition === 'rsi_below') {
      const rsi = computeRsi(closes, 14);
      if (rsi === null) return null;
      const matched = rule.condition === 'rsi_above' ? rsi >= rule.value : rsi <= rule.value;
      const op = rule.condition === 'rsi_above' ? '>=' : '<=';
      return { matched, detail: `RSI(14) ${rsi.toFixed(1)} ${op} ${rule.value} (${rule.tf})`, actual: Number(rsi.toFixed(2)) };
    }

    if (rule.condition === 'close_above_sma' || rule.condition === 'close_below_sma') {
      const p = rule.period || 300;
      const sma = computeSma(closes, p);
      if (sma === null) return null;
      const matched = rule.condition === 'close_above_sma' ? c > sma : c < sma;
      const op = rule.condition === 'close_above_sma' ? '>' : '<';
      return { matched, detail: `Closed ${c.toFixed(4)} ${op} SMA(${p}) ${sma.toFixed(4)} (${rule.tf})`, actual: c };
    }

    if (rule.condition === 'atr_above') {
      const atr = computeAtr(closedBars, 14);
      if (atr === null) return null;
      return { matched: atr >= rule.value, detail: `ATR(14) ${atr.toFixed(4)} >= ${rule.value} (${rule.tf})`, actual: Number(atr.toFixed(4)) };
    }

    return null;
  }

  async tick() {
    if (this.evaluating) return;
    const active = this.rules.filter((r) => r.enabled && r.status === 'active');
    if (!active.length) return;

    this.evaluating = true;
    try {
      const now = Date.now();
      const doBars = now - this.lastBarScanMs >= 4800;
      if (doBars) this.lastBarScanMs = now;

      const insts = (await Promise.resolve(this.be.instruments())) || [];
      const instById = new Map(insts.map((i) => [i.id, i]));
      let dirty = false;

      for (const rule of active) {
        const isPrice = PRICE_CONDITIONS.has(rule.condition);
        if (!isPrice && !doBars) continue;

        let res = null;
        try {
          res = await this._evaluateRule(rule, instById);
        } catch {
          continue;
        }
        if (!res) continue;

        if (!res.matched) {
          if (rule.wasTrue) {
            rule.wasTrue = false;
            dirty = true;
          }
          continue;
        }

        const cooledDown = now - (rule.lastTriggeredMs || 0) >= (rule.cooldownSec || 300) * 1000;
        const shouldFire = !rule.wasTrue && (rule.mode === 'once' || cooledDown);
        if (!shouldFire) continue;

        rule.wasTrue = true;
        rule.lastTriggeredMs = now;
        rule.triggerCount = (rule.triggerCount || 0) + 1;
        if (rule.mode === 'once') {
          rule.enabled = false;
          rule.status = 'triggered';
        }
        dirty = true;

        const ev = {
          type: 'rule_alert',
          ruleId: rule.id,
          symbolId: rule.symbolId,
          symbol: rule.symbol,
          tf: rule.tf,
          condition: rule.condition,
          label: rule.label || `${rule.symbol} ${rule.condition}`,
          detail: res.detail,
          value: res.actual,
          ts: new Date(now).toISOString(),
        };
        this._appendHistory(ev);
        this.onTrigger(ev);
      }

      if (dirty) this._save();
    } finally {
      this.evaluating = false;
    }
  }
}
