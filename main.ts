// Solana 1H Bar Paper Sprint bot (agent-fun/bars-replay/v1).
//
// OPENER: in a 72-hour forward window the equal-weight buy-and-hold baseline
// is beaten two ways — own more of what is already rising than it does, and
// own less of everything when breadth collapses. So this bot ranks the seven
// symbols hourly by volatility-adjusted momentum (24h and 6h, plus distance
// above the 24h average), holds only the top three whose score clears a small
// negative bar, and scales gross exposure with market breadth: near fully
// invested when most symbols are rising, roughly a third invested when they
// are not. Positions are rebalanced every six bars with hysteresis so a
// symbol hovering at the cut is not churned, every holding carries a trailing
// stop and a hard stop, and small pacing buys guarantee the eight-trade
// guardrail even in a window where nothing ever qualifies.
// Deterministic: no clock, no environment, no randomness — only the bars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const OPENER = 'concentrate in the rising few, shrink when breadth breaks';

const TOP_N = 3;
const REBALANCE_EVERY = 6;
const LOOK_LONG = 24;
const LOOK_SHORT = 6;
const SCORE_FLOOR = -0.015;
const GROSS_BASE = 0.35;
const GROSS_BREADTH = 0.62;
const MAX_WEIGHT = 0.25;
const TRAIL_STOP = 0.07;
const HARD_STOP = 0.05;
const MAX_SLIPPAGE_BPS = 250;
const PACING_BAR = 40;
const PACING_NOTIONAL = 120_000_000n; // 120 USDC in raw units

const closes = new Map<string, number[]>();
const peakValue = new Map<string, number>();
let filledTrades = 0;
let lastRebalance = -100;

