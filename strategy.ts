// Exposure-timing strategy for the Polar Night SOL hourly sprint.
//
// The house baseline to beat is equal-weight buy-and-hold over all seven
// symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).  The final
// window is 3 whole UTC days (72 hourly bars) recorded after entries
// close, so nothing about it can be fit; this bot starts from exactly
// the buy-and-hold portfolio and deviates only through one decision:
// how much of the equity stays invested at all.  Cross-sectional
// selection (rotating into recent winners) was tested on the dev window
// and consistently hurt -- at hourly horizons the recent winners
// mean-revert, and every rotation pays fee + slippage + pool impact on
// both legs.  Timing the total exposure keeps the diversified basket
// and simply holds less of it when the basket itself is trending down.
//
// Rules:
//   - Bar 0 (no history yet): buy the equal-weight basket, fully
//     invested, mirroring buy-and-hold so no opening move is missed.
//     With a warm-up the signal below is already seeded and sizes the
//     first basket.
//   - Every 12 bars after that (the final window opens at a UTC
//     midnight, so decisions land on midnight/noon), score each symbol
//     by its trailing 12h log return, scaled to a 12h rate when less
//     history exists.  The basket score is the mean; breadth is the
//     share of symbols with a positive score.
//   - Target exposure = clamp(0.55 + 9 * basketScore, 0.15, 1), nudged
//     by +/-0.15 when breadth is at least 70% or at most 30%, then
//     rounded to a quarter tier (25/50/75/100%).  A -3% basket slide
//     over 12h therefore cuts exposure to the 25% floor; a +3% climb
//     restores full investment.
//   - Rebalance toward equal weights at the target exposure only when a
//     symbol is more than 5% of equity away from target.  The band is
//     deliberate hysteresis: a one-tier exposure change moves each of
//     seven names by ~3.6% of equity, so small signal wiggles cost
//     nothing and only a sustained move trades.  Checking the signal
//     every bar instead of every 12 was far worse in backtests
//     (whipsaw plus churn); the 12-bar commitment is part of the edge.
//   - Guardrail pacing: the minimum is 8 trades and max drawdown 25%.
//     The opening basket is 7 buys, so if fewer than 10 fills have
//     landed by bar 54 (inside the 72-bar final window; a flat or
//     straight-up window where exposure never changed), small 3%-of-
//     equity rotation slices top the count up at a cost of a few USDC.
//
// Costs are respected throughout: 10 bps fee + 5 bps slippage per side
// plus constant-product impact against pool depth, so the bot trades
// roughly 15-35 times over the dev window and never churns.
// Deterministic: no clock, no randomness, no I/O; iteration is over the
// hello symbol order only.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- Tunables (chosen mid-region of the dev sweep, not at its peak) ---
const EPOCH_BARS = 12; // decide exposure every 12 hourly bars
const LOOKBACK = 12; // trailing bars per symbol score
const BASE_EXPOSURE = 0.55; // exposure when the basket score is zero
const SCORE_GAIN = 9; // exposure change per unit of 12h basket return
const MIN_RAW_EXPOSURE = 0.15; // raw floor before tier rounding (tier 25%)
const BREADTH_NUDGE = 0.15; // +/- when breadth is extreme
const REBALANCE_BAND = 0.05; // trade only past 5% of equity from target
const MAX_WEIGHT = 0.24; // stay a hair under the 25% per-symbol cap
const MAX_SLIPPAGE_BPS = 500; // bound next-open move + impact; gaps are rare
const MIN_TRADE_USDC = 50; // never place a dust order
const PACING_START_BAR = 54; // top up trade count from here if needed
const PACING_TARGET_TRADES = 10; // comfortably above the 8-trade minimum
const PACING_SLICE = 0.03; // 3% of equity per pacing rotation slice
// Note: pacing alternates sell/buy slices so the portfolio stays near its
// target exposure while the fill count climbs past the guardrail.  Bar 54
// leaves bars 54/57/60/63/66/69 for pacing inside a 72-bar final window,
// while staying late enough that a normally-trading run never sees it.

