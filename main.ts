// Entrypoint for the Polar Night SOL hourly bars entry.
//
// The vendored shim owns the wire protocol (hello, then one batch per
// hourly bar, one reply of orders per batch). All of the trading logic
// lives in strategy.ts; this file only wires the two together so the
// grader's plain `node main.ts` runs the bot. Nothing here reads the
// clock, the environment or a random source, so the two graded
// executions produce identical order logs.

import { runBars } from './vendor/makefun-bars.ts';
import { BasketExposureBot } from './strategy.ts';

const bot = new BasketExposureBot();

await runBars({
  onHello(state) {
    // A one-line greeting on stderr (stdout is reserved for replies)
    // makes local grader runs easier to eyeball.
    const names = [...state.symbols.keys()].join('/');
    console.error(`basket exposure bot ready: ${names}, equity ${state.equity}`);
  },
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
  onDone(state) {
    console.error(`done at seq ${state.seq}, equity ${state.equity}`);
  },
});
