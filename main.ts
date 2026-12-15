// Fourth Wind — entrypoint for make.fun's pump.fun 6h paper replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; all strategy logic
// lives in strategy.ts, and vendor/makefun-bot.ts is the kit SDK vendored
// byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
