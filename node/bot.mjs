// Meridian Momentum — live trader for predicted-crypto-race-01.
// Node 22+, standard library only; run it on your own machine, never in
// the make.fun sandbox (main.ts there only hands in PREDICTED.json).
//
// The race is scored with MPPM at gamma=10, a setting that punishes
// variance and fat left tails far more than it rewards raw return. The
// whole design follows from that:
//
//   * Cash is the home position. At most 5% of paper equity is ever
//     targeted across BTC-USD, ETH-USD and SOL-USD together, and no
//     single coin may exceed a 2.5% target. Long-only, no leverage.
//   * A coin earns weight only while its Kraken momentum is not deeply
//     negative over both the last day and the last six hours
//     (predicted.gg publishes no quotes, so Kraken's public feed is the
//     price source). Stronger momentum tilts weight toward that coin;
//     higher realized hourly volatility scales its cap down.
//   * Rebalancing is deliberately slow: one poll every five minutes,
//     each coin moving at most 0.5% of equity per poll, with a $100
//     no-trade band. Ramping in therefore takes several fills instead
//     of one lottery-sized order, and noise does not churn the book.
//   * A drawdown brake watches the equity peak; falling 1.5% below it
//     flattens everything to cash and ends buying for the window.
//   * Every order carries client_order_id mf1.<commit8>.<n> where n is
//     a persisted, ever-increasing counter, so a restart can never
//     reuse a tag and every fill stays attributable to this entry.
//
// Configuration arrives through the environment only — keys are read
// from env, never committed and never printed:
//   CT_API_KEY          predicted.gg API key for the bound agent
//   RACE_COMMIT8        first 8 hex chars of the submitted commit
//   PREDICTED_API_URL   optional API base (CT_API_URL also accepted)
//   STATE_FILE          optional counter/peak file (./bot-state.json)
//   POLL_INTERVAL_SEC   optional cadence, floored at 30 (default 300)
//   ONCE=1              run a single poll, then exit
//   DRY_RUN=1           plan and log orders, but place none
//   --self-test         offline checks of the sizing math; no network,
//                       no secrets, no orders (SELF_TEST=1 works too)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------
// Instruments and risk budget
// ---------------------------------------------------------------------

// Each row pairs the predicted.gg symbol with the two spellings Kraken
// uses for the same market: the pair name you ask for, and the key the
// answer comes back under (Kraken prefixes BTC/ETH with its asset codes).
const INSTRUMENTS = Object.freeze([
  { symbol: 'BTC-USD', krakenPair: 'XBTUSD', krakenKey: 'XXBTZUSD' },
  { symbol: 'ETH-USD', krakenPair: 'ETHUSD', krakenKey: 'XETHZUSD' },
  { symbol: 'SOL-USD', krakenPair: 'SOLUSD', krakenKey: 'SOLUSD' },
]);
const SYMBOLS = INSTRUMENTS.map((row) => row.symbol);

const RISK = Object.freeze({
  assetClass: 'crypto',
  timeInForce: 'gtc',
  maxTotalFrac: 0.05, // whole-basket target ceiling, fraction of equity
  maxSymbolFrac: 0.025, // per-coin target ceiling before vol adjustment
  maxStepFrac: 0.005, // furthest one coin may move in a single poll
  noTradeBandUsd: 100, // ignore gaps smaller than this
  minOrderUsd: 75, // and never send dust below this
  drawdownBrakeFrac: 0.015, // flatten 1.5% below the observed peak
  calmHourlyVol: 0.008, // volatility the per-coin cap is calibrated to
  volCapFloor: 0.4, // vol scaling may squeeze a cap to 40%, no further
  unknownVolShare: 0.6, // missing vol reading earns only 60% of the cap
});

// Momentum gates and scoring, kept together so the strategy reads as one
// table instead of magic numbers scattered through the sizing code.
const MOMENTUM = Object.freeze({
  worstDayReturn: -0.02, // 24h return below this earns zero weight
  worstSixHourReturn: -0.015, // same for the 6h return
  dayWeight: 0.6,
  sixHourWeight: 0.4,
  tiltStrength: 18, // how hard relative momentum bends the weights
  scoreFloor: 0.15, // a passing coin keeps at least this much score
  volScaleMin: 0.4,
  volScaleMax: 1.5,
  volDenominatorFloor: 0.002, // stops a near-zero vol print exploding size
  breadthForFullExposure: 2, // coins passing the gate for the full 5%
  thinBreadthShare: 0.5, // a lone passing coin gets half the budget
});

