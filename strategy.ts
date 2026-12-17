// Basket exposure timing for the hourly Solana bars replay.
//
// The idea is deliberately plain. A seven-symbol equal-weight basket is
// already a decent portfolio, and picking individual hourly winners tends
// to chase noise that mean-reverts before the next fill. So this bot keeps
// the basket intact and only moves one dial: how much of the account is
// invested at all. When the whole basket has been drifting up together it
// stays fully invested; when the drift turns down it parks part of the
// account in cash until the next checkpoint. Every decision is a pure
// function of the bars and fills seen so far, which keeps the two graded
// executions byte-identical.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const TUNING = {
  // Bars between exposure checkpoints. Twelve hours is long enough for a
  // drift signal to mean something and short enough to react within the
  // three-day final window.
  checkpointEvery: 12,
  // Lookback for the drift measurement, matched to the checkpoint spacing
  // so consecutive signals look at adjacent, non-overlapping stretches.
  lookbackBars: 12,
  // Exposure mapping: target = clamp(base + slope * meanLogReturn, ...).
  // A basket falling about 4.4% over twelve hours maps to the floor; a
  // basket rising about 5% maps to fully invested.
  exposureBase: 0.55,
  exposureSlope: 9,
  exposureFloor: 0.15,
  exposureCeiling: 1,
  // Breadth nudge: when most symbols agree on direction, lean a little
  // further that way; a split basket gets no nudge.
  breadthHigh: 0.7,
  breadthLow: 0.3,
  breadthNudge: 0.15,
  // Exposure is rounded to quarter tiers. Coarse tiers mean small signal
  // wiggles change nothing, which saves fees and pool impact.
  tierStep: 0.25,
  tierMin: 0.25,
  tierMax: 1,
  // A symbol is only traded when its value sits further than this share
  // of equity away from its target value.
  bandShareOfEquity: 0.05,
  // Slippage guard handed to the harness on every order. Generous enough
  // that ordinary hourly moves still fill, tight enough to refuse a
  // disorderly open.
  maxSlippageBps: 500,
  // Pacing: the guardrail wants at least eight trades. The opening basket
  // is seven buys, so if nothing else has traded by late in the window,
  // small rotation slices top the count up with room to spare.
  pacingStartBar: 54,
  pacingEveryBars: 6,
  pacingTradeGoal: 10,
  pacingSliceShare: 0.02,
} as const;

// ------------------------------------------------------------- small helpers

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

/** Round an exposure fraction onto the quarter-tier grid. */
function quarterTier(exposure: number): number {
  const steps = Math.round(exposure / TUNING.tierStep);
  return clamp(steps * TUNING.tierStep, TUNING.tierMin, TUNING.tierMax);
}

/**
 * Log return between two scaled integer closes. The scale cancels in the
 * ratio, so no decimal adjustment is needed; converting through Number
 * loses far less precision than the signal can use.
 */
function logReturn(now: bigint, then: bigint): number | null {
  if (now <= 0n || then <= 0n) return null;
  return Math.log(Number(now) / Number(then));
}

/** Share of equity as a bigint quote amount, truncated toward zero. */
function shareOfEquity(equity: bigint, share: number): bigint {
  return BigInt(Math.floor(Number(equity) * share));
}

interface BasketSignal {
  meanReturn: number;
  breadth: number;
  symbolsUsed: number;
}

/**
 * Summarise the basket's trailing drift: the mean log return across the
 * symbols that have enough history, plus breadth, the fraction of those
 * symbols that rose. Breadth guards against one loud symbol dragging the
 * mean around while the rest of the basket goes the other way.
 */
function readBasketSignal(
  history: ReadonlyMap<string, readonly bigint[]>,
  symbols: readonly string[],
): BasketSignal | null {
  const returns: number[] = [];
  for (const symbol of symbols) {
    const closes = history.get(symbol);
    if (closes === undefined || closes.length <= TUNING.lookbackBars) continue;
    const latest = closes[closes.length - 1]!;
    const reference = closes[closes.length - 1 - TUNING.lookbackBars]!;
    const move = logReturn(latest, reference);
    if (move !== null) returns.push(move);
  }
  if (returns.length === 0) return null;
  const total = returns.reduce((sum, move) => sum + move, 0);
  const risers = returns.filter((move) => move > 0).length;
  return {
    meanReturn: total / returns.length,
    breadth: risers / returns.length,
    symbolsUsed: returns.length,
  };
}

