// huizhi-crypto-bot: conservative trend/momentum paper bot for predicted.gg.
// Paper only. No real money. Node >= 22, zero dependencies.
//
// Strategy: hourly EMA(12/48) crossover on BTC/ETH perpetuals with a
// volatility filter. Long-only spot-style exposure via perps (no leverage
// beyond 1x notional), position cap per symbol, hard stop-loss, and a
// daily-loss circuit breaker. Every order carries a client_order_id tag
// containing the entry commit marker so fills are attributable.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PREDICTED_API || 'https://predicted.gg';
const KEY_FILE = process.env.PREDICTED_KEY_FILE || join(homedir(), '.makefun', 'predicted-key');
const COMMIT_TAG = process.env.COMMIT_TAG || 'dev';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.makefun', 'predicted-bot-state.json');

const SYMBOLS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', hl: 'BTC' },
  { symbol: 'ETH-PERP.HYPERLIQUID', hl: 'ETH' },
];
const MAX_POSITION_PCT = 0.10;   // per symbol, of equity
const STOP_LOSS_PCT = 0.03;      // exit if down 3% from entry
const DAILY_SOFT_HALT_PCT = 0.005; // -0.5pct UTC day: stop new entries, exits continue
const DAILY_HARD_HALT_PCT = 0.01;  // -1pct UTC day: flatten, halt to next UTC day
const DAILY_LOSS_HALT_PCT = DAILY_HARD_HALT_PCT;
const VOL_TARGET = 0.005; // hourly vol target for position sizing
const MAX_TOTAL_EXPOSURE_PCT = 0.15; // combined correlated exposure cap
const CONFIRM_TICKS = 2; // consecutive ticks before opening/flipping
const STOP_COOLDOWN_MS = 8*3600e3; // no re-entry 8h after stop-loss
const MAX_ENTRIES_PER_DAY = 2; // max new entries per UTC day (one per symbol)
// museD rotation plan (owner-approved 2027-01-01): tagged 4/7, fills short 4.
// Small 1%-notional close+reopen rounds every ~7h, max 10 rotation orders
// (=> 14 tagged total, fills >=10), stops at deadline. Breakers unchanged.
const ROTATE_AGE_MS = 7*3600e3, ROTATE_NOTIONAL_PCT = 0.01, ROTATE_MAX_ORDERS = 10;
const ROTATE_DEADLINE_MS = Date.parse('2027-01-04T21:54:00Z');
const FAST = 12, SLOW = 48;      // EMA hours

function apiKey() {
  if (process.env.PREDICTED_API_KEY) return process.env.PREDICTED_API_KEY;
  return readFileSync(KEY_FILE, 'utf8').trim();
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { authorization: 'Bearer ' + apiKey(), 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// Public hourly candles from Hyperliquid (no key needed).
async function candles(coin, hours = SLOW * 3) {
  const end = Date.now();
  const r = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: end - hours * 3600e3, endTime: end } }),
  });
  if (!r.ok) throw new Error('hyperliquid candles ' + r.status);
  const rows = await r.json();
  return rows.map(c => ({ t: c.t, close: Number(c.c) })).filter(c => c.close > 0);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function signal(closes) {
  if (closes.length < SLOW) return { action: 'hold', reason: 'insufficient history' };
  const fast = ema(closes.slice(-FAST * 3), FAST);
  const slow = ema(closes, SLOW);
  const last = closes[closes.length - 1];
  const rets = closes.slice(-25).map((c, i, a) => i ? Math.log(c / a[i - 1]) : 0).slice(1);
  const vol = Math.sqrt(rets.reduce((s, x) => s + x * x, 0) / rets.length);
  const trend = (fast - slow) / slow;
  if (vol > 0.02) return { action: 'flat', reason: `vol ${(vol * 100).toFixed(2)}%/h too high`, fast, slow, last, vol };
  if (trend > 0.001) return { action: 'long', reason: `EMA trend +${(trend * 100).toFixed(2)}%`, fast, slow, last, vol };
  if (trend < -0.001) return { action: 'flat', reason: `EMA trend ${(trend * 100).toFixed(2)}%`, fast, slow, last, vol };
  return { action: 'hold', reason: 'trend inside deadband', fast, slow, last, vol };
}

