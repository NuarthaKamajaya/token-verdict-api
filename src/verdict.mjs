// Token Verdict — rules-based scoring over live market data.
// Pure functions, no I/O — deps (dex data, sourcify check) injected for tests.
// Honest by design: every signal cites its source; no LLM, no made-up numbers.

export const CHAINS = {
  base: 'base',
  bsc: 'bsc',
  solana: 'solana',
  eth: 'ethereum',
  arb: 'arbitrum',
  polygon: 'polygon',
};

export function isValidAddress(address) {
  return typeof address === 'string' && /^0x[a-fA-F0-9]{40}$/.test(address.trim());
}

export function isValidSolana(address) {
  return typeof address === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address.trim());
}

const GECKO_NETWORKS = { base: 'base', bsc: 'bsc', eth: 'eth', arb: 'arbitrum', polygon: 'polygon', solana: 'solana' };

/** GeckoTerminal fallback (when DexScreener rate-limits us). Map to a DexScreener-shaped pair. */
export async function fetchGeckoData(address, chain, fetchImpl) {
  const net = GECKO_NETWORKS[chain ?? 'base'];
  if (!net) return null;
  const url = `https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${encodeURIComponent(address.trim())}`;
  let r;
  try {
    r = await fetchImpl(url, { signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } });
  } catch {
    return null;
  }
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  const a = j?.data?.attributes;
  if (!a) return null;
  const liq = Number(a.total_reserve_in_usd) || 0;
  const chgRaw = a.price_change_percentage;
  const chg = chgRaw && typeof chgRaw === 'object' && chgRaw.h24 != null ? Number(chgRaw.h24) : null;
  return {
    chainId: net === 'bsc' ? 'bsc' : net,
    dexId: 'geckoterminal',
    url: `https://www.geckoterminal.com/${net}/tokens/${address}`,
    baseToken: { address, name: a.name ?? null, symbol: a.symbol ?? null },
    priceUsd: a.price_usd ? String(a.price_usd) : null,
    liquidity: liq > 0 ? { usd: liq } : undefined,
    // volume/txns/pairCreatedAt unknown from this endpoint — verdict skips them
    ...(chg != null ? { priceChange: { h24: chg } } : {}),
    _partial: true,
  };
}

/** Fetch the best DexScreener pair for a token. Retries 429 with backoff; falls back to GeckoTerminal. */
export async function fetchDexData(address, chain, fetchImpl) {
  let url = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address.trim())}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((res) => setTimeout(res, [1000, 3000, 6000, 10000][attempt - 1] + Math.floor(Math.random() * 300)));
    let r;
    try {
      r = await fetchImpl(url, { signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } });
    } catch (e) {
      lastErr = Object.assign(new Error('dexscreener unreachable'), { code: 'upstream_unavailable', status: 502 });
      continue;
    }
    if (r.status === 429) { lastErr = Object.assign(new Error('dexscreener rate-limited'), { code: 'upstream_rate_limited', status: 429 }); continue; }
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error(`dexscreener HTTP ${r.status}`), { code: 'upstream_error', status: 502 });
    const j = await r.json();
    const pairs = Array.isArray(j?.pairs) ? j.pairs : [];
    // DexScreener chainIds differ from our short aliases (eth→ethereum, arb→arbitrum)
    const dsChain = { eth: 'ethereum', arb: 'arbitrum' }[chain] ?? chain;
    const addrLower = address.trim().toLowerCase();
    // Only pairs where the queried token is the BASE token (else we'd return
    // another token's market when our token is merely the quote side).
    const mine = pairs.filter((p) => p.baseToken?.address?.toLowerCase() === addrLower);
    const scoped = dsChain ? mine.filter((p) => p.chainId === dsChain) : mine;
    const pool = scoped.length ? scoped : mine;
    if (!pool.length) return null;
    // Prefer the pair with the most liquidity (main market for the token).
    return pool.reduce((a, b) => ((b?.liquidity?.usd ?? 0) > (a?.liquidity?.usd ?? 0) ? b : a));
  }
  // DexScreener blocked/rate-limited → best-effort GeckoTerminal fallback.
  const g = await fetchGeckoData(address, chain, fetchImpl);
  if (g) return g;
  if (lastErr) throw lastErr;
  return null;
}

