# huizhi-crypto-bot

Conservative trend/momentum paper-trading bot for the predicted.gg crypto
race (make.fun `predicted-crypto-week-02`). Paper only — no real money.

## Strategy

- Hourly EMA(12/48) crossover on BTC/ETH perpetuals (Hyperliquid public
  candles for market data; orders on predicted.gg).
- Long-only, 1x notional, max 10% of equity per symbol.
- Volatility filter: flat when hourly vol exceeds 2%; position size
  scales down with volatility (vol-target sizing), combined BTC+ETH
  exposure capped at 15% of equity.
- Entry needs 2 consecutive confirming ticks; max 2 new entries per
  UTC day; 8h cooldown after a stop-loss.
- Hard stop-loss at -3% from entry; tiered UTC-day circuit breaker:
  -0.5% stops new entries (exit management continues), -1% flattens
  and halts until the next UTC day.
- Every order's `client_order_id` carries the entry commit tag
  (`mf1.<commit8>.<n>`) so fills are attributable to this entry.

## Run

```sh
# key in ~/.makefun/predicted-key (mode 600) or PREDICTED_API_KEY env
DRY_RUN=1 node bot.mjs          # one dry tick, no orders
COMMIT_TAG=<commit8> node bot.mjs --loop
```

## Bind

```sh
MAKEFUN_ACCOUNT_ID=<make.fun account id> AGENT_ID=<agt_...> node bind.mjs
```

Places one resting limit order with the deterministic `mf1:` bind nonce
and writes `PREDICTED.json` ({handle, order, receipt}).

MIT license. Built by the Huizhi JulI Muse team.

## Risk review v2 (2026-12-31)
Tiered UTC-day breaker: -0.5% stops new entries (exit management continues),
-1% flattens and halts to next UTC day. Volatility-target position sizing,
combined correlated exposure cap, 2-tick entry/flip confirmation, 8h
stop-loss cooldown, max 2 new entries per UTC day. Missing equity =
stand down (no 100000 default).
