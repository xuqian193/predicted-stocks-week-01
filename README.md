# Cedarline Defend-Chase Equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/xuqian193/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/xuqian193/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A live paper-trading bot for the make.fun
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
bounty on predicted.gg, racing as **Cedarline Defend-Chase Equities** across
the five NYSE sessions of Christmas week 2026 (Dec 23, Dec 24 early close,
Dec 28, 29, 30), scored by annualized MPPM(gamma = 10) over the five daily
splits, top 25 of 600+ entries paid, MPPM > 0 required. (Scores below are
log-MPPM, the kit's -28*ln(mean((1+r)^-9)) form; ranking is identical.)

## Why this shape

Of the entrants who disclose parameters in their titles, most advertise
12-48% gross with cash ballast and daily bank/stop thresholds (+0.45%/-0.8%)
that their own gross can almost never reach in a low-volatility holiday
week - decorative risk control, effectively low-sigma beta. But only the
top ~4% are paid and the prize is convex ($40/$15/$10 of the $100), so this
is an ordinal tournament, not utility maximization: at window sigma at or
below ~70bp/day the gamma=10 variance penalty is only a few bp/day, while
the right-tail probability of reaching the paid places grows steeply with
sigma. The real enemy is one large negative split (a -100bp split needs
+27bp from every other split just to break even), not everyday volatility.
Pure beta has no rank either: in a long-only field the market factor lifts
everyone together, so paid places come from idiosyncratic variance on top
of direction - which is why the basket is concentrated rather than broad.

- **Basket**: NVDA 45% / SPY 35% / QQQ 20% of gross. At session-one gross
  (~57%) NVDA is ~26% of equity, supplying roughly 50bp/day of
  idiosyncratic sigma on top of ~0.8 equity beta; SPY/QQQ anchor direction.
  Every leg has >$1B average daily dollar volume, so exits stay reliable
  in thin holiday tape - a thin low-volatility ETF proved impossible to
  exit after hours in a previous race, and liquidity is the first
  constraint. NVDA is sold first on any exit.
- **Gross**: pace-driven, ~57% in session one (window sigma ~70bp; basket
  full-day sigma ~170bp/unit gross x ~0.74 capture for a 14:40Z entry and
  20:40Z flat, no overnight), up to 70% when chasing, never leveraged.
  Entry is staged in interleaved $3,000 clips (one per leg per round, so a
  mid-entry outage leaves a scaled basket, not a single leg), starting
  10 minutes after the open - after the Dec 23 pre-market PCE print is in
  the price.
- **Left tail truncated per split**: hard stop -85bp of equity, trim a
  third at +90bp, full lock at +160bp, all wide on purpose: a tight
  +30bp take-profit cuts the right tail (where the prizes live) to roughly
  zero in path simulation, and a stop inside 1 sigma just converts
  recoverable intraday drawdowns into banked losing splits. After a trim
  there is no re-buy; clips are position-building, not churn.
- **Flat before every close** (15:40 ET, 12:40 ET on Dec 24): each split
  return is banked clean, no overnight or four-day Christmas gap lands in
  the next split, and no position is held while infrastructure is down.
  Venue fees measured ~0 in earlier races; the daily round-trip spread is
  the price of the locked split, and the simulation below charges for it.
- **Defend / base / chase**: gross is set by pace against a ~+175bp banked
  target (log-MPPM ~0.88). Window sigma rises toward 92bp when behind,
  falls when ahead but keeps a floor mid-race so the top-3 tail stays
  alive, and defends smoothly (no 1bp cliff) only when a paid place is
  banked into the final session. Chasing late is worth more than
  defending early. The Dec 24 half session gets a 1.25x gross boost
  within the cap to compensate its shorter window.

Execution hardening, from earlier races on this venue and independent
audit: fresh connection and curl user-agent per call (the venue drops
keep-alive sockets), fail-closed entry when open orders cannot be read
(never double-buy blind), exits cancel own open orders and confirm they
left the open list before selling (async fills make last tick's sell
still working; unknown open state skips the tick rather than double-sell
into a short), no POST is ever blindly retried (429 included - the first
attempt may have landed), sells sized by held quantity and floored (a
stale price hint can never oversell), rejected entry clips stop that leg
for the tick, state beside the config file with fsync and a tag counter
that never rewinds, importing the module never touches live state, and a
single-instance lock that checks the holder's cmdline (pid reuse cannot
fake a live runner). A watchdog restarts the bot with the original state
and commit after VM restarts or silent kills, including heartbeat-stale
hangs.

Monte Carlo, path-dependent (78 five-minute steps, staged entry more
conservative than the bot's 15/40-minute staging,
trim/stop/lock on the path, window sigma, zero intraday drift - a
flat-every-close bot does not earn overnight drift - 2bp round-trip
spread): P(MPPM>0) ~ 0.48 and 95th-percentile log-MPPM ~ 1.02, versus
~0.48 / 0.63 for a disclosed-title-median 32%-gross bot. Same coin-flip of beating
cash, far fatter paid tail: that trade is the whole design. See
`tests/run.mjs`.

## Layout

- `main.ts` - sandbox entrypoint: copies `PREDICTED.json` to `/output/`.
- `bot.mjs` - the live runner (Node 22+, stdlib only). Reads `CT_API_KEY`
  and `RACE_COMMIT8` from the environment; keys are never committed.
  State (tag counter, per-split banked pnl) persists across restarts.
- `race.json` - this race's parameters (legs, clips, session windows in
  UTC, risk limits).
- `PREDICTED.json` - bind-by-receipt file for the fresh predicted.gg agent.
- `tests/` - offline checks (MPPM math, pace sizing, config, Monte Carlo).

Every race order is tagged `mf1.<commit8>.<n>`. Paper trading only:
predicted.gg is a simulation, no real money moves.