// Bounds for the snapshot sanity screen (see snapshotIsPlausible).
const SANITY = Object.freeze({
  maxHourlyVol: 0.25,
  maxAbsDayReturn: 0.6,
  maxAbsSixHourReturn: 0.45,
});

const DEFAULT_API_BASE = 'https://api.predicted.gg';
const KRAKEN_PUBLIC = 'https://api.kraken.com/0/public';

// ---------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const stamp = () => new Date().toISOString();
const logLine = (message) => console.log(`[${stamp()}] ${message}`);

// ---------------------------------------------------------------------
// Pure sizing rules (exported for the offline self-test)
// ---------------------------------------------------------------------

/**
 * Position cap for one coin given its realized hourly volatility.
 * Calm markets (vol at or under the reference) get the full per-coin
 * cap; above that the cap shrinks in inverse proportion to vol — twice
 * the volatility, half the room — but never below the floor share, so
 * one wild print cannot erase a position outright. A missing or broken
 * vol reading is not given the benefit of the doubt: it earns only the
 * unknown-vol share of the cap.
 */
export function volatilityCap(vol) {
  if (!isFiniteNumber(vol) || vol <= 0) return RISK.maxSymbolFrac * RISK.unknownVolShare;
  const share = clamp(RISK.calmHourlyVol / vol, RISK.volCapFloor, 1);
  return RISK.maxSymbolFrac * share;
}

/**
 * Last line of defence for any weight vector, whatever produced it.
 * Long-only is enforced here, not trusted: negative or non-finite
 * weights become zero, each coin is held to its ceiling, and a basket
 * that still sums past the total budget is scaled down proportionally
 * so the momentum tilt survives while aggregate exposure does not.
 */
export function clampWeightVector(weights) {
  const cleaned = {};
  let basketTotal = 0;
  for (const symbol of SYMBOLS) {
    const raw = Number(weights?.[symbol]);
    cleaned[symbol] = Number.isFinite(raw) ? clamp(raw, 0, RISK.maxSymbolFrac) : 0;
    basketTotal += cleaned[symbol];
  }
  if (basketTotal > RISK.maxTotalFrac) {
    const shrink = RISK.maxTotalFrac / basketTotal;
    for (const symbol of SYMBOLS) cleaned[symbol] *= shrink;
  }
  return cleaned;
}

/**
 * Plausibility screen for one coin's market snapshot. A corrupted feed
 * print — zero or NaN price, absurd hourly volatility, a daily move no
 * large-cap coin actually makes — must never trigger a fresh buy.
 * Sells are intentionally not screened: reducing a position on a bad
 * print is still safer than being unable to reduce it at all.
 */
export function priceLooksSane(market) {
  if (!market || typeof market !== 'object') return false;
  const checks = [
    isFiniteNumber(market.price) && market.price > 0,
    isFiniteNumber(market.vol) && market.vol >= 0 && market.vol <= SANITY.maxHourlyVol,
    isFiniteNumber(market.ret24) && Math.abs(market.ret24) <= SANITY.maxAbsDayReturn,
    isFiniteNumber(market.ret6) && Math.abs(market.ret6) <= SANITY.maxAbsSixHourReturn,
  ];
  return checks.every(Boolean);
}

/**
 * Race order tag, mf1.<commit8>.<seq>. Both parts are validated before
 * the tag is built so a malformed commit id or sequence can never leak
 * into an untagged, unattributable order.
 */
export function buildOrderTag(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(String(commit8))) {
    throw new Error('order tag needs an 8-hex commit id');
  }
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error('order tag needs a positive sequence');
  }
  return `mf1.${commit8}.${seq}`;
}

/**
 * Bound one rebalancing step. The move may not exceed the per-poll
 * fraction of equity; a buy may not overshoot its target; a sell may
 * not exceed what is actually held, which is what keeps the book
 * long-only even if the target arithmetic goes strange.
 */
