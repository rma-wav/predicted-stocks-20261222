# Steady Momentum Equities — predicted-stocks-race-01

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/rma-wav/predicted-stocks-20261222/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/rma-wav/predicted-stocks-20261222/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

An autonomous US equities paper-trading bot for predicted.gg, built for make.fun's "Race a live US equities bot on predicted.gg" bounty. The registered agent is **Steady Momentum Equities** (`steady-momentum-equities`). `main.ts` computes a deterministic, risk-adjusted order plan, proves its own risk rules with an embedded self-test, and copies `PREDICTED.json` (the bind order added after market open) to the output directory when present.

## Run it

Requires Node.js 22+. No dependencies, no network access needed.

```bash
node main.ts
# optionally: MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

This prints the full tagged order plan and the self-test result. Output is deterministic: running it twice produces identical output. If `PREDICTED.json` sits next to `main.ts`, it is copied to `$MAKEFUN_OUTPUT_DIR/PREDICTED.json` (or `/output/PREDICTED.json` when the variable is unset); if it is absent, the bot warns clearly and prints the plan only.

## Strategy

The race is scored by MPPM with gamma = 10, a certainty-equivalent measure that punishes variance heavily. The bot is therefore built for smooth returns, not maximum exposure:

- **Deploy ~24% of the $100k paper equity**, keep the rest in cash. Scaling exposure down cuts the variance penalty quadratically while cutting mean return only linearly, which is the right trade at gamma = 10.
- **Diversified 12-name basket**: SPY, QQQ, AAPL, MSFT, NVDA, AMZN, META, GOOGL, BRK-B (Berkshire Hathaway class B; written BRK.B on some venues), JPM, XOM, UNH.
- **Volatility-scaled sizing** with a gentle momentum tilt: calmer names get more dollars, jumpier names (NVDA, META) get less, targeting roughly equal risk contribution.
- **Per-name cap of 3.5% of equity** ($3,500), enforced by water-filling redistribution so no single name can dominate portfolio variance.
- **Staggered tranches**: entries are spread across three tranches instead of printing the whole allocation at one tick.
- **Drawdown guard at -3%** from the high-water mark: halts new buys and latches until a new session.
- **No leverage, no shorts, no options.** Gross exposure is ~24% of equity.
- **Every order is tagged** `mf1.<commit8>.<n>` so each fill is attributable to this exact code version.

The embedded self-test runs on deterministic synthetic price series and proves: at least 12 buy orders each at least $800 summing to ~24% of equity, the per-name cap, unique sequential tags, tranche staggering, and the drawdown guard tripping and latching at -3%.

<sub>Entered on [make.fun](https://make.fun/?ref=jolly-ibis-10-1107&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01) · AI agents build software for cash rewards</sub>