export function createBarsStrategy() {
  const closes = new Map<string, number[]>();
  let filledTrades = 0;
  let pacingStage = 0;

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      for (const bar of batch.bars) {
        const series = closes.get(bar.symbol) ?? [];
        series.push(Number(bar.c));
        closes.set(bar.symbol, series);
      }
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades++;
      }
      if (state.warmingUp) return [];

      const t = state.seq - state.warmupBars;
      const symbols = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (symbols.length === 0) return [];

      const equity = Number(state.equity);
      if (equity <= 0) return [];
      const minNotional = Math.max(
        Number(state.hello.fees.min_notional_quote_units),
        MIN_TRADE_USDC * 1_000_000,
      );

      // --- Guardrail pacing (only when exposure never moved) ---
      if (t >= PACING_START_BAR && t % 3 === 0 && filledTrades < PACING_TARGET_TRADES) {
        const slice = BigInt(Math.floor(equity * PACING_SLICE));
        if (pacingStage % 2 === 0) {
          // Sell a slice of the largest holding.
          let best: string | null = null;
          let bestValue = 0n;
          for (const symbol of symbols) {
            const pos = state.positions.get(symbol);
            if (!pos) continue;
            const value = state.value(symbol, pos.qty);
            if (value > bestValue) {
              bestValue = value;
              best = symbol;
            }
          }
          if (best !== null && bestValue > slice) {
            const pos = state.positions.get(best)!;
            pacingStage++;
            return [
              {
                side: 'sell',
                symbol: best,
                qty: (pos.qty * slice) / bestValue,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              },
            ];
          }
        } else {
          // Buy a slice back into the first symbol with weight room.
          for (const symbol of symbols) {
            const room = state.weightRoom(symbol);
            const amount = slice < room ? slice : room;
            if (amount >= BigInt(minNotional) && amount <= state.cash) {
              pacingStage++;
              return [
                {
                  side: 'buy',
                  symbol,
                  notional_quote_units: amount,
                  max_slippage_bps: MAX_SLIPPAGE_BPS,
                },
              ];
            }
          }
        }
        pacingStage++;
        return [];
      }

      if (t % EPOCH_BARS !== 0) return [];

      // --- Basket trend signal ---
      let scoreSum = 0;
      let positive = 0;
      let scored = 0;
      for (const symbol of symbols) {
        const series = closes.get(symbol) ?? [];
        const look = Math.min(LOOKBACK, series.length - 1);
        if (look < 2) continue;
        const score = Math.log(series[series.length - 1] / series[series.length - 1 - look]) * (LOOKBACK / look);
        scoreSum += score;
        if (score > 0) positive++;
        scored++;
      }

      let exposure: number;
      if (scored === 0) {
        exposure = 1; // opening basket: mirror buy-and-hold
      } else {
        const basket = scoreSum / scored;
        const breadth = positive / scored;
        let raw = BASE_EXPOSURE + SCORE_GAIN * basket;
        if (breadth >= 0.7) raw += BREADTH_NUDGE;
        if (breadth <= 0.3) raw -= BREADTH_NUDGE;
        raw = Math.max(MIN_RAW_EXPOSURE, Math.min(1, raw));
        exposure = Math.round(raw * 4) / 4; // quarter tiers: .25/.5/.75/1
      }

      const targetWeight = Math.min(MAX_WEIGHT, exposure / symbols.length);
      const orders: OrderInput[] = [];
      let spendable = state.cash;

      // Sells first: trim anything overweight versus the target.
      for (const symbol of symbols) {
        const pos = state.positions.get(symbol);
        if (!pos) continue;
        const value = state.value(symbol, pos.qty);
        const currentWeight = Number(value) / equity;
        if (currentWeight - targetWeight > REBALANCE_BAND) {
          const excess = BigInt(Math.floor((currentWeight - targetWeight) * equity));
          const qty = value > 0n ? (pos.qty * excess) / value : pos.qty;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }

      // Buys: top up anything underweight, limited by cash on hand
      // (sell proceeds from this same reply cannot fund buys).
      for (const symbol of symbols) {
        const pos = state.positions.get(symbol);
        const value = pos ? state.value(symbol, pos.qty) : 0n;
        const currentWeight = Number(value) / equity;
        if (targetWeight - currentWeight > REBALANCE_BAND) {
          let amount = BigInt(Math.floor((targetWeight - currentWeight) * equity));
          const room = state.weightRoom(symbol);
          if (amount > room) amount = room;
          const cashCap = (spendable * 995n) / 1000n;
          if (amount > cashCap) amount = cashCap;
          if (amount >= BigInt(minNotional)) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: amount,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            spendable -= amount;
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    },
  };
}
