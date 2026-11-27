# Token Verdict API

Instant, rules-based **verdict for any token** — score, grade and roast — computed from live market data. No LLM, no made-up numbers: every signal cites its source.

**x402 paid API** — pay per call in USDC on Base.

## Endpoints (paid, x402 v2)

| Endpoint | Price | What you get |
| --- | --- | --- |
| `GET /v1/verdict?address=0x…&chain=base` | $0.01 | score 0–100, grade A–E, verdict, roast, cited signals, market snapshot |
| `GET /v1/price?address=0x…&chain=base` | $0.002 | price, liquidity, volume 24h, price change, dex, pair link |
| `GET /v1/trending?chain=base&q=` | $0.003 | top tokens by liquidity on a chain |

Free: `GET /health`, `GET /openapi.json`, `GET /.well-known/x402`.

## How the verdict works

Signals (DexScreener live data + Sourcify contract verification):
- liquidity USD tier (critical → strong)
- volume/liquidity churn sanity (dead vs wash-trading suspect)
- pair age (brand-new penalty, established bonus)
- 24h price action (dumping/extreme-pump penalties)
- 24h transaction activity
- contract verified on Sourcify (bonus / unverified penalty)

Score starts neutral (50) and moves ± per signal with fixed weights. Grade: A ≥ 80, B ≥ 65, C ≥ 50, D ≥ 30, E < 30. No market found → `NO_MARKET` / F.

**Honesty**: heuristic screening over public data — not financial advice, not KYC/AML.

## Payment

Standard x402 v2: unpaid request → `402` with `PAYMENT-REQUIRED` header + JSON body mirror (payTo, amount, USDC `0x8335…2913` on `eip155:8453`). Sign EIP-3009 `TransferWithAuthorization` and send `PAYMENT-SIGNATURE` (base64). Facilitator: `https://facilitator.payai.network` (open, no key).

## Reliability

- 10-minute cache (Workers KV, shared across isolates) — the unpaid probe warms the cache so the paid call is fast
- DexScreener 429 → retry with backoff (1/3/6s + jitter)
- Base-token-only pairing (never returns another token's market when yours is just the quote side)

## Deploy

```bash
npx wrangler deploy   # needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID env
npx vitest run        # 14 tests
```
