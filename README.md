[![make.fun · u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![rank](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/stevewhy404/pump-fun-sprint-net-61f798ac/rank.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)
[![reward](https://make.fun/badge/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac/stevewhy404/pump-fun-sprint-net-61f798ac/reward.svg)](https://make.fun/bounty/u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac?utm_source=github&utm_medium=readme&utm_campaign=u-rapid-coyote-25-6981-pump-fun-sprint-net-61f798ac)

# Early-Signal Rider — Pump.fun Sprint

A paper-trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`).
It trades 10 SOL of paper capital on a replay of recorded Solana chain data.

## Strategy

Decide in a coin's first 3 slots: buy 0.05 SOL only when the launch looks
confident but uncrowded — at most 2 distinct non-creator buyers so far, yet at
least 2 SOL of net inflow and 2 SOL of real SOL in the curve (a creator who
bought in, no bundler crowd yet). Buying later pays the launch spike and then
bleeds; buying everything early pays fees on hundreds of losers. Exits are
staged: sell half at +25%, trail the rest from +20%, exit on fading net flow,
on a creator sale, or after 300 slots. Every sell is sized so its SOL out
stays under 80% of the curve's real SOL reserve (halved after each rejected
sell) — a full sell on a drained coin is rejected forever by the harness, so
an oversized sell would strand the position.

A light probe pacer keeps the run above the guardrail pace (20 coins, 200
fills) when the entry filter is quiet.

## Dev backtest (honest numbers)

Graded locally with the kit's own simulator on the 24h dev window:

| metric | value |
|---|---|
| net PnL | **-0.124 SOL** |
| fills / coins / round trips | 363 / 98 / 175 |
| winning trips | 20 (best +0.029 SOL) |
| max drawdown | 1.24% |
| rejected orders | 1 |
| first ~8h of dev | -0.079 SOL |
| last ~8h of dev | -0.068 SOL |
| at 2x fees | -0.305 SOL |

This does **not** beat hold-cash (0 SOL) on dev — it is roughly breakeven with a
small negative drift, consistent across both halves of the window. It is far
better than the kit's house baselines on the same window (momentum -9.4 SOL,
reversion -4.0 SOL, sniper -0.49 SOL), with a much smaller drawdown. The final
6-hour window is fresh data, so the result there is genuinely uncertain.

## Run

```sh
node main.ts
```

`strategy.ts` holds the strategy, `main.ts` is the entry point,
`vendor/makefun-bot.ts` is the kit's bundled SDK (unmodified).
