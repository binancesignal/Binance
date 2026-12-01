# AB=CD + EMA cross — entry on buy/sell breaker after A break

## Pattern
- Swing 5/5 · BC/AB 0.50–0.886 · CD/BC 1.13–1.618 · min leg 1.5 ATR
- D rule: reverse after D, never take D out again
- EMA20×50: first cross **after D only** (C→D crosses ignored)
- SP breaker through C: **not required** to list

## Direction + entry (user rules)
| Pattern | D | After reverse + A break | Breaker type | Entry | TP1 | SL |
|---------|---|-------------------------|--------------|-------|-----|----|
| **Up ABCD** | low | price up through A | **Buy / demand** block | mid of block | **A** | below block |
| **Down ABCD** | high | price down through A | **Sell / supply** block | mid of block | **A** | above block |

## Breaker source
1. Engine breaker blocks (AGPro-style) — preferred
2. Local unmitigated order blocks (last opposing candle before displacement) — fallback so a real candle range is always marked on the chart when engine misses

Entry zone is always a real high–low of a candle/breaker so it can draw on the site chart the same way as TradingView OB/breaker indicators.

## Stages
WAITING → A not broken yet  
WATCHING → A broken, no block yet / approaching  
ENTRY_READY → price near block mid  
In trade / TP / SL

Clear old signals and re-scan after deploy.