function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ } }
  return { day: null, dayStartEquity: null, entries: {}, confirm: {}, cooldownUntil: {} };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 }); }

let orderSeq = 0;
function clientOrderId() {
  // make.fun tagged-fill marker: mf1.<commit8>.<n> exactly; n is a
  // millisecond timestamp plus a per-process sequence, unique across ticks.
  const commit8 = String(COMMIT_TAG).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'dev';
  return `mf1.${commit8}.${Date.now()}${String(orderSeq++).padStart(3, '0')}`;
}

async function placeOrder(symbol, side, notional, effect) {
  const body = {
    client_order_id: clientOrderId(),
    symbol, asset_class: 'crypto', side, type: 'market', time_in_force: 'day',
    notional: notional.toFixed(2), position_effect: effect,
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, symbol, '$' + body.notional,
    '->', res.order?.status, res.order?.id || '');
  return res;
}

export async function tick() {
  const account = await api('/v1/account');
  const domEq = account.domains?.find(d => d.domain === 'crypto_perp');
  if (account.cash == null || !domEq || !Number.isFinite(Number(account.cash)+Number(domEq.net_market_value))) { console.log('[halt] equity unavailable; standing down (no default)'); return {halted:true, reason:'no-equity'}; }
  const equity = Number(account.cash) + Number(domEq.net_market_value);
  const positions = await api('/v1/positions');
  const posBySymbol = {};
  for (const p of positions.positions || positions.items || []) posBySymbol[p.symbol] = p;

  const state = loadState();
  const now = new Date(); const today = now.toISOString().slice(0, 10); // UTC day, aligned with MPPM daily slices
  // Baseline = last tick equity before UTC rollover (closest to UTC midnight),
  // not first-tick equity after the gap; fresh start mid-day falls back to now.
  if (state.day !== today) { state.dayStartEquity = (state.day && Number.isFinite(state.lastEquity)) ? state.lastEquity : equity; state.day = today; state.dayStartAt = now.toISOString(); state.entriesToday = 0; }
  state.entriesToday ||= 0;
  state.lastEquity = equity; state.lastTickAt = now.toISOString();
  const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;
  console.log(`[tick] equity $${equity.toFixed(2)} dayPnl ${(dayPnlPct * 100).toFixed(2)}% dry=${DRY_RUN}`);

  const hardHalt = dayPnlPct < -DAILY_HARD_HALT_PCT;
  const softHalt = dayPnlPct < -DAILY_SOFT_HALT_PCT;
  if (softHalt) console.log(`[breaker] ${hardHalt?'hard -1%: flatten':'soft -0.5%: no new entries'}; exit management continues`);
  state.confirm ||= {}; state.cooldownUntil ||= {}; state.rotationOrders ||= 0; let rotatedThisTick = false;
  let exposurePct = 0;
  for (const q of Object.values(posBySymbol)) exposurePct += Math.abs(Number(q.qty||q.quantity||0))*Number(q.mark_price||q.avg_entry_price||0)/equity;

  for (const { symbol, hl } of SYMBOLS) {
    const closes = (await candles(hl)).map(c => c.close);
    const sig = signal(closes);
    const p = posBySymbol[symbol];
    const qty = Number(p?.qty || p?.quantity || 0);
    const entry = state.entries[symbol];
    console.log(`[${symbol}] price ${sig.last?.toFixed(2)} signal=${sig.action} (${sig.reason}) posQty=${qty}`);

    // Stop-loss first.
    if (qty > 0 && entry && sig.last < entry.price * (1 - STOP_LOSS_PCT)) {
      console.log(`[${symbol}] stop-loss: entry ${entry.price} now ${sig.last}`);
      await placeOrder(symbol, 'sell', qty * sig.last, 'close');
      exposurePct = Math.max(0, exposurePct - qty * sig.last / equity);
      delete state.entries[symbol]; state.cooldownUntil[symbol]=Date.now()+STOP_COOLDOWN_MS; state.confirm[symbol]=null;
      continue;
    }
    if (hardHalt && qty > 0) { await placeOrder(symbol,'sell',qty*sig.last,'close'); exposurePct = Math.max(0, exposurePct - qty * sig.last / equity); delete state.entries[symbol]; state.cooldownUntil[symbol] = nextUtcMidnight; state.confirm[symbol] = null; continue; }
    // Rotation: close aged position (tagged), reopen small next tick.
    if (!hardHalt && Date.now() < ROTATE_DEADLINE_MS && state.rotationOrders < ROTATE_MAX_ORDERS && qty > 0 && (!entry?.at || Date.now()-Date.parse(entry.at) >= ROTATE_AGE_MS)) {
      try { await placeOrder(symbol,'sell',qty*sig.last,'close'); state.rotationOrders++; console.log(`[${symbol}] rotation close ${state.rotationOrders}/${ROTATE_MAX_ORDERS}`); exposurePct = Math.max(0, exposurePct - qty*sig.last/equity); delete state.entries[symbol]; state.confirm[symbol]=null; } catch(e){ console.log(`[${symbol}] rotation close failed: ${e.message}`); }
      continue;
    }
    if (!hardHalt && !softHalt && !rotatedThisTick && Date.now() < ROTATE_DEADLINE_MS && state.rotationOrders < ROTATE_MAX_ORDERS && qty <= 0 && sig.action !== 'flat') {
      const notional = equity * ROTATE_NOTIONAL_PCT;
      try { await placeOrder(symbol,'buy',notional,'open'); state.rotationOrders++; rotatedThisTick = true; console.log(`[${symbol}] rotation open ${state.rotationOrders}/${ROTATE_MAX_ORDERS} $${notional.toFixed(0)}`); exposurePct += ROTATE_NOTIONAL_PCT; state.entries[symbol] = { price: sig.last, at: new Date().toISOString(), rotation: true }; } catch(e){ console.log(`[${symbol}] rotation open failed: ${e.message}`); }
      continue;
    }
    const confirmed = sig.action==='long' && (state.confirm[symbol]?.action==='long' ? ++state.confirm[symbol].n : (state.confirm[symbol]={action:'long',n:1},1)) >= CONFIRM_TICKS;
    if (sig.action !== 'long') state.confirm[symbol]=null;
    if (sig.action === 'long' && qty <= 0 && confirmed && !softHalt && Date.now()>(state.cooldownUntil[symbol]||0) && state.entriesToday < MAX_ENTRIES_PER_DAY) {
      const volScale = Math.min(1, VOL_TARGET/Math.max(sig.vol||VOL_TARGET,1e-6));
      const notional = equity * Math.min(MAX_POSITION_PCT*volScale, Math.max(0, MAX_TOTAL_EXPOSURE_PCT-exposurePct));
      if (notional < equity*0.01) { console.log(`[${symbol}] exposure cap/vol sizing: skip $${notional.toFixed(0)}`); continue; }
      await placeOrder(symbol, 'buy', notional, 'open'); exposurePct += notional/equity; state.entriesToday++;
      state.entries[symbol] = { price: sig.last, at: new Date().toISOString() };
    } else if (sig.action === 'flat' && qty > 0) {
      await placeOrder(symbol, 'sell', qty * sig.last, 'close');
      exposurePct = Math.max(0, exposurePct - qty * sig.last / equity);
      delete state.entries[symbol];
    }
  }
  saveState(state);
  return { halted: false };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const loop = process.argv.includes('--loop');
  const run = () => tick().catch(e => console.error('[error]', e.message));
  await run();
  if (loop) setInterval(run, 3600e3); // hourly
}
