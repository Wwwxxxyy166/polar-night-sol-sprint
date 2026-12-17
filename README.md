# Polar Night SOL Hourly Sprint

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Wwwxxxyy166/polar-night-sol-sprint/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Wwwxxxyy166/polar-night-sol-sprint/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Deterministic paper-trading bot for make.fun's `bars-replay/v1` template
(hourly bars over SOL/WETH/WIF/POPCAT/RAY/JITOSOL/FARTCOIN, ranked by net
PnL over the final 3 UTC days, prize requires beating the house
equal-weight buy-and-hold baseline). Paper money only, no network. The
grader runs `node main.ts`; the strategy is in `strategy.ts` and the SDK
shim is vendored in `vendor/makefun-bars.ts`.

## Strategy: basket exposure timing

Start from the buy-and-hold portfolio itself (equal weight, fully
invested, so no opening move is missed), then deviate only through total
exposure. Every 12 bars, score each symbol by its trailing 12h log
return; the basket score is the mean and breadth is the share of symbols
positive. Target exposure is `clamp(0.55 + 9 * basketScore, 0.15, 1)`,
nudged by +/-0.15 when breadth is at least 70% or at most 30%, rounded
to a quarter tier (25/50/75/100%). Rebalance toward equal weights at that
exposure only when a symbol is more than 5% of equity from target, so
one-tier signal wiggles cost nothing.

Cross-sectional rotation into recent winners was tested and hurt (hourly
winners mean-revert; every rotation pays fee + slippage + pool impact on
both legs), as did checking the signal every bar instead of every 12
(whipsaw plus churn). Parameters sit mid-region of the dev sweep rather
than at its peak, to avoid overfitting the dev window. A pacing rule
tops the fill count up with small rotation slices from bar 54 if
exposure never moves, keeping the 8-trade guardrail safe inside the
72-bar final window in a flat or straight-up market.

## Dev-window validation (grade-local, process driver)

- This bot: net **-350.20 USDC**, 35 trades, 7 symbols, max drawdown
  5.27%, guardrails met, 0 rejected, deterministic across both
  executions (L1 reproduced).
- House buy-and-hold baseline on the same window: net **-869.34 USDC**,
  max drawdown 10.92% (margin **+519.14 USDC**).

The dev window is a falling market, so both numbers are negative; the
final window is the 3 whole UTC days after entries close.

## License

MIT
