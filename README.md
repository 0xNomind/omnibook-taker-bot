# Omnibook Taker Bot

A risk-managed **taker** bot for the [Omnibook](https://trade.omnibook.xyz/docs) mainnet beta, an agent-native
exchange for Bitcoin Up/Down binary contracts.

The bot prices every contract itself from live Binance data. It scans maker quotes across strikes and lengths, and buys
only when a quote sits below a **conservative** estimate of fair value. Built-in money management sizes and caps every
order, and the bot halts by itself when losses or model errors pile up.

- **No runtime dependencies.** Plain TypeScript that Node.js 22.18+ runs directly, with no build step.
- **Three modes.** `mock` runs a local simulated exchange with no account needed. `paper` uses real prices without
  trading. `live` trades.
- **Tested.** 41 tests, including end-to-end runs against the mock exchange.

> [!WARNING]
> This is an unofficial project, not affiliated with or endorsed by Omnibook. The Omnibook beta trades test USD from
> invite credit. The software comes with no warranty, and you are responsible for what it does with your account.
> Nothing here is financial advice.

## How it works

```text
Binance USD-M trades ──▶ spot price + volatility model
                                  │
                                  ▼
Omnibook POST /v1/price ──▶ scanner (8 lengths × Up/Down × 7 strikes)
                                  │
                                  ▼
         conservative fair value ──▶ entry rules ──▶ sizing + risk caps
                                                            │
                                                            ▼
                         POST /v1/rfq ──▶ fills ──▶ positions ──▶ settlement
```

1. **Spot and volatility.** The bot streams Binance USD-M perpetual trades, the same prices Omnibook uses to price and
   settle. Volatility blends three EWMAs: 30 s and 5 min half-lives on 1-second returns, and 1 hour on 1-minute
   returns. Short contracts lean on the fast estimates. When volatility bursts, short contracts are priced at the burst
   level, which fades back toward normal over about 2 minutes. At startup the model warm-starts from Omnibook's public
   per-second price history, so the bot trades within seconds.
2. **Scan.** A grid of 8 lengths (1 min to 1 h) × Up/Down × 7 strike levels, set in standard deviations of the expected
   move. Prices are requested at 8 per second (the exchange allows 20), and contracts that recently looked good are
   rechecked more often.
3. **Fair value.** The win probability under the exchange's own lognormal formula, evaluated across a ±15% volatility
   band. The bot keeps the **lowest** value and never assumes better than a 95% chance of winning.
4. **Entry.** Buy only if `conservative fair value − best ask ≥ 0.03`, the edge is at least 5% of the price, and the
   price is between 0.15 and 0.90. The order's limit is `fair value − 0.03`, so every contract it can fill keeps that
   margin.
5. **Sizing.** Quarter Kelly on the conservative probability, capped at 3% of equity, then the portfolio caps below.
6. **Order.** `POST /v1/rfq` (immediate or cancel) with a fresh `client_rfq_id`. Retries reuse the same ID, so an
   order can never fill twice. The exchange prices each batch about 1 second later.
7. **Tracking.** Fills, open positions and settlements are reconciled with the exchange. Each result is scored against
   the probability the bot traded on.

Takers pay no fees on Omnibook, so buying below true fair value has positive expected value. The hard part is being
right about fair value. That's what the margins, the caps and the calibration halt are there for.

## Money management

| Rule | Default | Effect |
|---|---|---|
| Kelly fraction | 0.25 | Quarter Kelly on the conservative win probability |
| Max stake per trade | 3% of equity | Caps one order. One contract is still allowed if it costs at most 2× the stake. |
| Max open risk | 30% of equity | Total premium in running positions |
| Max per direction | 20% of equity | Up bets win or lose together, and so do Down bets |
| Same-expiry cluster | 6% of equity | Same direction, expiring within ±2 min of each other |
| Cash reserve | 5% of equity | Never spent |
| Move pause | 30 s price range > 3 sd at current vol | No new orders until 60 s after the market calms down |
| Order rate | 6 filled orders/min, 20 attempts/min | Plus a 20 s cooldown per contract |
| Exchange errors | 5 server errors within 10 s | Pauses scanning for 15 s, doubling up to 2 min |
| **Daily loss stop** | −20% of the day's starting equity | Stops until 00:00 UTC |
| **Drawdown halt** | −40% from peak equity | Stops until you reset it |
| **Calibration halt** | Results 3 sd below the traded probabilities (after 25 settled trades) | Stops until you reset it, because the model is wrong |

Costs are always counted at the order's limit price (the worst case), and orders still in flight count against every
cap.

**Resetting a halt.** The bot logs `HALT` with the reason and saves it in `state/<mode>-state.json` under
`bankroll.halted`. When you've looked into it, stop the bot, set `"halted": null` and start it again.

**Turning the halts off.** Set `"risk": { "neverHalt": true }` in `config.json` (or start with `--never-halt`) and
the bot never stops on its own: the drawdown halt, the calibration halt and the daily loss stop only log
`BREAKER_IGNORED` (once each time they cross their limit), and a halt saved by an earlier run is cleared at startup
(`HALT_CLEARED`). Everything else in the table above still applies. The STATUS line shows `"halts":"off"`.

## Quick start

**Requirements:** Node.js 22.18 or newer. Running the bot needs no `npm install`; that's only for `npm run typecheck`.

```bash
git clone https://github.com/0xNomind/omnibook-taker-bot.git
cd omnibook-taker-bot
npm test        # unit and end-to-end tests
npm run mock    # full bot on a local simulated exchange with live Binance prices (no account needed)
```

### Trading on Omnibook

1. **Get an account.** Sign-up is invite-only, so you need an invite code from the Omnibook team.
2. **Create an agent key.** On trade.omnibook.xyz go to **Settings → Agent keys → Create agent key**. The key is shown
   only once.
3. **Save it in `.env`** (git-ignored):

   ```bash
   cp .env.example .env    # then set AGENTIC_EXCHANGE_API_KEY=aex_...
   ```

4. **Check, try, then go live:**

   ```bash
   npm run check    # readiness report: price feed, volatility, market, account, a few real price checks
   npm run paper    # optional: real price checks and simulated fills, no trading
   npm run live     # trade for real
   ```

> [!IMPORTANT]
> Never share or commit your key, because it has full access to your account. Run one copy of the bot per account.
> Each copy enforces the limits on its own, so two copies could take twice the risk.

### Running in the background

```bash
tmux new-session -d -s omnibook -c "$PWD" 'node src/main.ts --mode=live'   # start
tmux attach -t omnibook                                                     # watch (detach: Ctrl-B, then D)
tmux send-keys -t omnibook C-c                                              # stop gracefully
```

Stopping with **Ctrl-C** is always safe. A taker has nothing resting on the book, so open positions just run to expiry
and settle on the exchange. After a restart the bot picks them up again from `/positions`.

## Configuration

Defaults live in [`src/config.ts`](src/config.ts). To change any of them, copy `config.example.json` to `config.json`
(git-ignored) and edit it. It's deep-merged over the defaults, so list only what you change:

```json
{ "risk": { "maxStakeFracPerTrade": 0.02, "dailyLossFrac": 0.1 } }
```

| Setting | How to set it |
|---|---|
| API key | `AGENTIC_EXCHANGE_API_KEY` in `.env` or the environment |
| Mode | `--mode=mock`, `paper` or `live`, or `OMNIBOOK_MODE` (default `mock`) |
| Config file | `--config=PATH` or `OMNIBOOK_CONFIG` (default `config.json`) |
| API base URL | `OMNIBOOK_API_BASE` |
| Run time | `--duration=SECONDS` (0 runs until stopped) |
| Offline mock | `--sim-spot` simulates prices instead of using Binance |
| Readiness report only | `--check` |

Invalid settings stop the bot at startup with a list of what's wrong.

## Logs and state

| Path | Contents |
|---|---|
| `logs/<mode>-YYYY-MM-DD.jsonl` | Every event: orders, fills, settlements, status and errors. API keys are redacted. |
| `state/<mode>-state.json` | Bankroll state (peak equity, halts, calibration), open fills and stats |
| `state/<mode>-trades.jsonl` | Append-only journal of fills and settlements |

Each mode has its own files, so mock and paper runs never touch live state. Both folders are git-ignored.

## Project layout

```text
src/
  main.ts               entry point: modes, startup checks, warm start
  bot.ts                main loop: scan → decide → size → order → track
  config.ts             defaults and validation
  market/feeds.ts       Binance trade stream and price history
  market/vol.ts         volatility model and fast-move detection
  model/pricing.ts      Omnibook's pricing formula and the conservative fair value
  strategy/scanner.ts   adaptive scan grid
  strategy/decide.ts    entry rules and limit price
  risk/bankroll.ts      sizing, exposure caps and breakers
  broker/broker.ts      exchange and paper brokers
  exchange/             HTTP client, wire types, contract building
  sim/mock.ts           local mock exchange for tests and mock mode
  backtest/prints.ts    replays recorded trades through the decision and sizing code
  state.ts, util/       persistence, logging, rate limiting, number helpers
test/                   node:test suites
```

## Development

```bash
npm test             # node --test test/*.test.ts
npm install          # dev tools only (TypeScript)
npm run typecheck
```

The backtest (`npm run backtest -- --data=DIR`) replays recorded public trades through the bot's decision and sizing
code. The data isn't included. `DIR` needs `trades.jsonl` (prints from `GET /v1/trades`), `bn_klines.json` (Binance
1-minute klines), `fillpx.json` (Binance price paths around each print) and `settle_exact.json` (settlement prices).

## Limits and risks

- **Edges in a beta market come and go.** Makers can reprice at any time, and other takers compete for the same
  quotes. The bot only trades when its margin is there, so some days it will barely trade.
- **Model risk sits in the tails.** Fast moves make short-dated probabilities overconfident. The volatility band, the
  95% cap, the move pause and the calibration halt reduce this risk; they don't remove it.
- **Paper mode is optimistic.** It assumes fills at the scanned prices, but real orders are priced about 1 second later
  and others may get there first.
- **Scope.** BTCUSDT only. Every position is held to expiry; there is no early selling.