/** Sourcify verification check (v2 API). Returns {verified, chain, contractName} or null. */
export async function fetchSourcify(address, chainId, fetchImpl) {
  const url = `https://sourcify.dev/server/v2/contract/${chainId}/${address.toLowerCase()}`;
  let r;
  try {
    r = await fetchImpl(url, { signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
  } catch {
    return null; // Sourcify down → treat as unknown, never block the verdict
  }
  if (!r.ok) return null; // unverifiable (404 / chain unsupported) → neutral, no penalty
  const j = await r.json().catch(() => null);
  if (!j) return { verified: false };
  return { verified: Boolean(j.match), contractName: j.contract?.name ?? null };
}

/**
 * Rules-based verdict. `dex` is a DexScreener pair object, `sourcify` the
 * fetchSourcify() result. Score 0–100, grade A–E, roast string.
 */
export function buildVerdict(dex, sourcify, now = Date.now()) {
  if (!dex) {
    return {
      verdict: 'NO_MARKET',
      score: 0,
      grade: 'F',
      roast: 'No liquid market found on any major DEX. Either the token is brand new, dead, or it is not tradeable at all — without a market there is nothing to score.',
      signals: [{ signal: 'market', value: 'none', source: 'dexscreener', weight: 'fatal' }],
    };
  }
  const signals = [];
  let score = 50; // neutral start
  const add = (signal, value, source, effect, note) => {
    signals.push({ signal, value, source, effect });
    if (note) score += note;
    score = Math.max(0, Math.min(100, score));
  };

  const liq = dex.liquidity?.usd ?? 0;
  const vol = dex.volume?.h24 ?? 0;
  const chg = dex.priceChange?.h24 ?? 0;
  const txns = dex.txns?.h24 ? (dex.txns.h24.buys ?? 0) + (dex.txns.h24.sells ?? 0) : 0;
  const ageDays = dex.pairCreatedAt ? Math.floor((now - dex.pairCreatedAt) / 86400000) : null;

  // Liquidity (weight: high)
  if (liq >= 500000) add('liquidity_usd', liq, 'dexscreener', 'strong', 18);
  else if (liq >= 100000) add('liquidity_usd', liq, 'dexscreener', 'good', 10);
  else if (liq >= 25000) add('liquidity_usd', liq, 'dexscreener', 'ok', 0);
  else if (liq >= 5000) add('liquidity_usd', liq, 'dexscreener', 'thin', -12);
  else add('liquidity_usd', liq, 'dexscreener', 'critical', -25);

  // Volume vs liquidity (churn sanity) — only when volume is known
  if (liq > 0 && (dex.volume?.h24 ?? null) != null) {
    const churn = vol / liq;
    if (churn >= 0.25 && churn <= 5) add('volume_24h_vs_liquidity', Number(churn.toFixed(3)), 'dexscreener', 'healthy', 8);
    else if (churn < 0.02) add('volume_24h_vs_liquidity', Number(churn.toFixed(4)), 'dexscreener', 'dead', -10);
    else if (churn > 10) add('volume_24h_vs_liquidity', Number(churn.toFixed(2)), 'dexscreener', 'wash-trading-suspect', -8);
    else add('volume_24h_vs_liquidity', Number(churn.toFixed(3)), 'dexscreener', 'neutral', 0);
  }

  // Pair age
  if (ageDays !== null) {
    if (ageDays < 1) add('pair_age_days', ageDays, 'dexscreener', 'brand-new', -15);
    else if (ageDays < 7) add('pair_age_days', ageDays, 'dexscreener', 'very-early', -6);
    else if (ageDays >= 180) add('pair_age_days', ageDays, 'dexscreener', 'established', 10);
    else add('pair_age_days', ageDays, 'dexscreener', 'young', 0);
  }

  // 24h price action — only when known
  if ((dex.priceChange?.h24 ?? null) != null) {
    if (chg >= 500) add('price_change_24h', chg, 'dexscreener', 'extreme-pump', -5);
  else if (chg <= -70) add('price_change_24h', chg, 'dexscreener', 'dumping', -15);
  else if (chg >= 25) add('price_change_24h', chg, 'dexscreener', 'hot', 3);
  else if (chg <= -40) add('price_change_24h', chg, 'dexscreener', 'bleeding', -8);
  else add('price_change_24h', chg, 'dexscreener', 'normal', 0);
  }

  // Transaction activity — only when known
  if (dex.txns?.h24 != null) {
    if (txns >= 500) add('txns_24h', txns, 'dexscreener', 'active', 6);
    else if (txns === 0) add('txns_24h', 0, 'dexscreener', 'no-trades', -12);
    else if (txns < 20) add('txns_24h', txns, 'dexscreener', 'sparse', -4);
    else add('txns_24h', txns, 'dexscreener', 'moderate', 0);
  }

  // Contract verification (Sourcify)
  if (sourcify?.verified) add('contract_verified', true, 'sourcify', 'verified', 10);
  else if (sourcify) add('contract_verified', false, 'sourcify', 'unverified', -10);
  else add('contract_verified', 'unknown', 'sourcify', 'unavailable', 0);

  const score2 = Math.round(score);
  const grade = score2 >= 80 ? 'A' : score2 >= 65 ? 'B' : score2 >= 50 ? 'C' : score2 >= 30 ? 'D' : 'E';
  const verdict = { A: 'STRONG', B: 'SOLID', C: 'MIXED', D: 'RISKY', E: 'DANGER' }[grade];

  // Roast: pick from the two most decisive signals, honest tone, no financial advice.
  const worst = [...signals].filter((s) => typeof s.effect === 'string' && /critical|thin|dead|dumping|bleeding|brand-new|no-trades|unverified|wash|sparse|extreme/.test(s.effect));
  const best = [...signals].filter((s) => /strong|good|healthy|verified|established|active/.test(s.effect ?? ''));
  let roast;
  if (grade === 'A') roast = `This one actually looks alive: ${best.slice(0, 2).map((s) => `${s.signal} ${s.effect}`).join(', ')}. Still a token — do your own homework.`;
  else if (grade === 'B') roast = `Reasonable shape — ${best.slice(0, 2).map((s) => `${s.signal} ${s.effect}`).join(', ')}, but nothing spectacular. Boring is fine.`;
  else if (grade === 'C') roast = `Middle of the road. ${best[0] ? `${best[0].signal} is ${best[0].effect}` : 'Some positives'}${worst[0] ? `, but ${worst[0].signal} looks ${worst[0].effect}` : ''}. Proceed with eyes open.`;
  else if (grade === 'D') roast = `Sketchy: ${worst.slice(0, 2).map((s) => `${s.signal} ${s.effect}`).join(', ')}. This has the anatomy of a quick exit.`;
  else roast = `Hard no signals everywhere: ${worst.slice(0, 3).map((s) => `${s.signal} ${s.effect}`).join(', ')}. You were warned — by math, not vibes.`;

  return {
    verdict,
    score: score2,
    grade,
    roast,
    signals,
    disclaimers: [
      'rules-based heuristics over public market data — not financial advice, not a KYC/AML decision',
    ],
  };
}

/** Compact market snapshot for /v1/price (no scoring). */
export function priceSnapshot(dex) {
  if (!dex) return null;
  return {
    address: dex.baseToken?.address,
    symbol: dex.baseToken?.symbol ?? null,
    name: dex.baseToken?.name ?? null,
    priceUsd: dex.priceUsd ? Number(dex.priceUsd) : null,
    liquidityUsd: dex.liquidity?.usd ?? null,
    volume24hUsd: dex.volume?.h24 ?? null,
    priceChange24h: dex.priceChange?.h24 ?? null,
    dex: dex.dexId ?? null,
    pairUrl: dex.url ?? null,
    source: 'dexscreener',
  };
}