/** Map a basket signal onto a quarter-tier exposure target. */
function exposureForSignal(signal: BasketSignal): number {
  let raw = TUNING.exposureBase + TUNING.exposureSlope * signal.meanReturn;
  if (signal.breadth >= TUNING.breadthHigh) raw += TUNING.breadthNudge;
  if (signal.breadth <= TUNING.breadthLow) raw -= TUNING.breadthNudge;
  const bounded = clamp(raw, TUNING.exposureFloor, TUNING.exposureCeiling);
  return quarterTier(bounded);
}

// --------------------------------------------------------------- order maths

interface SymbolPlan {
  symbol: string;
  heldValue: bigint;
  targetValue: bigint;
  drift: bigint;
}

/** Current value versus equal-weight target value for every symbol. */
function planBasket(
  state: BarsState,
  symbols: readonly string[],
  exposure: number,
): SymbolPlan[] {
  const perSymbolShare = exposure / symbols.length;
  const targetValue = shareOfEquity(state.equity, perSymbolShare);
  return symbols.map((symbol) => {
    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    const heldValue = state.value(symbol, heldQty);
    return { symbol, heldValue, targetValue, drift: targetValue - heldValue };
  });
}

/**
 * Quantity to sell so the proceeds are close to `value`. Scaling the held
 * quantity by value/heldValue avoids needing the price scale at all.
 */
function sellQtyForValue(state: BarsState, plan: SymbolPlan, value: bigint): bigint {
  const heldQty = state.positions.get(plan.symbol)?.qty ?? 0n;
  if (heldQty <= 0n || plan.heldValue <= 0n || value <= 0n) return 0n;
  if (value >= plan.heldValue) return heldQty;
  return (heldQty * value) / plan.heldValue;
}

function buyOrder(symbol: string, notional: bigint): OrderInput {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: TUNING.maxSlippageBps,
  };
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  return {
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: TUNING.maxSlippageBps,
  };
}

// ------------------------------------------------------------------ strategy

export class BasketExposureBot {
  /** Close history per symbol, oldest first, one entry per batch seen. */
  private readonly closes = new Map<string, bigint[]>();
  /** Exposure tier currently aimed at; starts fully invested. */
  private exposure = 1;
  /** Whether the opening equal-weight basket has been sent. */
  private opened = false;
  /** Filled trades observed so far, for the pacing guardrail. */
  private filledTrades = 0;
  /** Orders sent whose fills have not been reported yet. */
  private ordersInFlight = 0;

  /**
   * Decide one bar's orders. The state has already absorbed the batch, so
   * positions, cash and equity are current as of this bar's close, and
   * anything returned fills at the next bar's open.
   */
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.absorbFills(batch);
    this.recordCloses(state);
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    if (symbols.length === 0 || state.equity <= 0n) return [];
    const barIndex = state.seq - state.warmupBars;

    if (!this.opened) {
      this.opened = true;
      return this.openingBasket(state, symbols);
    }

    if (this.isCheckpoint(barIndex)) {
      const signal = readBasketSignal(this.closes, symbols);
      if (signal !== null) this.exposure = exposureForSignal(signal);
      const orders = this.rebalance(state, symbols);
      if (orders.length > 0) return orders;
    }

