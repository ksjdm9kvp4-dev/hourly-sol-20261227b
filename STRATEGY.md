# Strategy: volatility-normalised oversold reversal

For each symbol, compute a z-score of the trailing 24h log return scaled
by the symbol's own hourly return volatility over the same window:
`z = ln(c[t]/c[t-24]) / (sigma_hourly * sqrt(24))`.

- Buy the most oversold symbols (z <= -1.45), at most 4 positions,
  each ~24% of equity (under the 25% weight cap).
- Sell when z recovers to -0.2 or after 24 bars, whichever is first.
- Sells and buys never share a bar, so sale proceeds are in cash
  before they are spent.
- If almost no trades have happened by bar 36/48 of the trading
  window (e.g. a rising final window with no deep oversold readings),
  the entry threshold relaxes to -1.0 / -0.7 so the minimum-trade
  guardrail can still be met.
- Deterministic; no network, clock, randomness or environment access.
  `vendor/makefun-bars.ts` is the competition SDK, vendored unchanged.

Parameters were chosen from a neighbourhood scan on the dev window
(entry z between -1.4 and -1.5, holds of 18-24 bars and exit z near
-0.2 all behaved similarly), not from a single optimum.
