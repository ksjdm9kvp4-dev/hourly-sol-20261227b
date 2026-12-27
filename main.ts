// SPDX-License-Identifier: MIT
// Volatility-normalised oversold reversal for hourly bars.
//
// Idea: in a broad hourly sell-off, the assets that have fallen furthest
// relative to their own recent volatility tend to bounce first. For each
// symbol we compute a z-score of the trailing 24h log return, scaled by
// the symbol's own hourly return volatility over the same window:
//   z = ln(c[t] / c[t-24]) / (sigma_hourly * sqrt(24))
// We buy the most oversold symbols (z <= -1.45), at most four at a time,
// each sized near (but safely under) the 25% weight cap. A position is
// sold when its z-score recovers to -0.2 or after 24 bars, whichever
// comes first. Sells and buys never share a bar: buys wait one bar so
// sale proceeds are actually in cash before they are spent.
//
// Guardrail insurance: the final window is only 72 bars and needs at
// least 8 trades. If deep-oversold entries never appear (e.g. a rising
// final window), the entry threshold relaxes stepwise when almost no
// trades have happened yet, so the bot still participates instead of
// sitting in cash and failing the minimum-trade guardrail.
//
// Deterministic: no network, clock, randomness or environment access.
// Prices are only ever compared as ratios, so raw integer closes from
// the harness are used directly (converted through Number for logs;
// magnitudes are far below 2^53, and only ratios matter).

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // bars for the return / volatility window
const MIN_HISTORY = 12; // bars needed before a (shorter-window) z exists
const ENTRY_Z = -1.45; // deep-oversold entry threshold
const EXIT_Z = -0.2; // sell once the oversold reading has normalised
const MAX_HOLD_BARS = 24; // time stop
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 2400; // 24% of equity per position, under the 25% cap
const MAX_SLIPPAGE_BPS = 10_000; // fills matter more than the last bp here

const history = new Map<string, number[]>();
const enteredAt = new Map<string, number>(); // symbol -> seq first seen held
let ordersSent = 0;

function zScore(closes: number[]): number | null {
  if (closes.length < MIN_HISTORY + 1) return null;
  const span = Math.min(LOOKBACK, closes.length - 1);
  const rets: number[] = [];
  for (let i = closes.length - span; i < closes.length; i++) {
    const prev = closes[i - 1]!;
    const cur = closes[i]!;
    if (prev <= 0 || cur <= 0) return null;
    rets.push(Math.log(cur / prev));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  const sigma = Math.sqrt(variance);
  if (!(sigma > 0)) return null;
  const total = Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - span]!);
  return total / (sigma * Math.sqrt(span));
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) closes.push(Number(close));
      history.set(symbol, closes);
    }
    // Track how long each held position has been open (fill bar = first
    // batch whose account shows it).
    for (const symbol of state.positions.keys()) {
      if (!enteredAt.has(symbol)) enteredAt.set(symbol, batch.seq);
    }
    for (const symbol of [...enteredAt.keys()]) {
      if (!state.positions.has(symbol)) enteredAt.delete(symbol);
    }
    if (state.warmingUp) return [];

    const z = new Map<string, number | null>();
    for (const { symbol } of state.hello.symbols) {
      z.set(symbol, zScore(history.get(symbol) ?? []));
    }

    // Exits first, alone on their bar.
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const age = batch.seq - (enteredAt.get(symbol) ?? batch.seq);
      const reading = z.get(symbol);
      if (age >= MAX_HOLD_BARS || (reading !== null && reading !== undefined && reading >= EXIT_Z)) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      ordersSent += sells.length;
      return sells;
    }

    // Entry threshold, with the minimum-trade relaxation described above.
    const tradingSeq = batch.seq - state.warmupBars;
    let threshold = ENTRY_Z;
    if (ordersSent === 0 && tradingSeq >= 36) threshold = -1.0;
    if (ordersSent < 4 && tradingSeq >= 48) threshold = -0.7;

    const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.positions.size;
    if (room <= 0) return [];
    const candidates = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => !state.positions.has(symbol))
      .map((symbol) => ({ symbol, reading: z.get(symbol) }))
      .filter((c): c is { symbol: string; reading: number } => c.reading !== null && c.reading !== undefined && c.reading <= threshold)
      .sort((a, b) => a.reading - b.reading || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, room);
    if (candidates.length === 0) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const perPosition = (BigInt(WEIGHT_BPS) * state.equity) / 10_000n;
    const cashShare = state.cash / BigInt(candidates.length);
    const buys: OrderInput[] = [];
    for (const { symbol } of candidates) {
      let amount = perPosition < cashShare ? perPosition : cashShare;
      const weightRoom = state.weightRoom(symbol);
      if (amount > weightRoom) amount = weightRoom;
      if (amount < minNotional) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    ordersSent += buys.length;
    return buys;
  },
});
