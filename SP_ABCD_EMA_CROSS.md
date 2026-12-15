# ABCD + EMA cross + breaker-block entry (build binance-27)

Admin-only card **SP Breaker + AB=CD** (under the Harmonic card) · code `lib/scanner/strategy/spAbcd/` · API `/api/sp-abcd-scan`
· tests `tests/sp-abcd.test.js`.

## Rules (in order)
1. **ABCD = the TradingView indicator "ABCD Pattern + Projected D Zone"**, ported 1:1 with its defaults `5 · 5 · 0.5 · 0.886 · 1.13 · 1.618 · 1.5`
   (pivots 5/5 with zigzag merging, BC/AB 0.50–0.886, CD/BC 1.13–1.618, AB leg ≥ 1.5 ATR). TradingView does not draw it → not listed.
2. **D rule** — after D is marked the market must reverse (up-built: down · down-built: up) by at least `dReversalMinATR` (0.5 ATR)
   and must never take D out again.
3. **EMA20 × EMA50 cross** — the FIRST cross after the C candle must
   - form **after D** (a cross between C and D → not taken),
   - have its price **inside the C candle's range** (low–high).
   No cross after D yet / first cross elsewhere (e.g. at B's level) → not taken. (Periods editable. Switch OFF → old EMA200 trend rule.)
4. **A must be passed** after the cross — up-built: price falls through A; down-built: price rises through A
   (`aBreakMode`: candle **close** beyond A (default) or a **wick**). Only now the setup exists → **WATCHING**.
5. **No SP breaker through C is needed any more** (the breaker block engine itself is untouched; it is used for the entry).

## Entry / SL
- **Entry block** = the NEAREST breaker block beyond A on the trade side, existing when A was passed:
  - down-built ABCD (price went up through A) → a **SELL** (bearish) breaker block above A → **SHORT**
  - up-built ABCD (price went down through A) → a **BUY** (bullish) breaker block below A → **LONG**
- **Entry = the middle of the block**, **SL = the block's far edge** (SHORT: its top · LONG: its bottom). SL buffer defaults to 0 (editable).
- **TP**: not specified yet → placeholder 1.2R / 2R / 3R (change when you say how).

## Status
| situation | status |
|---|---|
| A passed, entry not touched, price within the "Entry ready" % | ENTRY_READY |
| A passed, entry not touched, farther | WATCHING |
| entry touched, no target yet | IN_TRADE |
| a target already hit | FORMED / TPn_HIT |
| A not passed yet / no breaker block beyond A | not listed |

## Chart / card
ABCD legs, **ENTRY BREAKER** box, dashed A level with **A broken** marker, EMA20 + EMA50 + EMA200, the cross marker, entry / SL / TP1-3.
Card: TradingView ABCD inputs · D rule minimum move · EMA fast/slow · A break (close/wick) · SL buffer · min score · chunk size ·
**Save + scan all coins** (live progress + funnel: ABCD → D held → cross after C → after D → inside C → A passed → entry block → listed) · Results = signal cards with chart.
Old results on the board came from older rules — clear them and scan again.
