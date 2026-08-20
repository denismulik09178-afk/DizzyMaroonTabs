---
name: Pocket Option market data
description: Runtime rules for trustworthy Pocket Option quotes and payout values
---

Pocket Option candle closes are not reliable live prices; use the latest history tick for entry and settlement, and reject it when its timestamp exceeds the configured freshness window. Payout must be read from the runtime API per pair rather than assumed globally.

**Why:** The feed can lag and OTC payouts vary by pair and session, so fixed values or cached candle closes produce visibly incorrect signals.

**How to apply:** Keep server-side freshness checks and server-side settlement; never fall back to browser-supplied or stale cached prices for a result. Wrap candle fetches in a bounded timeout because the upstream library can wait indefinitely for missing history.