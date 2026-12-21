# Dip Ledger 72h — Solana 1H Bar Paper Sprint

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/muherilobak-web/solana-1h-bar-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/muherilobak-web/solana-1h-bar-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`): 10,000 USDC paper capital, seven Solana assets
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), hourly bars, long only,
ranked by net PnL over a 72-hour forward window. Paper money only; no real
funds are traded.

## Strategy

Mean-reversion dip buying, designed for a final window of only 72 bars, so
every indicator is adaptive and works from the first dozen bars: an EMA(42)
seeded at the first close, a Wilder RSI(14) seeded from the first available
changes, and hourly log-return volatility over the last up-to-36 bars.

- **Dip score** per asset: low RSI (reference 40), distance below the EMA in
  volatility units, and the 6h/12h drops. Only deep dips (score >= 0.59) in
  the top 4 of the universe are bought.
- **Sizing**: score-proportional around a 13% base weight, capped at 24% per
  asset and 85% total exposure. Scale-in at most twice more, only if the dip
  deepens at least 1.5% below average cost and the score improves.
- **Breadth filter**: when at least 6 of 7 assets are down >3% over 12h and
  the market is falling, size is cut to 55% and a bar still falling hard
  (>0.8% in the last hour) is not bought.
- **Exits**: volatility-scaled take-profit (4.4 sigma, clamped 1.2–4.5%),
  RSI back to 58 in profit, price back at the EMA in profit, a trailing
  give-back after a +2% peak, a volatility stop-loss (7.6 sigma, clamped
  2–6%), or a 30-bar time stop if the rebound never came. Six-bar cooldown
  after each exit keeps churn (15 bps round-trip costs plus pool impact) down.
- **Bull sleeve**: if at least 5 of 7 assets sit above their EMA and the
  market is up >3% over 24h, the top-4 24h-momentum assets are held at ~9%
  each, so a straight bull final is not spent in cash while buy-and-hold
  runs away. Positions the sleeve opens skip the RSI/EMA mean-reversion
  exits (high RSI and price above the EMA are the normal bull regime);
  take-profit, trailing, stop-loss and the time stop still apply. It never
  triggered on the dev window.

Decisions use closed bars only (no lookahead). No clock, randomness, network
or environment access: two runs produce byte-identical action logs.

## Run / grade locally

Requires Node 22.18+ (the grader runs Node 22.23.4). With the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
# or, without Docker:
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree
```

Dev-window result at submission time: net PnL +660,416,773 micro-USDC
(+6.60%), max drawdown 4.14%, 32 trades, 6 assets, +587,203,155 micro-USDC
at 2x fees, both runs identical.

## Risks

The final window is 72 unseen hours: a one-way crash can leave dip positions
underwater despite the breadth filter and stops, and a violent V-reversal
that never prints a deep enough dip leaves the bot mostly in cash (the bull
sleeve only partly offsets that). Pool price impact grows with size in the
thinner assets. Past dev performance does not guarantee the forward window.

## License

MIT — see [LICENSE](LICENSE).
