// Entry point: the harness launches this bot with a hello and the replay batches on
// stdin and reads orders from stdout. Run with `node main.ts <kit>` inside the kit
// (the kit path is read from argv[2] for local grading only; the grader passes the
// kit itself).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
