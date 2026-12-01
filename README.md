# Domba Sniper — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/pusaka99/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/pusaka99/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the make.fun competition
`u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05`: build a bot that
paper-trades pump.fun memecoins on a replay of fresh chain data. Entries are
ranked by net PnL; only a bot that ends above holding cash qualifies for a
reward. Pot $2.00, five paid places.

Competition page: https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05

## The bot

`main.ts` is the entrypoint (Node 22, TypeScript, run as `node main.ts`); the
strategy lives in `strategy.ts`, and `vendor/makefun-bot.ts` is the kit's
`sdk/ts/makefun-bot.ts`, vendored byte for byte.

Domba Sniper is a patient launch sniper. Most fresh pump.fun coins bleed out
within seconds of launch, so it does not chase the launch itself: it waits
until a coin has survived 45–80 slots, then buys only the ones that still show
real, broad, recent buying pressure, and gets out fast either way.

- **Entry:** age 45–80 slots; real SOL reserves 5–30 SOL; creator bought at
  most 2.5 SOL at creation and never sold; at least 12 trades and 6 distinct
  non-creator buyers; net SOL flow over the last 30 slots at least +0.4 SOL;
  price at most 3x its create price. One buy per coin, 0.15 SOL at most.
- **Exit:** take profit +30%, stop loss −20%, time stop 10 slots after the buy
  filled, or at once when the creator sells.
- **Safety valve:** if 200 coins have been created and fewer than 10 buys have
  been made, the entry bar relaxes so the run still clears the 20-coin
  guardrail on a quiet window.

## Local grading (dev window)

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Dev-window result with the shipped parameters: **+0.166 SOL net PnL**
(81 coins, 81 round trips, 38% win rate, 0.9% max drawdown), graded twice
with byte-identical action logs.

## License

MIT — see `LICENSE`.