export function capStepUsd(delta, equity, heldUsd, targetUsd) {
  if (![delta, equity, heldUsd, targetUsd].every(Number.isFinite)) return 0;
  if (equity <= 0) return 0;
  const stepLimit = RISK.maxStepFrac * equity;
  let bounded = clamp(delta, -stepLimit, stepLimit);
  if (bounded > 0) bounded = Math.min(bounded, Math.max(0, targetUsd - heldUsd));
  if (bounded < 0) bounded = Math.max(bounded, -Math.max(0, heldUsd));
  return bounded;
}

/**
 * Score one coin for the basket, or return 0 when it fails the gate.
 * The score starts near 1, tilts with blended 24h/6h momentum, and is
 * then scaled by inverse volatility so calm strength outranks wild
 * strength at equal momentum.
 */
function momentumScore(market) {
  if (!market) return 0;
  if (market.ret24 < MOMENTUM.worstDayReturn) return 0;
  if (market.ret6 < MOMENTUM.worstSixHourReturn) return 0;
  const blended = MOMENTUM.dayWeight * market.ret24 + MOMENTUM.sixHourWeight * market.ret6;
  const volForScale = isFiniteNumber(market.vol) ? market.vol : RISK.calmHourlyVol;
  const volScale = clamp(
    RISK.calmHourlyVol / Math.max(volForScale, MOMENTUM.volDenominatorFloor),
    MOMENTUM.volScaleMin,
    MOMENTUM.volScaleMax,
  );
  return Math.max(MOMENTUM.scoreFloor, 1 + MOMENTUM.tiltStrength * blended) * volScale;
}

/**
 * Turn a market snapshot into target weights. Coins failing the
 * momentum gate score zero; the survivors split an exposure budget
 * that is the full 5% only when at least two coins pass (a single
 * passing coin is a thin signal and gets half), each share further
 * limited by that coin's volatility cap. Whatever is not allocated
 * simply stays in cash.
 */
export function targetWeights(snapshot) {
  const scores = Object.fromEntries(SYMBOLS.map((s) => [s, momentumScore(snapshot?.[s])]));
  const scoreTotal = SYMBOLS.reduce((sum, s) => sum + scores[s], 0);
  if (scoreTotal <= 0) return Object.fromEntries(SYMBOLS.map((s) => [s, 0]));

  const passing = SYMBOLS.filter((s) => scores[s] > 0).length;
  const budget =
    RISK.maxTotalFrac * (passing >= MOMENTUM.breadthForFullExposure ? 1 : MOMENTUM.thinBreadthShare);

  return Object.fromEntries(
    SYMBOLS.map((symbol) => {
      const proportionalShare = (budget * scores[symbol]) / scoreTotal;
      // The wildest coin in the basket also gets the least room: its
      // share is capped by volatility, not just by the flat ceiling.
      return [symbol, Math.min(volatilityCap(snapshot?.[symbol]?.vol), proportionalShare)];
    }),
  );
}

// ---------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------

/**
 * Bounded retry with exponential backoff, for idempotent reads only.
 * Order placement must never be wrapped in this: a POST that timed out
 * may already have landed, and re-sending it would double the trade.
 */
export async function withRetry(operation, { attempts = 3, baseMs = 400 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      const backoffMs = baseMs * 2 ** (attempt - 1) + attempt * 37;
      await new Promise((wake) => setTimeout(wake, backoffMs));
    }
  }
  throw lastError;
}

