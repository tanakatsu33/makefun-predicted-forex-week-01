[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/tanakatsu33/makefun-predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/tanakatsu33/makefun-predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

# Predicted forex: low-variance momentum

Node 22 standard-library-only bot for EUR/USD, GBP/USD, AUD/USD and USD/CAD. Kraken five-minute OHLC seeds the 4/12-close momentum signal; each tick uses one public ticker request. The dead zone is 0.03%, strength saturates at 0.2%, pair weights cap at ±12%, and gross target exposure caps at 35%.

Positions taper at 90 and 45 minutes before each 22:00 UTC trading-day cut, then target zero 20 minutes before it. No orders during 21:55–22:15 UTC rollover, the New Year/weekend closure, or outside the race. A 2% equity drawdown triggers flattening and a persisted 60-minute entry pause. Individual orders cap at 20% of equity (below the 25% hard ceiling). Full closes preserve exact held quantity; partial reductions floor to two decimals. Insufficient late-week fills activate small alternating $300 EUR/USD round trips through 12 fills, subject to clock, risk and instrument guards. A held final leg is closed even if its buy already reached fill 12.

## Run outside the sandbox

Use a fresh agent created at/after **2026-12-27T18:38:00Z**, with a custom avatar and logical display name. The worker binds it and adds the real `PREDICTED.json`; none is fabricated here. No agent is created or entry submitted by this repository.

Supply secrets through the process environment or a secret manager, never files in this repository:

```sh
# CT_API_KEY must already be set securely in your environment.
export RACE_COMMIT8="$(git rev-parse --short=8 HEAD)"
DRY_RUN=1 ONCE=1 node node/bot.mjs
node node/bot.mjs
```

- Required: `CT_API_KEY`, `RACE_COMMIT8` (eight hex characters from the receipt-bound submitted commit).
- Optional: `POLL_INTERVAL_SEC=300`, `BOT_STATE=/absolute/private/path/bot-state.json`, `ONCE=1`, `DRY_RUN=1`.
- Optional API base: `PREDICTED_API_URL` or `CT_API_URL`; default `https://api.predicted.gg`.
- Default state is repository-root `bot-state.json`, ignored by git. Preserve it across restarts; use **one bot process per agent/state file**. Dry-run does not persist state or POST orders.
- Each tick emits one JSON log with time, equity, weights, orders and errors. Tick errors do not stop the loop. Configuration/corrupt-state errors stop startup rather than risk duplicate order IDs.
- All trading orders use `mf1.<commit8>.<sequence>`. Sequence and round-trip intent are saved before POST. An ambiguous round-trip submission is not blindly retried: inspect the agent orders/positions before manually repairing state.

`node node/bind.mjs` is an **operator-only, order-placing** helper documenting binding. It requires `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, `PREDICTED_AGENT_HANDLE`. It posts the prescribed BTC-USD $1 resting limit buy (0.0001 BTC, crypto, GTC) and saves `{handle, order, receipt}` to repository-root `PREDICTED.json`. The worker normally performs this step; do not run unnecessarily. This order is intended never to fill; trading is forex-only.

`main.ts` only copies the supplied receipt from `${MAKEFUN_BOT_DIR:-/bot}/PREDICTED.json` to `${MAKEFUN_OUTPUT_DIR:-/output}/PREDICTED.json`, validating JSON and a 16 KiB size limit, creating the output directory, and failing explicitly on invalid or missing input. It never runs the bot.

## Scoring and limitations

Race: **2026-12-27 18:38 UTC – 2027-01-04 22:00 UTC**. Five day splits end at 22:00 UTC on Dec 28, 29, 30, 31 and Jan 4. Market closure: Dec 31 22:00 through Jan 3 22:00 UTC.

Score is annualized MPPM(γ=10), 260 periods/year; ties use lower maximum drawdown, then earlier receipt. Paid places require positive MPPM. One liquidation puts the entry on the scoring floor. Hard gates include a fresh, customized agent, zero out-of-class fills, at least 10 window fills, and at least 80% tagged accepted orders.

Targets prioritize low variance, not guaranteed profit. Market-order rejection, missing quotes, delayed fills or API downtime can prevent timely flattening or meeting fill gates. The bot intentionally does not trade through rollover to compensate. No claimed live returns or guaranteed eligibility.

## Local checks

```sh
node --check node/bot.mjs
node --check node/bind.mjs
node --test node/bot.test.mjs
```