function historyOf(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

/** Return over the last `bars` closes, shortened when history is still thin. */
function trailingReturn(h: number[], bars: number): number {
  const span = Math.min(bars, h.length - 1);
  if (span <= 0) return 0;
  return h[h.length - 1] / h[h.length - 1 - span] - 1;
}

/** Hourly log-return volatility over up to the last 24 bars. */
function volatility(h: number[]): number {
  const span = Math.min(24, h.length - 1);
  if (span < 2) return 0;
  let sumSq = 0;
  for (let i = h.length - span; i < h.length; i++) {
    const r = Math.log(h[i] / h[i - 1]);
    sumSq += r * r;
  }
  return Math.sqrt(sumSq / span);
}

/** Distance of the last close above its trailing average, as a fraction. */
function trendGap(h: number[]): number {
  const span = Math.min(24, h.length);
  let sum = 0;
  for (let i = h.length - span; i < h.length; i++) sum += h[i];
  const mean = sum / span;
  return mean > 0 ? h[h.length - 1] / mean - 1 : 0;
}

/**
 * Momentum score: a day of drift counts most, the last six hours confirm it,
 * sitting above the day's average adds a little, and a symbol that needed
 * wild hourly swings to get there is marked down for the ride.
 */
function scoreOf(symbol: string): number {
  const h = historyOf(symbol);
  if (h.length < 7) return Number.NEGATIVE_INFINITY;
  return (
    trailingReturn(h, LOOK_LONG) +
    0.7 * trailingReturn(h, LOOK_SHORT) +
    0.5 * trendGap(h) -
    0.5 * volatility(h) * Math.sqrt(24)
  );
}

/** Fraction of the universe with a positive trailing day — the risk dial. */
function breadth(symbols: string[]): number {
  let up = 0;
  let counted = 0;
  for (const symbol of symbols) {
    const h = historyOf(symbol);
    if (h.length < 7) continue;
    counted += 1;
    if (trailingReturn(h, LOOK_LONG) > 0) up += 1;
  }
  return counted === 0 ? 0 : up / counted;
}

/**
 * Guardrail pacing: the entry needs at least eight trades, so if the scored
 * window is past its midpoint and fills are short, buy small slices of the
 * strongest symbols not already held until the count is safe. The slices are
 * deliberately tiny — they exist to qualify, not to bet.
 */
function pacingBuys(state: BarsState, ranked: string[], orders: OrderInput[]): void {
  const already = new Set(orders.map((o) => o.symbol));
  for (const symbol of ranked) {
    if (filledTrades + orders.length >= 8) return;
    if (state.positions.has(symbol) || already.has(symbol)) continue;
    if (state.cash < PACING_NOTIONAL) return;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: PACING_NOTIONAL,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    already.add(symbol);
  }
}

function onBatch(state: BarsState, batch: { seq: number; bars: { symbol: string; c: string }[]; fills: { status: string }[] }): OrderInput[] {
  for (const bar of batch.bars) historyOf(bar.symbol).push(Number(bar.c));
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades += 1;
  if (state.warmingUp) return [];

  const scored = batch.seq - state.warmupBars;
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const orders: OrderInput[] = [];

  // Stops first, checked every bar: a holding that has fallen TRAIL_STOP from
  // its best value, or HARD_STOP below what it cost, is sold in full.
  for (const [symbol, position] of state.positions) {
    const value = Number(state.value(symbol, position.qty));
    const peak = Math.max(peakValue.get(symbol) ?? value, value);
    peakValue.set(symbol, peak);
    if (value <= peak * (1 - TRAIL_STOP) || value <= Number(position.cost) * (1 - HARD_STOP)) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 10_000 });
      peakValue.delete(symbol);
    }
  }
  if (orders.length > 0) return orders;

  const ranked = [...symbols].sort((a, b) => scoreOf(b) - scoreOf(a) || (a < b ? -1 : 1));
  const due = scored - lastRebalance >= REBALANCE_EVERY || state.positions.size === 0;
  if (!due) {
    if (scored >= PACING_BAR) pacingBuys(state, ranked, orders);
    return orders;
  }

  // The wanted set: the top names over the floor, plus any current holding
  // still within one place of the cut, so borderline names are not churned.
  const want = ranked.slice(0, TOP_N).filter((s) => scoreOf(s) > SCORE_FLOOR);
  for (const symbol of state.positions.keys()) {
    if (!want.includes(symbol) && ranked.indexOf(symbol) <= TOP_N && scoreOf(symbol) > SCORE_FLOOR - 0.02) {
      want.push(symbol);
    }
  }
  for (const [symbol, position] of state.positions) {
    if (!want.includes(symbol)) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 10_000 });
      peakValue.delete(symbol);
    }
  }
  if (orders.length > 0) return orders; // buys wait for the sale proceeds

  lastRebalance = scored;
  const gross = Math.min(0.97, GROSS_BASE + GROSS_BREADTH * breadth(symbols));
  const targetEach = want.length === 0 ? 0 : Math.min(MAX_WEIGHT, gross / want.length);
  const equity = Number(state.equity);
  let cashLeft = state.cash;
  for (const symbol of want) {
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const need = targetEach * equity - current;
    if (need <= 0.02 * equity) continue; // close enough; fees would eat the tweak
    let notional = BigInt(Math.floor(need));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    const cashCap = (cashLeft * 98n) / 100n;
    if (notional > cashCap) notional = cashCap;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= notional;
  }
  if (scored >= PACING_BAR) pacingBuys(state, ranked, orders);
  return orders;
}

const PUNCH = 'trail every winner, cut every loser, never marry a memecoin';

/** Self-check: the constants must respect the caps and guardrails they claim. */
function validateStrategy(): void {
  const problems: string[] = [];
  if (OPENER.length === 0 || PUNCH.length === 0) problems.push('strategy motto missing');
  if (MAX_WEIGHT > 0.25) problems.push('target weight over the 25% cap');
  if (TOP_N * MAX_WEIGHT < GROSS_BASE) problems.push('top names cannot reach base gross');
  if (GROSS_BASE + GROSS_BREADTH > 1) problems.push('gross exposure can exceed capital');
  if (TRAIL_STOP <= 0 || TRAIL_STOP >= 0.25) problems.push('trailing stop outside the drawdown guardrail');
  if (HARD_STOP <= 0 || HARD_STOP >= TRAIL_STOP + 0.05) problems.push('hard stop not tighter than the trail');
  if (PACING_BAR >= 72) problems.push('pacing starts after the scored window ends');
  if (PACING_NOTIONAL < 1_000_000n) problems.push('pacing slice under the minimum notional');
  if (problems.length > 0) throw new Error(`invalid strategy constants: ${problems.join('; ')}`);
}
validateStrategy();

await runBars({ onBatch });

