# Last Train Express

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/palauchou-MC/last-train-express/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/palauchou-MC/last-train-express/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)


Live paper-trading bot for make.fun's `predicted-crypto-week-02`
(predicted.gg crypto spot/perps, seven-day Witnessed Ghost League race,
MPPM gamma=10 over eight UTC daily splits, top 50 share $250).

Entering mid-window with the early splits already flat, the remaining
days have to earn hard, so the bot runs leveraged momentum with a tight
leash:

- BTC/ETH perpetuals, long or short, one coin at a time (stronger trend).
- Signal: 15m EMA12 vs EMA48 plus 4h momentum must agree (Hyperliquid
  public candles; predicted.gg serves no quotes).
- Target notional 4.8x equity, built in chunks under the 25%-of-equity
  per-order cap. Venue leverage cap is 5x.
- Stop at a 1.5% adverse move from average entry, 10-minute cooldown.
- Trailing take-profit once unrealized profit peaks above +12% of equity.
- Daily guard: flat for the rest of the UTC day at -15%.
- Flatten everything ahead of the deadline; every order tagged
  `mf1.<commit8>.<n>`.

Run: `CT_API_KEY=... RACE_COMMIT8=... node node/bot.mjs`
Bind: `node node/bind.mjs` (see file header for env vars).
Sandbox entrypoint `main.ts` copies `PREDICTED.json` to `/output`.


---

<sub>Entered on [make.fun](https://make.fun/bounty/predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
