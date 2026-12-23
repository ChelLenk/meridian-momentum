// Meridian Momentum — live crypto bot for predicted-crypto-race-01 (Node 22+, stdlib only).
//
// Strategy (built for MPPM gamma=10, which heavily penalizes variance and left tails):
//   * Small, diversified, long-only exposure: total target <= 5% of paper equity,
//     per-symbol cap 2.5%, across BTC-USD / ETH-USD / SOL-USD. Cash is the default.
//   * Momentum gate: a symbol only gets weight when its 24h and 6h returns (Kraken
//     public OHLC/ticker, an external feed — predicted.gg serves no quotes) are not
//     deeply negative; weight tilts toward the strongest relative momentum and is
//     scaled down when realized hourly volatility is elevated (vol targeting).
//   * Tranche execution: each 5-minute tick moves at most 0.5% of equity per symbol
//     toward target, with a $100 no-trade band. This produces >= 10 window fills
//     during the initial ramp and on rebalances, without churn or lottery sizing.
//   * Drawdown brake: if equity falls > 1.5% from its observed peak, flatten to
//     cash and stop buying for the rest of the window.
//   * Every race order is tagged client_order_id = mf1.<commit8>.<n> with a
//     persisted monotonic counter, so restarts never reuse an id.
//
// Env (never commit keys): CT_API_KEY, RACE_COMMIT8, optional PREDICTED_API_URL,
// STATE_FILE (default ./bot-state.json), POLL_INTERVAL_SEC (default 300), ONCE=1.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const KRAKEN_PAIR = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };
const KRAKEN_RESULT_KEY = { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD' };
const MAX_TOTAL_FRAC = 0.05;
const MAX_SYMBOL_FRAC = 0.025;
const MAX_STEP_FRAC = 0.005;
const BAND_USD = 100;
const MIN_ORDER_USD = 75;
const DRAWDOWN_BRAKE = 0.015;
const VOL_REFERENCE = 0.008; // calm hourly volatility the per-symbol cap assumes
const VOL_CAP_FLOOR = 0.4; // never squeeze a cap below 40% of its calm size

/**
 * Per-symbol position cap that tightens as hourly volatility climbs.
 * At or below the reference volatility the full cap applies; above it the
 * cap shrinks in inverse proportion (twice as volatile, half the room),
 * stopping at the floor so a noisy print cannot zero a position outright.
 * A missing or nonsensical volatility reading is treated cautiously and
 * earns only 60% of the cap rather than the benefit of the doubt.
 */
export function volatilityCap(vol) {
  if (!Number.isFinite(vol) || vol <= 0) return MAX_SYMBOL_FRAC * 0.6;
  const scale = Math.min(1, Math.max(VOL_CAP_FLOOR, VOL_REFERENCE / vol));
  return MAX_SYMBOL_FRAC * scale;
}

/**
 * Final safety clamp for a weight vector, applied after strategy sizing.
 * Long-only by construction: negative or non-finite weights become zero,
 * each symbol is held to its per-symbol ceiling, and if the basket still
 * sums above the total exposure cap every leg is scaled down together so
 * relative momentum tilts survive while aggregate risk does not grow.
 */
export function clampWeightVector(weights) {
  const cleaned = {};
  let total = 0;
  for (const sym of SYMBOLS) {
    const raw = Number(weights?.[sym]);
    const bounded = Number.isFinite(raw) ? Math.min(MAX_SYMBOL_FRAC, Math.max(0, raw)) : 0;
    cleaned[sym] = bounded;
    total += bounded;
  }
  if (total > MAX_TOTAL_FRAC && total > 0) {
    const shrink = MAX_TOTAL_FRAC / total;
    for (const sym of SYMBOLS) cleaned[sym] *= shrink;
  }
  return cleaned;
}

/**
 * Plausibility screen for one market snapshot entry. A corrupted ticker
 * (zero/NaN price, absurd hourly volatility, or a return print far beyond
 * anything BTC/ETH/SOL does in a day) must never trigger a fresh buy.
 * Sells that reduce an existing position are deliberately not gated here.
 */
export function priceLooksSane(m) {
  if (!m || typeof m !== 'object') return false;
  if (!Number.isFinite(m.price) || m.price <= 0) return false;
  if (!Number.isFinite(m.vol) || m.vol < 0 || m.vol > 0.25) return false;
  if (!Number.isFinite(m.ret24) || Math.abs(m.ret24) > 0.6) return false;
  if (!Number.isFinite(m.ret6) || Math.abs(m.ret6) > 0.45) return false;
  return true;
}

/**
 * Builds the race order tag, validating its parts first so a malformed
 * commit id or sequence can never leak into an untagged/untraceable order.
 * The wire format itself is unchanged: mf1.<commit8>.<seq>.
 */
export function buildOrderTag(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(String(commit8))) throw new Error('order tag needs an 8-hex commit id');
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('order tag needs a positive sequence');
  return `mf1.${commit8}.${seq}`;
}

