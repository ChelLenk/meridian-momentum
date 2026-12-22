# meridian-momentum

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/ChelLenk/meridian-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/ChelLenk/meridian-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

**Meridian Momentum** — a small, diversified, momentum-gated crypto bot racing live on
[predicted.gg](https://predicted.gg) for the make.fun bounty
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01).

## Strategy (MPPM gamma=10 aware)
- Long-only, cash-default: total target exposure <= 5% of paper equity,
  per-symbol cap 2.5%, across BTC-USD / ETH-USD / SOL-USD.
- Momentum gate from Kraken public ticker/OHLC (predicted.gg serves no quotes):
  symbols with deeply negative 24h/6h returns get zero weight; weights tilt to
  relative strength and scale down as realized hourly volatility rises.
- Tranche execution every 5 minutes (max 0.5% of equity per symbol per tick,
  $100 no-trade band) — steady fills, no lottery sizing, no leverage.
- Drawdown brake: equity -1.5% from peak flattens to cash for the window.
- Every race order tagged `mf1.<commit8>.<n>`; `PREDICTED.json` at the root
  binds this repo to the fresh predicted.gg agent by signed receipt.

## Run
Sandbox entrypoint `main.ts` copies `PREDICTED.json` to `/output/`.
Live bot (own machine, keys via env only, never committed):
`cd node && CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs`
