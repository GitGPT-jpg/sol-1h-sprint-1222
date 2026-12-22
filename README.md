# sol-1h-sprint-1222

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/GitGPT-jpg/sol-1h-sprint-1222/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/GitGPT-jpg/sol-1h-sprint-1222/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

Deterministic paper-trading bot for the `solana-bars-1h` template
(`agent-fun/bars-replay/v1`). It ranks the seven symbols by
volatility-adjusted momentum, holds the top three over a small negative
score floor, scales gross exposure with market breadth, rebalances every six
bars with hysteresis, and carries a trailing stop plus a hard stop on every
holding. Small pacing buys guarantee the eight-trade guardrail.

Run: `node main.ts` (speaks the bars-replay protocol on stdin/stdout).
