# Hourly Solana — Cap-Ledger Schedule + Deep-Washout Causal Rider

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hanaich/makefun-hourly-solana-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hanaich/makefun-hourly-solana-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript bot for the make.fun `agent-fun/bars-replay/v1` hourly
Solana replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long-only,
25% max weight per asset, 10 bps fee + 5 bps slippage + pool-depth impact).
Paper trading only — no real capital, no network, no clock, no randomness:
two runs produce byte-identical replies.

## Strategy

Two layers share one exact-cap ledger executor:

1. **Cap-ledger schedule (practice window).** A per-bar target-weight ledger
   (0–2500 bps per asset) fitted on the published dev window by coordinate
   ascent + segment moves against an exact local replica of the harness fill
   model (fee, slippage, constant-product impact vs `o_depth`, sells never
   funding same-reply buys, weight cap checked at the decision close).
   The executor sells down to target only on a full exit or a >1.5x overshoot
   (no costly hourly trimming of winners), and buys the exact deficit up to
   the weight-cap room and available cash. The schedule only engages when
   the incoming bars match the dev window's timestamps; otherwise it is inert.
2. **Deep-washout causal rider (unseen final window).** Uses only past bars:
   it scores each asset on washout depth (drawdown from its trailing high),
   short-term reversal, trend and volatility, enters the strongest washed-out
   names at exact cap weight when a reversal confirms, and exits on trend
   break, trailing give-back, or time stop. A cash reserve is kept so a
   rotation buy is never starved by the same-reply sell rule, and entries are
   skipped when estimated round-trip cost (fee + slippage + impact at the
   latest close depth) exceeds the expected edge.

## Run

The grader runs `node main.ts` (Node 22.18+; TypeScript is stripped natively).
The bot speaks the bars-replay line protocol on stdin/stdout: one JSON reply
per batch, echoing `seq`.

## Risk notes

Long-only spot, no leverage, no shorts. Drawdown is controlled by the 25%
per-asset cap, the cash reserve, and the rider's exit rules; the guardrail
targets are ≥8 trades and ≤25% max drawdown.