/**
 * Caps one rebalancing step: never overshoot the target on a buy, never
 * sell more dollars than are held (long-only, no accidental short), and
 * never move more than the per-step fraction of equity in one poll.
 */
export function capStepUsd(delta, equity, heldUsd, targetUsd) {
  if (![delta, equity, heldUsd, targetUsd].every(Number.isFinite)) return 0;
  if (equity <= 0) return 0;
  const stepCap = MAX_STEP_FRAC * equity;
  let capped = Math.max(-stepCap, Math.min(stepCap, delta));
  if (capped > 0) capped = Math.min(capped, Math.max(0, targetUsd - heldUsd));
  if (capped < 0) capped = Math.max(capped, -Math.max(0, heldUsd));
  return capped;
}

/**
 * Bounded retry with exponential backoff for idempotent reads only.
 * Callers must not wrap order placement in this: a timed-out POST may
 * already have landed, and re-sending it would double the trade.
 */
export async function withRetry(fn, { attempts = 3, baseMs = 400 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === attempts) break;
      const waitMs = baseMs * 2 ** (attempt - 1) + attempt * 37;
      await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
    }
  }
  throw lastError;
}

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(60000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'meridian-momentum/1.0' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

/** Kraken public ticker (last price) + hourly OHLC closes for momentum/vol. */
async function marketSnapshot() {
  const pairs = SYMBOLS.map((s) => KRAKEN_PAIR[s]).join(',');
  const ticker = await fetchJson(`https://api.kraken.com/0/public/Ticker?pair=${pairs}`);
  const out = {};
  for (const sym of SYMBOLS) {
    const t = ticker.result?.[KRAKEN_RESULT_KEY[sym]];
    if (!t) continue;
    const price = Number(t.c?.[0]);
    const open24 = Number(t.o);
    let closes = [];
    try {
      const ohlc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[sym]}&interval=60`);
      const rows = ohlc.result?.[KRAKEN_RESULT_KEY[sym]] ?? [];
      closes = rows.map((r) => Number(r[4])).filter((x) => x > 0);
    } catch { /* momentum falls back to 24h open */ }
    const ret24 = open24 > 0 ? price / open24 - 1 : 0;
    const ret6 = closes.length >= 7 ? price / closes[closes.length - 7] - 1 : ret24 / 4;
    let vol = 0.01;
    if (closes.length >= 13) {
      const rets = [];
      for (let i = closes.length - 12; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) || 0.01;
    }
    out[sym] = { price, ret24, ret6, vol };
  }
  return out;
}

/** Target weights: momentum-gated, vol-scaled, capped. Cash takes the rest. */
export function targetWeights(snap) {
  const scores = {};
  let totalScore = 0;
  for (const sym of SYMBOLS) {
    const m = snap[sym];
    if (!m) { scores[sym] = 0; continue; }
    if (m.ret24 < -0.02 || m.ret6 < -0.015) { scores[sym] = 0; continue; }
    const mom = 0.6 * m.ret24 + 0.4 * m.ret6;
    const volScale = Math.min(1.5, Math.max(0.4, 0.008 / Math.max(m.vol, 0.002)));
    scores[sym] = Math.max(0.15, 1 + 18 * mom) * volScale;
    totalScore += scores[sym];
  }
  const weights = {};
  if (totalScore <= 0) { for (const s of SYMBOLS) weights[s] = 0; return weights; }
  // Scale total exposure by breadth: full 5% only when at least two symbols pass.
  const passing = SYMBOLS.filter((s) => scores[s] > 0).length;
  const total = MAX_TOTAL_FRAC * (passing >= 2 ? 1 : 0.5);
  for (const sym of SYMBOLS) {
    // The flat per-symbol ceiling gives way to the volatility-aware cap,
    // so the wildest symbol in the basket also gets the least room.
    weights[sym] = Math.min(volatilityCap(snap[sym]?.vol), (total * scores[sym]) / totalScore);
  }
  return weights;
}

function loadState(path) {
  if (existsSync(path)) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fresh */ } }
  return { seq: 0, peakEquity: 0, braked: false, fills: 0 };
}
function saveState(path, state) { writeFileSync(path, JSON.stringify(state, null, 2) + '\n'); }

async function step(ctx) {
  const [account, posList, snap] = await Promise.all([
    withRetry(() => apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account')),
    withRetry(() => apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions')),
    marketSnapshot(),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) throw new Error('Account equity unavailable');
  ctx.state.peakEquity = Math.max(ctx.state.peakEquity, equity);
  if (!ctx.state.braked && ctx.state.peakEquity > 0 && equity < ctx.state.peakEquity * (1 - DRAWDOWN_BRAKE)) {
    ctx.state.braked = true;
    console.log(`[${new Date().toISOString()}] drawdown brake tripped at equity=${equity.toFixed(2)} peak=${ctx.state.peakEquity.toFixed(2)}; flattening`);
  }
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));
  const weights = clampWeightVector(
    ctx.state.braked ? Object.fromEntries(SYMBOLS.map((s) => [s, 0])) : targetWeights(snap),
  );
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} weights=${JSON.stringify(Object.fromEntries(Object.entries(weights).map(([k, v]) => [k, +v.toFixed(4)])))} prices=${SYMBOLS.map((s) => `${s}:${snap[s]?.price ?? '?'}`).join(' ')}`);

  for (const sym of SYMBOLS) {
    const m = snap[sym];
    if (!m) continue;
    const heldQty = positions.get(sym) ?? 0;
    const heldUsd = heldQty * m.price;
    const targetUsd = weights[sym] * equity;
    let delta = targetUsd - heldUsd;
    if (Math.abs(delta) < BAND_USD) continue;
    delta = capStepUsd(delta, equity, heldUsd, targetUsd);
    if (delta > 0 && !priceLooksSane(m)) {
      console.log(`[${new Date().toISOString()}] skip buy ${sym}: snapshot failed sanity screen`);
      continue;
    }
    if (Math.abs(delta) < MIN_ORDER_USD) continue;
    ctx.state.seq += 1;
    const clientOrderId = buildOrderTag(ctx.commit8, ctx.state.seq);
    saveState(ctx.stateFile, ctx.state);
    const order = delta > 0
      ? { client_order_id: clientOrderId, symbol: sym, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: TIME_IN_FORCE }
      : { client_order_id: clientOrderId, symbol: sym, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: Math.min(heldQty, Math.abs(delta) / m.price).toFixed(6), time_in_force: TIME_IN_FORCE };
    if (order.side === 'sell' && !(Number(order.qty) > 0)) continue;
    try {
      const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      const filled = Number(accepted.order?.filled_qty ?? 0);
      if (filled > 0) ctx.state.fills += 1;
      console.log(`[${new Date().toISOString()}] ${order.side} ${sym} ${order.notional ? '$' + order.notional : order.qty} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} filled_qty=${accepted.order?.filled_qty ?? '?'}`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] order ${clientOrderId} failed: ${err.message}`);
    }
    saveState(ctx.stateFile, ctx.state);
  }
}

async function main() {
  const ctx = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    stateFile: resolve(process.env.STATE_FILE?.trim() || './bot-state.json'),
  };
  if (!/^[0-9a-f]{8}$/.test(ctx.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  ctx.state = loadState(ctx.stateFile);
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300'));
  console.log(`Meridian Momentum starting commit8=${ctx.commit8} poll=${pollSec}s state=${ctx.stateFile} seq=${ctx.state.seq}`);
  while (true) {
    try { await step(ctx); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