    return this.pacingSlice(state, symbols, barIndex);
  }

  /** Fold the batch's fill report into the trade counters. */
  private absorbFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (this.ordersInFlight > 0) this.ordersInFlight -= 1;
      if (fill.status === 'filled') this.filledTrades += 1;
    }
  }

  /** Append each symbol's latest close to its history, once per batch. */
  private recordCloses(state: BarsState): void {
    for (const symbol of state.symbols.keys()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const series = this.closes.get(symbol) ?? [];
      series.push(close);
      // Keep a little more than the lookback needs; older closes can
      // never influence a future signal.
      const keep = TUNING.lookbackBars + 2;
      if (series.length > keep) series.splice(0, series.length - keep);
      this.closes.set(symbol, series);
    }
  }

  private isCheckpoint(barIndex: number): boolean {
    return barIndex > 0 && barIndex % TUNING.checkpointEvery === 0;
  }

  /**
   * The opening move mirrors the buy-and-hold baseline: equal weight in
   * every symbol, fully invested. Starting from the baseline portfolio
   * means the exposure timing only has to earn its keep on the deviations,
   * and a rising first day is never sat out.
   */
  private openingBasket(state: BarsState, symbols: readonly string[]): OrderInput[] {
    const each = state.cash / BigInt(symbols.length);
    const orders: OrderInput[] = [];
    for (const symbol of symbols) {
      const room = state.weightRoom(symbol);
      const notional = each < room ? each : room;
      if (notional > 0n) orders.push(buyOrder(symbol, notional));
    }
    this.ordersInFlight += orders.length;
    return orders;
  }

  /**
   * Move toward equal weights at the current exposure tier, trading only
   * the symbols that have drifted outside the band. Sells are sized to
   * the excess; buys are capped by the cash actually on hand, because a
   * sell in the same reply does not fund a buy in that reply. Any buy
   * shortfall is picked up at the next checkpoint once the sell proceeds
   * have landed.
   */
  private rebalance(state: BarsState, symbols: readonly string[]): OrderInput[] {
    const band = shareOfEquity(state.equity, TUNING.bandShareOfEquity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const plans = planBasket(state, symbols, this.exposure);
    const orders: OrderInput[] = [];

    for (const plan of plans) {
      if (plan.drift >= -band) continue;
      const qty = sellQtyForValue(state, plan, -plan.drift);
      if (qty > 0n) orders.push(sellOrder(plan.symbol, qty));
    }

    let cashLeft = state.cash;
    for (const plan of plans) {
      if (plan.drift <= band || cashLeft < minNotional) continue;
      const room = state.weightRoom(plan.symbol);
      let notional = plan.drift;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < minNotional) continue;
      orders.push(buyOrder(plan.symbol, notional));
      cashLeft -= notional;
    }

    this.ordersInFlight += orders.length;
    return orders;
  }

  /**
   * Guardrail pacing. In a flat or straight-up window the exposure tier
   * may never move and the opening seven buys would leave the bot one
   * trade short of the minimum. From bar 54, if the filled count (plus
   * anything still in flight) is under the goal, rotate one small slice:
   * trim the largest holding, or top up the smallest when there is cash
   * and nothing much to trim. Slices are two percent of equity, so the
   * cost of the insurance is a few basis points at most.
   */
  private pacingSlice(
    state: BarsState,
    symbols: readonly string[],
    barIndex: number,
  ): OrderInput[] {
    if (barIndex < TUNING.pacingStartBar) return [];
    if ((barIndex - TUNING.pacingStartBar) % TUNING.pacingEveryBars !== 0) return [];
    if (this.filledTrades + this.ordersInFlight >= TUNING.pacingTradeGoal) return [];

    const plans = planBasket(state, symbols, this.exposure);
    const slice = shareOfEquity(state.equity, TUNING.pacingSliceShare);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const byValue = [...plans].sort((a, b) =>
      a.heldValue === b.heldValue ? 0 : a.heldValue > b.heldValue ? -1 : 1,
    );
    const largest = byValue[0];
    const smallest = byValue[byValue.length - 1];

    // Prefer trimming when the book is invested; the proceeds sit in cash
    // and a later slice (or checkpoint) can buy the smallest name back.
    if (largest !== undefined && largest.heldValue > slice && state.cash < slice) {
      const qty = sellQtyForValue(state, largest, slice);
      if (qty > 0n) {
        this.ordersInFlight += 1;
        return [sellOrder(largest.symbol, qty)];
      }
    }
    if (smallest !== undefined && state.cash >= minNotional) {
      const room = state.weightRoom(smallest.symbol);
      let notional = slice;
      if (notional > state.cash) notional = state.cash;
      if (notional > room) notional = room;
      if (notional >= minNotional) {
        this.ordersInFlight += 1;
        return [buyOrder(smallest.symbol, notional)];
      }
    }
    if (largest !== undefined && largest.heldValue > 0n) {
      const qty = sellQtyForValue(state, largest, slice);
      if (qty > 0n) {
        this.ordersInFlight += 1;
        return [sellOrder(largest.symbol, qty)];
      }
    }
    return [];
  }
}
