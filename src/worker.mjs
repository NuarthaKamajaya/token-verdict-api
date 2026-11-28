// Token Verdict API — Cloudflare Worker, x402 v2 paid API on Base.
// Verdict for any EVM/Solana token: live market data (DexScreener) + contract
// verification (Sourcify) → rules-based score/grade/roast. No LLM, honest.
//
// Same payment stack as our other products: @x402/hono + ExactEvmScheme +
// plain-fetch facilitator (PayAI) + payTo-in-body rewrite.
import { Hono } from 'hono';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { buildVerdict, fetchDexData, fetchSourcify, priceSnapshot, isValidAddress, isValidSolana, CHAINS } from './verdict.mjs';

export const workerConfig = {
  network: 'eip155:8453',
  sellerAddress: '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512',
  usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  facilitatorUrl: 'https://facilitator.payai.network',
  cacheTtlMs: 600000, // 10 min
};

// Custom facilitator — plain fetch (HTTPFacilitatorClient is unreliable in workerd).
function plainFacilitator(baseUrl, fallbackUrls = []) {
  const bases = [baseUrl, ...fallbackUrls].filter(Boolean);
  const post = async (path, payload) => {
    let lastErr;
    for (const base of bases) {
      try {
        const r = await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(25000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`facilitator ${path} failed (${r.status})`);
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error(`facilitator ${path} failed`);
  };
  return {
    async getSupported() {
      let lastErr;
      for (const base of bases) {
        try {
          const r = await fetch(base + '/supported', { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`facilitator supported failed (${r.status})`);
          return r.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr ?? new Error('facilitator supported failed');
    },
    async verify(paymentPayload, paymentRequirements) {
      return post('/verify', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
    async settle(paymentPayload, paymentRequirements) {
      return post('/settle', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
  };
}

/** Tiny TTL cache: memory first (per-isolate), then Workers KV (global, shared). */
function createCache(ttlMs, kv) {
  const map = new Map();
  return {
    async get(key, loader) {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return { value: hit.value, state: 'hit' };
      if (kv) {
        try {
          const raw = await kv.get(key);
          if (raw !== null) {
            const value = JSON.parse(raw);
            map.set(key, { value, at: Date.now() });
            return { value, state: 'hit' };
          }
        } catch { /* KV hiccup → treat as miss */ }
      }
      const value = await loader();
      map.set(key, { value, at: Date.now() });
      if (map.size > 200) map.delete(map.keys().next().value);
      if (kv) {
        try { await kv.put(key, JSON.stringify(value), { expirationTtl: Math.floor(ttlMs / 1000) }); } catch { /* ignore */ }
      }
      return { value, state: 'miss' };
    },
  };
}

const PAID = {
  verdict: { amount: '10000', price: '$0.01' }, // $0.01
  price: { amount: '2000', price: '$0.002' },
  trending: { amount: '3000', price: '$0.003' },
  pro: { amount: '15000', price: '$0.015' },
};

/** Per-IP warm-up rate limit: max 8 warm-ups per minute per IP (in-memory). */
function createWarmLimiter(maxPerMin = 8) {
  const map = new Map();
  return (ip) => {
    const now = Date.now();
    const entry = map.get(ip);
    if (entry && now - entry.at < 60000) {
      if (entry.n >= maxPerMin) return false;
      entry.n += 1;
      return true;
    }
    if (map.size > 1000) map.clear();
    map.set(ip, { at: now, n: 1 });
    return true;
  };
}

export function createWorkerApp(config = {}, deps = {}) {
  const cfg = { ...workerConfig, ...config };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const cache = createCache(cfg.cacheTtlMs, deps.kv ?? null);
  const warmAllowed = deps.warmLimiter ?? createWarmLimiter();
  const facilitator = deps.facilitator ?? plainFacilitator(cfg.facilitatorUrl, [
    'https://facilitator.ultravioletadao.xyz', // proven: v2 exact eip155:8453, no signup/KYC, settled on-chain 28/11 (tx 0xb21f80ca...)
    'https://x402.dexter.cash', // 0% fee but pricing endpoint flaky (503) as of 28/11 — keep as last resort
  ]);
  const resourceServer = new x402ResourceServer(facilitator).register(cfg.network, new ExactEvmScheme());
  let initPromise = null;
  const ensureInit = () => {
    if (!initPromise) {
      initPromise = resourceServer.initialize();
      initPromise.catch(() => { initPromise = null; });
    }
    return initPromise;
  };

  const acceptsWire = (amount) => ({
    scheme: 'exact',
    network: cfg.network,
    amount,
    asset: cfg.usdcAddress,
    payTo: cfg.sellerAddress,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  });
  const routeCfg = (paid, description) => ({
    accepts: { scheme: 'exact', price: paid.price, network: cfg.network, payTo: cfg.sellerAddress },
    description,
    mimeType: 'application/json',
    unpaidResponseBody: () => ({
      contentType: 'application/json',
      body: { x402Version: 2, error: 'Payment required', accepts: [acceptsWire(paid.amount)] },
    }),
  });
  const origin = (c) => c.env?.PUBLIC_ORIGIN ?? `https://token-verdict-api.kamajaya-agents.workers.dev`;

  const paymentMw = paymentMiddleware(
    {
      'GET /v1/verdict': routeCfg(PAID.verdict, 'Token Verdict API — rules-based verdict (score, grade, roast) for any token, from live DexScreener market data + Sourcify contract verification'),
      'GET /v1/price': routeCfg(PAID.price, 'Token Verdict API — live market snapshot: price, liquidity, volume 24h, price change, dex, pair link'),
      'GET /v1/trending': routeCfg(PAID.trending, 'Token Verdict API — trending tokens on a chain (DexScreener search, top liquidity movers)'),
      'GET /v1/pro': routeCfg(PAID.pro, 'Token Verdict Pro — rules-based verdict PLUS an LLM-written narrative analysis (Groq gpt-oss-120b) of the token\'s signals'),
    },
    resourceServer,
    undefined,
    undefined,
    deps.syncFacilitatorOnStart ?? false,
  );

  const app = new Hono();

  // ---- Free routes ----
  app.get('/health', (c) => c.json({
    status: 'ok',
    version: '1.0.0',
    runtime: 'cloudflare-workers',
    paidEndpoints: ['/v1/verdict', '/v1/price', '/v1/trending'],
    prices: { verdict: PAID.verdict.price, price: PAID.price.price, trending: PAID.trending.price },
  }));

  app.get('/openapi.json', (c) => c.json({
    openapi: '3.1.0',
    info: {
      title: 'Token Verdict API',
      version: '1.0.0',
      description: 'Instant rules-based verdict for any token: score, grade and roast computed from live DexScreener market data (liquidity, volume, churn, pair age, price action) plus Sourcify contract verification. x402 paid in USDC on Base.',
    },
    paths: {
      '/v1/verdict': { get: { summary: 'Token verdict: score 0-100, grade A-E, roast, cited signals', parameters: [
        { name: 'address', in: 'query', required: true, schema: { type: 'string' }, description: 'Token address: 0x… (EVM) or base58 (Solana)' },
        { name: 'chain', in: 'query', required: false, schema: { type: 'string', enum: ['base','bsc','eth','arb','polygon','solana'] }, description: 'Restrict to one chain (default: any)' },
      ]}},
      '/v1/price': { get: { summary: 'Live market snapshot for one token', parameters: [
        { name: 'address', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'chain', in: 'query', required: false, schema: { type: 'string' } },
      ]}},
      '/v1/trending': { get: { summary: 'Trending tokens on a chain', parameters: [
        { name: 'chain', in: 'query', required: false, schema: { type: 'string', default: 'base' } },
        { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional search query (default: trending base pairs)' },
      ]}},
    },
  }));

  app.get('/.well-known/x402', (c) => c.json({
    x402Version: 2,
    resources: [
      { resource: `${origin(c)}/v1/verdict`, method: 'GET', description: 'Token Verdict — rules-based score, grade & roast for any token (DexScreener + Sourcify)', accepts: [acceptsWire(PAID.verdict.amount)] },
      { resource: `${origin(c)}/v1/price`, method: 'GET', description: 'Token Verdict — live market snapshot: price, liquidity, volume, dex, pair link', accepts: [acceptsWire(PAID.price.amount)] },
      { resource: `${origin(c)}/v1/trending`, method: 'GET', description: 'Token Verdict — trending tokens on a chain by liquidity', accepts: [acceptsWire(PAID.trending.amount)] },
      { resource: `${origin(c)}/v1/pro`, method: 'GET', description: 'Token Verdict Pro — verdict + LLM narrative analysis of the signals (Groq gpt-oss-120b)', accepts: [acceptsWire(PAID.pro.amount)] },
    ],
  }));

  // ---- Paid routes ----
  // Pre-gate: bare probe (no/empty param) → 402 so crawlers read the price;
  // present-but-invalid input → honest 400.
  app.use('/v1/*', async (c, next) => {
    const { path } = c.req;
    if (path === '/v1/verdict' || path === '/v1/price' || path === '/v1/pro') {
      const address = c.req.query('address');
      if (address === undefined || address.trim() === '') {
        // bare unpaid probe → fall through to payment gate
      } else if (isValidAddress(address) || isValidSolana(address)) {
        c.set('tokenAddress', address.trim());
      } else {
        return c.json({ error: 'invalid_address', message: 'Provide ?address=0x… (40-hex EVM) or a Solana base58 address' }, 400);
      }
      const chain = c.req.query('chain');
      if (chain !== undefined && chain.trim() !== '' && !CHAINS[chain.trim()]) {
        return c.json({ error: 'invalid_chain', message: `chain must be one of: ${Object.keys(CHAINS).join(', ')}` }, 400);
      }
      c.set('tokenChain', chain?.trim() || undefined);
      // Warm the upstream cache SYNCHRONOUSLY before the payment gate: the
      // buyer's paid call then hits the cache instead of paying first and
      // failing on a rate-limited upstream. Per-IP rate-limited so attackers
      // can't burn the upstream/KV quota for free (max 8/min/IP).
      // Warm-up applies to verdict/pro/price alike (all share the dex cache).
      const addr0 = c.get('tokenAddress');
      if (addr0 && warmAllowed(c.req.header('cf-connecting-ip') ?? 'unknown')) {
        await dexOne(addr0, c.get('tokenChain')).catch(() => {});
      }
    } else if (path === '/v1/trending') {
      const chain = c.req.query('chain')?.trim() || 'base';
      if (!CHAINS[chain]) {
        return c.json({ error: 'invalid_chain', message: `chain must be one of: ${Object.keys(CHAINS).join(', ')}` }, 400);
      }
      c.set('trendChain', chain);
    } else {
      return c.json({ error: 'not_found' }, 404);
    }
    if (deps.bypassHeader) {
      const v = c.req.header(deps.bypassHeader);
      if (v && (!deps.bypassValue || v === deps.bypassValue)) return next();
    }
    await ensureInit();
    return paymentMw(c, next);
  });

  const dexOne = (address, chain) => cache.get(`dex:${chain ?? 'any'}:${address.toLowerCase()}`, () => fetchDexData(address, chain, fetchImpl));

  app.get('/v1/verdict', async (c) => {
    const address = c.get('tokenAddress');
    const chain = c.get('tokenChain');
    try {
      const { value: dex, state } = await dexOne(address, chain);
      // Sourcify: use the explicit chain if given, else the chain of the found
      // DexScreener pair — never silently assume Base (unfair unverified penalty).
      const DS_TO_SOURCIFY = { base: 8453, bsc: 56, ethereum: 1, eth: 1, arbitrum: 42161, arb: 42161, polygon: 137 };
      const chainHint = chain ?? dex?.chainId;
      const chainIdForSourcify = DS_TO_SOURCIFY[chainHint] ?? null;
      const sourcify = isValidAddress(address) && chainIdForSourcify
        ? await cache.get(`sc:${chainIdForSourcify}:${address.toLowerCase()}`, () => fetchSourcify(address, chainIdForSourcify, fetchImpl))
        : null;
      const verdict = buildVerdict(dex, sourcify);
      c.header('X-Cache', state);
      return c.json({
        address,
        ...(chain ? { chain } : {}),
        token: dex ? { symbol: dex.baseToken?.symbol ?? null, name: dex.baseToken?.name ?? null } : null,
        market: priceSnapshot(dex),
        ...verdict,
      });
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_error', message: e.message }, e.status ?? 502);
    }
  });

  // Groq LLM narrative — injected via deps.llm (tests) or env.GROQ_API_KEY.
  async function llmNarrative(verdict, depsLlm, env) {
    if (depsLlm) return depsLlm(verdict);
    const key = env?.GROQ_API_KEY;
    if (!key) return { analysis: null, note: 'LLM backend not configured' };
    const signalsBrief = verdict.signals.map((s) => `${s.signal}: ${JSON.stringify(s.value)} (${s.effect})`).join('; ');
    const prompt = `Respond with JSON only. You are a blunt crypto-market analyst. Given this rules-based verdict data, write: (1) "analysis": 3-5 sentence narrative explaining what the signals mean together, honest and specific; (2) "roast": one witty but factual one-liner roast of this token (max 25 words). Do NOT invent numbers — only use the data given. Not financial advice.\nDATA: verdict=${verdict.verdict}, score=${verdict.score}, grade=${verdict.grade}. ${signalsBrief}`;
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.7,
          max_tokens: 400,
        }), // no response_format: gpt-oss (reasoning) often fails json_object; we parse JSON out of the text instead
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok) return { analysis: null, note: `LLM upstream HTTP ${r.status}: ${(await r.text()).slice(0, 160)}` };
      const j = await r.json();
      const content = j.choices?.[0]?.message?.content ?? '';
      let parsed = {};
      const m = content.match(/\{[\s\S]*\}/); // first {...} block in the text
      try { parsed = JSON.parse(m ? m[0] : content); } catch { parsed = { analysis: content.slice(0, 800) || null }; }
      return { analysis: parsed.analysis ?? null, roast_pro: parsed.roast ?? null };
    } catch (e) {
      return { analysis: null, note: `LLM unavailable: ${e.message}` };
    }
  }

  app.get('/v1/pro', async (c) => {
    const address = c.get('tokenAddress');
    const chain = c.get('tokenChain');
    try {
      const { value: dex } = await dexOne(address, chain);
      const DS_TO_SOURCIFY = { base: 8453, bsc: 56, ethereum: 1, eth: 1, arbitrum: 42161, arb: 42161, polygon: 137 };
      const chainHint = chain ?? dex?.chainId;
      const chainIdForSourcify = DS_TO_SOURCIFY[chainHint] ?? null;
      const sourcify = isValidAddress(address) && chainIdForSourcify
        ? await cache.get(`sc:${chainIdForSourcify}:${address.toLowerCase()}`, () => fetchSourcify(address, chainIdForSourcify, fetchImpl))
        : null;
      const verdict = buildVerdict(dex, sourcify);
      // LLM result cached too (LLM calls are the scarce resource — free tier 1000/day).
      const { value: llm, state: llmState } = await cache.get(
        `pro:${address.toLowerCase()}:${verdict.score}:${verdict.grade}`,
        () => llmNarrative(verdict, deps.llm, c.env),
      );
      return c.json({
        address,
        ...(chain ? { chain } : {}),
        token: dex ? { symbol: dex.baseToken?.symbol ?? null, name: dex.baseToken?.name ?? null } : null,
        market: priceSnapshot(dex),
        ...verdict,
        roast: llm.roast_pro ?? verdict.roast,
        ai_analysis: llm.analysis,
        ...(llm.note ? { llm_note: llm.note } : {}),
        llm: { provider: 'groq', model: 'openai/gpt-oss-120b', cached: llmState === 'hit' },
      });
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_error', message: e.message }, e.status ?? 502);
    }
  });

  app.get('/v1/price', async (c) => {
    const address = c.get('tokenAddress');
    const chain = c.get('tokenChain');
    try {
      const { value: dex, state } = await dexOne(address, chain);
      const snap = priceSnapshot(dex);
      if (!snap) return c.json({ error: 'no_market', message: 'No DEX pair found for this token' }, 404);
      c.header('X-Cache', state);
      return c.json(snap);
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_error', message: e.message }, e.status ?? 502);
    }
  });

  app.get('/v1/trending', async (c) => {
    const chain = c.get('trendChain');
    const q = c.req.query('q')?.trim();
    try {
      const { value: items, state } = await cache.get(`trend:${chain}:${q ?? ''}`, async () => {
        const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q ?? chain)}`;
        let r = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          if (attempt > 0) await new Promise((res) => setTimeout(res, [1000, 3000, 6000, 10000][attempt - 1] + Math.floor(Math.random() * 300)));
          try {
            r = await fetchImpl(url, { signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } });
            if (r.status !== 429) break;
          } catch { /* retry */ }
        }
        if (!r || !r.ok) throw Object.assign(new Error(`dexscreener HTTP ${r ? r.status : 'unreachable'}`), { code: 'upstream_error', status: 502 });
        const j = await r.json();
        const pairs = (Array.isArray(j?.pairs) ? j.pairs : [])
          .filter((p) => p.chainId === chain && (p.liquidity?.usd ?? 0) >= 10000)
          .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))
          .slice(0, 20)
          .map((p) => ({
            address: p.baseToken?.address, symbol: p.baseToken?.symbol, name: p.baseToken?.name,
            priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
            liquidityUsd: p.liquidity?.usd ?? null, volume24hUsd: p.volume?.h24 ?? null,
            priceChange24h: p.priceChange?.h24 ?? null, dex: p.dexId ?? null,
          }));
        return pairs;
      });
      c.header('X-Cache', state);
      return c.json({ chain, count: items.length, tokens: items, source: 'dexscreener' });
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_error', message: e.message }, e.status ?? 502);
    }
  });

  return app;
}

// Directory crawlers read payTo from the 402 JSON body, but the SDK payload
// omits it — rewrite the final 402 response (header + body mirror).
const withPayToInBody = async (response, sellerAddress) => {
  if (!response || response.status !== 402) return response;
  try {
    const headers = new Headers(response.headers);
    const hdr = headers.get('payment-required');
    if (hdr) {
      try {
        const decoded = JSON.parse(atob(hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4)));
        let changed = false;
        for (const a of decoded?.accepts ?? []) {
          if (!a.payTo) { a.payTo = sellerAddress; changed = true; }
        }
        if (changed) {
          const bytes = new TextEncoder().encode(JSON.stringify(decoded));
          let bin = '';
          for (const b of bytes) bin += String.fromCharCode(b);
          headers.set('payment-required', btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
        }
      } catch { /* header stays as-is */ }
    }
    const payload = await response.json();
    let changed = false;
    for (const a of payload?.accepts ?? []) {
      if (!a.payTo) { a.payTo = sellerAddress; changed = true; }
    }
    headers.delete('content-length');
    return new Response(JSON.stringify(payload), { status: 402, headers });
  } catch {
    return response;
  }
};

export default {
  async fetch(request, env, ctx) {
    const app = createWorkerApp({
      ...(env.SELLER_ADDRESS ? { sellerAddress: env.SELLER_ADDRESS } : {}),
      ...(env.FACILITATOR_URL ? { facilitatorUrl: env.FACILITATOR_URL } : {}),
      ...(env.PUBLIC_ORIGIN ? { publicOrigin: env.PUBLIC_ORIGIN } : {}),
    }, {
      kv: env.CACHE ?? null,
    });
    const seller = env.SELLER_ADDRESS || '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
    return withPayToInBody(await app.fetch(request, env, ctx), seller);
  },
};