/** Authenticated predicted.gg call. The key rides in the header only. */
async function predictedJson(baseUrl, apiKey, path, init = {}) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const bodyText = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} ${path}: ${bodyText.slice(0, 300)}`);
  return JSON.parse(bodyText);
}

/** Unauthenticated public-data GET (Kraken). */
async function publicJson(url) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'meridian-momentum/1.0' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response.json();
}

// ---------------------------------------------------------------------
// Kraken market snapshot
// ---------------------------------------------------------------------

/** Hourly closes for one pair; an empty list when the feed fails us. */
async function hourlyCloses(instrument) {
  try {
    const payload = await publicJson(
      `${KRAKEN_PUBLIC}/OHLC?pair=${instrument.krakenPair}&interval=60`,
    );
    const rows = payload.result?.[instrument.krakenKey] ?? [];
    // OHLC row layout: [time, open, high, low, close, vwap, volume, count]
    return rows.map((row) => Number(row[4])).filter((close) => close > 0);
  } catch {
    return []; // momentum then falls back to the 24h open alone
  }
}

/**
 * Realized hourly volatility from the most recent twelve log returns,
 * population standard deviation. With too little history the caller
 * keeps a cautious default instead of trusting a two-point estimate.
 */
function realizedHourlyVol(closes) {
  const window = 12;
  if (closes.length < window + 1) return null;
  const logReturns = [];
  for (let i = closes.length - window; i < closes.length; i += 1) {
    logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / logReturns.length;
  return Math.sqrt(variance) || null;
}

/**
 * One snapshot for the whole basket: last price and 24h open from a
 * single ticker call, then per-coin hourly closes for the 6h return
 * and volatility. Coins Kraken does not answer for are simply absent,
 * which the sizing code treats as zero weight.
 */
async function marketSnapshot() {
  const pairList = INSTRUMENTS.map((row) => row.krakenPair).join(',');
  const ticker = await publicJson(`${KRAKEN_PUBLIC}/Ticker?pair=${pairList}`);

  const snapshot = {};
  for (const instrument of INSTRUMENTS) {
    const quote = ticker.result?.[instrument.krakenKey];
    if (!quote) continue;

    const price = Number(quote.c?.[0]); // last trade price
    const dayOpen = Number(quote.o); // price 24h ago
    const closes = await hourlyCloses(instrument);

    const ret24 = dayOpen > 0 ? price / dayOpen - 1 : 0;
    // Six hourly steps back when history allows; otherwise a quarter of
    // the daily move stands in as the shorter-horizon estimate.
    const ret6 = closes.length >= 7 ? price / closes[closes.length - 7] - 1 : ret24 / 4;
    const vol = realizedHourlyVol(closes) ?? 0.01;

    snapshot[instrument.symbol] = { price, ret24, ret6, vol };
  }
  return snapshot;
}

// ---------------------------------------------------------------------
// Persistent state: order counter, equity peak, brake, fill count
// ---------------------------------------------------------------------

function freshState() {
  return { seq: 0, peakEquity: 0, braked: false, fills: 0 };
}

function loadState(stateFile) {
  if (!existsSync(stateFile)) return freshState();
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return { ...freshState(), ...parsed };
  } catch {
    return freshState(); // unreadable state restarts clean rather than crash
  }
}

function saveState(stateFile, state) {
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------
// One poll: read account + positions + market, plan, then execute
// ---------------------------------------------------------------------

/**
 * Decide what this poll would trade, without sending anything. Keeping
 * planning pure makes the dry-run log honest — it prints exactly the
 * orders live mode would attempt, in the same order.
 */
function planTrades({ snapshot, weights, positions, equity }) {
  const plans = [];
  for (const symbol of SYMBOLS) {
    const market = snapshot[symbol];
    if (!market) continue;

    const heldQty = positions.get(symbol) ?? 0;
    const heldUsd = heldQty * market.price;
    const targetUsd = weights[symbol] * equity;

    const gapUsd = targetUsd - heldUsd;
    if (Math.abs(gapUsd) < RISK.noTradeBandUsd) continue;

    const stepUsd = capStepUsd(gapUsd, equity, heldUsd, targetUsd);
    if (stepUsd > 0 && !priceLooksSane(market)) {
      plans.push({ symbol, skipReason: 'snapshot failed sanity screen' });
      continue;
    }
    if (Math.abs(stepUsd) < RISK.minOrderUsd) continue;

    plans.push({ symbol, market, heldQty, stepUsd });
  }
  return plans;
}

/** Build the wire order for one planned step, tagged for the race. */
function orderForPlan(plan, clientOrderId) {
  const shared = {
    client_order_id: clientOrderId,
    symbol: plan.symbol,
    asset_class: RISK.assetClass,
    type: 'market',
    time_in_force: RISK.timeInForce,
  };
  if (plan.stepUsd > 0) {
    return { ...shared, side: 'buy', notional: plan.stepUsd.toFixed(2) };
  }
  const sellQty = Math.min(plan.heldQty, Math.abs(plan.stepUsd) / plan.market.price);
  return { ...shared, side: 'sell', qty: sellQty.toFixed(6) };
}

async function runPoll(ctx) {
  const [account, positionList, snapshot] = await Promise.all([
    withRetry(() => predictedJson(ctx.baseUrl, ctx.apiKey, '/v1/account')),
    withRetry(() => predictedJson(ctx.baseUrl, ctx.apiKey, '/v1/positions')),
    marketSnapshot(),
  ]);

  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) throw new Error('Account equity unavailable');

  // Drawdown brake: remember the best equity seen; 1.5% below it the
  // strategy stops trusting momentum for the rest of the window.
  ctx.state.peakEquity = Math.max(ctx.state.peakEquity, equity);
  const brakeLine = ctx.state.peakEquity * (1 - RISK.drawdownBrakeFrac);
  if (!ctx.state.braked && ctx.state.peakEquity > 0 && equity < brakeLine) {
    ctx.state.braked = true;
    logLine(
      `drawdown brake tripped at equity=${equity.toFixed(2)} ` +
        `peak=${ctx.state.peakEquity.toFixed(2)}; flattening`,
    );
  }

  const positions = new Map(
    (positionList.items ?? []).map((row) => [String(row.symbol), Number(row.qty ?? 0)]),
  );
  const desired = ctx.state.braked
    ? Object.fromEntries(SYMBOLS.map((s) => [s, 0]))
    : targetWeights(snapshot);
  const weights = clampWeightVector(desired);

  const weightSummary = Object.fromEntries(
    Object.entries(weights).map(([symbol, w]) => [symbol, Number(w.toFixed(4))]),
  );
  const priceSummary = SYMBOLS.map((s) => `${s}:${snapshot[s]?.price ?? '?'}`).join(' ');
  logLine(`equity=${equity.toFixed(2)} weights=${JSON.stringify(weightSummary)} prices=${priceSummary}`);

  for (const plan of planTrades({ snapshot, weights, positions, equity })) {
    if (plan.skipReason) {
      logLine(`skip buy ${plan.symbol}: ${plan.skipReason}`);
      continue;
    }
    if (ctx.dryRun) {
      const side = plan.stepUsd > 0 ? 'buy' : 'sell';
      logLine(`[dry-run] would ${side} ${plan.symbol} $${Math.abs(plan.stepUsd).toFixed(2)}`);
      continue;
    }

    // Claim the next sequence number and persist it before sending, so
    // even a crash mid-order can never cause the tag to be reused.
    ctx.state.seq += 1;
    const clientOrderId = buildOrderTag(ctx.commit8, ctx.state.seq);
    saveState(ctx.stateFile, ctx.state);

    const order = orderForPlan(plan, clientOrderId);
    if (order.side === 'sell' && !(Number(order.qty) > 0)) continue;

    try {
      const accepted = await predictedJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      if (Number(accepted.order?.filled_qty ?? 0) > 0) ctx.state.fills += 1;
      const sizeText = order.notional ? `$${order.notional}` : order.qty;
      logLine(
        `${order.side} ${plan.symbol} ${sizeText} id=${clientOrderId} ` +
          `status=${accepted.order?.status ?? 'accepted'} ` +
          `filled_qty=${accepted.order?.filled_qty ?? '?'}`,
      );
    } catch (error) {
      console.error(`[${stamp()}] order ${clientOrderId} failed: ${error.message}`);
    }
    saveState(ctx.stateFile, ctx.state);
  }
}

// ---------------------------------------------------------------------
// Configuration and entrypoint
// ---------------------------------------------------------------------

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function readConfig() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  return {
    baseUrl:
      process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_API_BASE,
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    stateFile: resolve(process.env.STATE_FILE?.trim() || './bot-state.json'),
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300')),
    once: process.env.ONCE === '1',
    dryRun: process.env.DRY_RUN === '1',
  };
}

async function main() {
  const ctx = { ...readConfig() };
  ctx.state = loadState(ctx.stateFile);
  console.log(
    `Meridian Momentum starting commit8=${ctx.commit8} poll=${ctx.pollSec}s ` +
      `state=${ctx.stateFile} seq=${ctx.state.seq}${ctx.dryRun ? ' dry-run' : ''}`,
  );

  for (;;) {
    try {
      await runPoll(ctx);
    } catch (error) {
      console.error(`[${stamp()}] cycle error: ${error.message}`);
    }
    if (ctx.once) break;
    await new Promise((wake) => setTimeout(wake, ctx.pollSec * 1000));
  }
}

// ---------------------------------------------------------------------
// Offline self-test: exercises the pure sizing rules with canned inputs.
// No network, no environment secrets, and nothing is ordered.
// ---------------------------------------------------------------------

function runSelfTest() {
  const near = (actual, expected, label) => {
    if (Math.abs(actual - expected) > 1e-12) {
      throw new Error(`self-test ${label}: expected ${expected}, got ${actual}`);
    }
  };
  const check = (condition, label) => {
    if (!condition) throw new Error(`self-test failed: ${label}`);
  };

  // Volatility cap: calm earns the full cap, wild shrinks toward floor,
  // unknown readings earn the cautious share.
  near(volatilityCap(0.004), 0.025, 'calm vol cap');
  near(volatilityCap(0.016), 0.0125, 'double-vol cap');
  near(volatilityCap(1), 0.01, 'vol cap floor');
  near(volatilityCap(undefined), 0.015, 'unknown vol cap');

  // Weight clamp: negatives die, ceilings hold, basket scales to 5%.
  const clamped = clampWeightVector({ 'BTC-USD': 0.04, 'ETH-USD': -1, 'SOL-USD': 0.04 });
  near(clamped['ETH-USD'], 0, 'long-only clamp');
  near(clamped['BTC-USD'] + clamped['SOL-USD'], 0.05, 'basket clamp');

  // Sanity screen and order tags.
  check(priceLooksSane({ price: 100, vol: 0.01, ret24: 0.02, ret6: 0.01 }), 'sane snapshot');
  check(!priceLooksSane({ price: 0, vol: 0.01, ret24: 0, ret6: 0 }), 'zero price rejected');
  check(buildOrderTag('0123abcd', 7) === 'mf1.0123abcd.7', 'order tag format');

  // Step cap: per-poll limit, no buy overshoot, no selling unheld coin.
  near(capStepUsd(10_000, 100_000, 0, 2_500), 500, 'step limit');
  near(capStepUsd(10_000, 100_000, 2_400, 2_500), 100, 'buy overshoot guard');
  near(capStepUsd(-10_000, 100_000, 300, 0), -300, 'sell held guard');

  // Momentum gate: a deeply negative coin gets nothing; breadth of two
  // passing coins may use the full budget, one passing coin only half.
  const calm = { price: 100, vol: 0.008, ret24: 0.01, ret6: 0.005 };
  const falling = { price: 100, vol: 0.008, ret24: -0.05, ret6: -0.03 };
  const twoPass = targetWeights({ 'BTC-USD': calm, 'ETH-USD': calm, 'SOL-USD': falling });
  near(twoPass['SOL-USD'], 0, 'momentum gate');
  check(twoPass['BTC-USD'] > 0 && twoPass['BTC-USD'] <= 0.025, 'passing coin weighted');
  const onePass = targetWeights({ 'BTC-USD': calm, 'ETH-USD': falling, 'SOL-USD': falling });
  check(onePass['BTC-USD'] <= 0.025, 'thin breadth still capped per coin');

  // Planning honours the no-trade band and never plans a short.
  const plans = planTrades({
    snapshot: { 'BTC-USD': calm, 'ETH-USD': calm, 'SOL-USD': calm },
    weights: { 'BTC-USD': 0.02, 'ETH-USD': 0, 'SOL-USD': 0 },
    positions: new Map(),
    equity: 100_000,
  });
  check(plans.length === 1 && plans[0].symbol === 'BTC-USD' && plans[0].stepUsd === 500, 'plan step');

  console.log('self-test ok: sizing, caps, gates, tags and planning all check out (no orders placed)');
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  if (process.argv.includes('--self-test') || process.env.SELF_TEST === '1') {
    try {
      runSelfTest();
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  } else {
    main().catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
  }
}
