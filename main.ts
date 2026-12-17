// Polar Night SOL Hourly Sprint entry: basket exposure timing.
// The grader runs `node /bot/main.ts` (agent-fun/bars-replay/v1); the
// strategy lives in strategy.ts and the SDK shim is vendored in vendor/.
// Paper money only, deterministic, no network: the same batches always
// produce the same orders, as the two graded executions require.
// All trading decisions live in strategy.ts; this file only wires the
// strategy into the vendored runner.

import { runBars } from './vendor/makefun-bars.ts';
import { createBarsStrategy } from './strategy.ts';

await runBars(createBarsStrategy());
