// Crash-safe SQLite persistence for Osul PaperEngine + FundingPips $10k Challenge state.
// Uses Node.js built-in node:sqlite (WAL mode + FULL synchronous) so trades survive PC power loss & reboots.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export class StateDB {
  constructor(dbPath) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS account_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        starting_balance_micro INTEGER NOT NULL,
        balance_micro INTEGER NOT NULL,
        realized_micro INTEGER NOT NULL,
        fees_micro INTEGER NOT NULL,
        next_id INTEGER NOT NULL,
        next_alert_id INTEGER NOT NULL,
        updated_utc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY,
        symbol_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty_micro INTEGER NOT NULL,
        entry_micro INTEGER NOT NULL,
        mark_micro INTEGER NOT NULL,
        sl_micro INTEGER NOT NULL,
        tp_micro INTEGER NOT NULL,
        margin_micro INTEGER NOT NULL,
        pnl_micro INTEGER NOT NULL,
        opened_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY,
        symbol_id INTEGER NOT NULL,
        side TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        triggered INTEGER NOT NULL,
        qty_micro INTEGER NOT NULL,
        limit_micro INTEGER NOT NULL,
        stop_micro INTEGER NOT NULL,
        sl_micro INTEGER NOT NULL,
        tp_micro INTEGER NOT NULL,
        reserved_micro INTEGER NOT NULL,
        created_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS closed_trades (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        pos_id INTEGER NOT NULL,
        symbol_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty_micro INTEGER NOT NULL,
        entry_micro INTEGER NOT NULL,
        exit_micro INTEGER NOT NULL,
        pnl_micro INTEGER NOT NULL,
        fee_micro INTEGER NOT NULL,
        reason TEXT NOT NULL,
        partial INTEGER NOT NULL,
        remaining_micro INTEGER NOT NULL,
        closed_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fills (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL,
        symbol_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty_micro INTEGER NOT NULL,
        price_micro INTEGER NOT NULL,
        fee_micro INTEGER NOT NULL,
        filled_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS price_alerts (
        id INTEGER PRIMARY KEY,
        symbol_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        p1 REAL NOT NULL,
        t1 INTEGER NOT NULL,
        p2 REAL NOT NULL,
        t2 INTEGER NOT NULL,
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        last_fired INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS challenge_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        firm TEXT NOT NULL,
        phase INTEGER NOT NULL,
        start_balance REAL NOT NULL,
        target_pct REAL NOT NULL,
        daily_limit_pct REAL NOT NULL,
        static_limit_pct REAL NOT NULL,
        sod_date TEXT NOT NULL,
        sod_equity REAL NOT NULL,
        status TEXT NOT NULL,
        updated_utc TEXT NOT NULL
      );
    `);
  }

  _symName(be, symbolId) {
    const m = be.markets?.find((x) => x.inst.id === symbolId);
    return m ? m.inst.symbol : String(symbolId);
  }

  hasSavedState() {
    const row = this.db.prepare('SELECT id FROM account_state WHERE id = 1').get();
    return Boolean(row);
  }

  restore(be) {
    const acct = this.db.prepare('SELECT * FROM account_state WHERE id = 1').get();
    if (!acct) return false;
    const eng = be.engine;
    eng.balance = Number(acct.balance_micro);
    eng.realized = Number(acct.realized_micro);
    eng.fees = Number(acct.fees_micro);
    eng.nextId = Number(acct.next_id);
    be.nextAlertId = Number(acct.next_alert_id);

    eng.positions = this.db.prepare('SELECT * FROM positions ORDER BY id ASC').all().map((r) => ({
      id: Number(r.id),
      symbolId: Number(r.symbol_id),
      side: r.side,
      qty: Number(r.qty_micro),
      entry: Number(r.entry_micro),
      mark: Number(r.mark_micro),
      sl: Number(r.sl_micro),
      tp: Number(r.tp_micro),
      margin: Number(r.margin_micro),
      pnl: Number(r.pnl_micro),
      openedMs: Number(r.opened_ms),
    }));

    eng.orders = this.db.prepare('SELECT * FROM orders ORDER BY id ASC').all().map((r) => ({
      id: Number(r.id),
      symbolId: Number(r.symbol_id),
      side: r.side,
      kind: r.kind,
      status: r.status,
      triggered: Boolean(r.triggered),
      qty: Number(r.qty_micro),
      limit: Number(r.limit_micro),
      stop: Number(r.stop_micro),
      sl: Number(r.sl_micro),
      tp: Number(r.tp_micro),
      reserved: Number(r.reserved_micro),
      createdMs: Number(r.created_ms),
    }));

    eng.closed = this.db.prepare('SELECT * FROM closed_trades ORDER BY seq ASC').all().map((r) => ({
      id: Number(r.pos_id),
      symbolId: Number(r.symbol_id),
      side: r.side,
      qty: Number(r.qty_micro),
      entry: Number(r.entry_micro),
      exit: Number(r.exit_micro),
      pnl: Number(r.pnl_micro),
      fee: Number(r.fee_micro),
      reason: r.reason,
      partial: Boolean(r.partial),
      remaining: Number(r.remaining_micro),
      ms: Number(r.closed_ms),
    }));

    eng.fills = this.db.prepare('SELECT * FROM fills ORDER BY id ASC').all().map((r) => ({
      id: Number(r.id),
      orderId: Number(r.order_id),
      symbolId: Number(r.symbol_id),
      side: r.side,
      qty: Number(r.qty_micro),
      price: Number(r.price_micro),
      fee: Number(r.fee_micro),
      ms: Number(r.filled_ms),
    }));

    be.alerts = this.db.prepare('SELECT * FROM price_alerts ORDER BY id ASC').all().map((r) => ({
      id: Number(r.id),
      symbolId: Number(r.symbol_id),
      kind: r.kind,
      p1: Number(r.p1),
      t1: Number(r.t1),
      p2: Number(r.p2),
      t2: Number(r.t2),
      label: r.label,
      enabled: Boolean(r.enabled),
      lastFired: Number(r.last_fired),
    }));

    // Re-mark restored open positions immediately against latest market prices
    const now = Date.now();
    for (const m of be.markets) {
      if (m.last > 0) eng.mark(m.inst.id, Math.round(m.last * 1e6), now);
    }
    return true;
  }

  save(be, startingBalanceMicro = null) {
    const eng = be.engine;
    const nowIso = new Date().toISOString();
    const prev = this.db.prepare('SELECT starting_balance_micro FROM account_state WHERE id = 1').get();
    const startBal = startingBalanceMicro != null
      ? Math.round(startingBalanceMicro)
      : (prev ? Number(prev.starting_balance_micro) : Math.round(eng.balance));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO account_state (id, starting_balance_micro, balance_micro, realized_micro, fees_micro, next_id, next_alert_id, updated_utc)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          starting_balance_micro = excluded.starting_balance_micro,
          balance_micro = excluded.balance_micro,
          realized_micro = excluded.realized_micro,
          fees_micro = excluded.fees_micro,
          next_id = excluded.next_id,
          next_alert_id = excluded.next_alert_id,
          updated_utc = excluded.updated_utc
      `).run(startBal, eng.balance, eng.realized, eng.fees, eng.nextId, be.nextAlertId || 1, nowIso);

      this.db.exec('DELETE FROM positions');
      const insPos = this.db.prepare(`
        INSERT INTO positions (id, symbol_id, symbol, side, qty_micro, entry_micro, mark_micro, sl_micro, tp_micro, margin_micro, pnl_micro, opened_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const p of eng.positions) {
        insPos.run(p.id, p.symbolId, this._symName(be, p.symbolId), p.side, p.qty, p.entry, p.mark, p.sl || 0, p.tp || 0, p.margin, p.pnl, p.openedMs || 0);
      }

      this.db.exec('DELETE FROM orders');
      const insOrd = this.db.prepare(`
        INSERT INTO orders (id, symbol_id, side, kind, status, triggered, qty_micro, limit_micro, stop_micro, sl_micro, tp_micro, reserved_micro, created_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const o of eng.orders) {
        insOrd.run(o.id, o.symbolId, o.side, o.kind, o.status, o.triggered ? 1 : 0, o.qty, o.limit || 0, o.stop || 0, o.sl || 0, o.tp || 0, o.reserved || 0, o.createdMs || 0);
      }

      this.db.exec('DELETE FROM closed_trades');
      const insClosed = this.db.prepare(`
        INSERT INTO closed_trades (pos_id, symbol_id, symbol, side, qty_micro, entry_micro, exit_micro, pnl_micro, fee_micro, reason, partial, remaining_micro, closed_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of eng.closed) {
        insClosed.run(c.id, c.symbolId, this._symName(be, c.symbolId), c.side, c.qty, c.entry, c.exit, c.pnl, c.fee, c.reason || 'MANUAL', c.partial ? 1 : 0, c.remaining || 0, c.ms || 0);
      }

      this.db.exec('DELETE FROM fills');
      const insFill = this.db.prepare(`
        INSERT INTO fills (id, order_id, symbol_id, symbol, side, qty_micro, price_micro, fee_micro, filled_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const f of eng.fills) {
        insFill.run(f.id, f.orderId || 0, f.symbolId, this._symName(be, f.symbolId), f.side, f.qty, f.price, f.fee, f.ms || 0);
      }

      this.db.exec('DELETE FROM price_alerts');
      const insAl = this.db.prepare(`
        INSERT INTO price_alerts (id, symbol_id, kind, p1, t1, p2, t2, label, enabled, last_fired)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const a of (be.alerts || [])) {
        insAl.run(a.id, a.symbolId, a.kind, a.p1, a.t1 || 0, a.p2 || 0, a.t2 || 0, a.label || '', a.enabled ? 1 : 0, a.lastFired || 0);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  initChallenge({ firm = 'FundingPips 2 Step Pro', phase = 1, startBalance = 10000, targetPct = 6.0, dailyLimitPct = 3.0, staticLimitPct = 6.0 } = {}) {
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO challenge_state (id, firm, phase, start_balance, target_pct, daily_limit_pct, static_limit_pct, sod_date, sod_equity, status, updated_utc)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
      ON CONFLICT(id) DO UPDATE SET
        firm = excluded.firm,
        phase = excluded.phase,
        start_balance = excluded.start_balance,
        target_pct = excluded.target_pct,
        daily_limit_pct = excluded.daily_limit_pct,
        static_limit_pct = excluded.static_limit_pct,
        sod_date = excluded.sod_date,
        sod_equity = excluded.sod_equity,
        status = 'ACTIVE',
        updated_utc = excluded.updated_utc
    `).run(firm, phase, startBalance, targetPct, dailyLimitPct, staticLimitPct, today, startBalance, nowIso);
  }

  getChallenge(currentEquity) {
    let row = this.db.prepare('SELECT * FROM challenge_state WHERE id = 1').get();
    if (!row) {
      this.initChallenge();
      row = this.db.prepare('SELECT * FROM challenge_state WHERE id = 1').get();
    }
    const today = new Date().toISOString().slice(0, 10);
    if (row.sod_date !== today && Number.isFinite(currentEquity) && currentEquity > 0) {
      this.db.prepare('UPDATE challenge_state SET sod_date = ?, sod_equity = ?, updated_utc = ? WHERE id = 1')
        .run(today, currentEquity, new Date().toISOString());
      row.sod_date = today;
      row.sod_equity = currentEquity;
    }
    const startBal = Number(row.start_balance);
    const targetEq = startBal * (1 + Number(row.target_pct) / 100);
    const staticFloor = startBal * (1 - Number(row.static_limit_pct) / 100);
    const sodEq = Number(row.sod_equity);
    const dailyFloor = sodEq * (1 - Number(row.daily_limit_pct) / 100);
    const dailyPnl = currentEquity - sodEq;
    const totalPnl = currentEquity - startBal;
    const progressPct = Math.max(0, Math.min(100, (totalPnl / (targetEq - startBal)) * 100));
    const shieldMode = currentEquity < startBal * 0.975 ? 'SHIELD_50PCT' : (currentEquity >= startBal * 1.04 ? 'FINISH_LOCK_70PCT' : 'NORMAL');
    return {
      firm: row.firm,
      phase: Number(row.phase),
      startBalance: startBal,
      currentEquity: +currentEquity.toFixed(2),
      targetBalance: +targetEq.toFixed(2),
      staticFloor: +staticFloor.toFixed(2),
      sodDate: row.sod_date,
      sodEquity: +sodEq.toFixed(2),
      dailyFloor: +dailyFloor.toFixed(2),
      dailyPnl: +dailyPnl.toFixed(2),
      dailyPnlPct: +((dailyPnl / sodEq) * 100).toFixed(2),
      totalPnl: +totalPnl.toFixed(2),
      totalPnlPct: +((totalPnl / startBal) * 100).toFixed(2),
      progressPct: +progressPct.toFixed(1),
      shieldMode,
      status: row.status,
      dbPath: this.dbPath,
    };
  }

  close() {
    try { this.db.close(); } catch {}
  }
}
