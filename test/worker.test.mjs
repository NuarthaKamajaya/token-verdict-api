// Token Verdict API — worker tests (vitest, node env).
// Upstream fetches injected; no real network in tests except where marked.
import { describe, it, expect } from 'vitest';
import { createWorkerApp } from '../src/worker.mjs';
import { buildVerdict, isValidAddress, isValidSolana } from '../src/verdict.mjs';

const PAIR = {
  chainId: 'base',
  dexId: 'uniswap',
  url: 'https://dexscreener.com/base/0xabc',
  baseToken: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', symbol: 'USDC' },
  priceUsd: '1.001',
  liquidity: { usd: 900000 },
  volume: { h24: 1200000 },
  priceChange: { h24: 1.2 },
  txns: { h24: { buys: 900, sells: 800 } },
  pairCreatedAt: Date.now() - 400 * 86400000,
};
const BAD_PAIR = {
  ...PAIR,
  liquidity: { usd: 800 },
  volume: { h24: 0 },
  priceChange: { h24: -85 },
  txns: { h24: { buys: 0, sells: 0 } },
  pairCreatedAt: Date.now() - 3600000,
};

function appWith(pair, sourcifyResult = { verified: true }) {
  return createWorkerApp({}, {
    fetchImpl: async (url) => {
      if (url.includes('api.dexscreener.com')) {
        return { ok: true, status: 200, json: async () => ({ pairs: pair ? [pair] : [] }) };
      }
      if (url.includes('sourcify.dev')) {
        return { ok: true, status: 200, json: async () => ({ match: sourcifyResult.verified, contract: { name: 'USDC' } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
    facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }), verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) },
    syncFacilitatorOnStart: false,
    bypassHeader: 'x-test-bypass',
  });
}

const req = (path, bypass = true) => new Request(`https://token-verdict-api.kamajaya-agents.workers.dev${path}`, bypass ? { headers: { 'x-test-bypass': '1' } } : {});

describe('verdict.mjs', () => {
  it('validates addresses', () => {
    expect(isValidAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(true);
    expect(isValidAddress('0x123')).toBe(false);
    expect(isValidSolana('So11111111111111111111111111111111111111112')).toBe(true);
    expect(isValidSolana('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(false);
  });
  it('scores a healthy token high with roast', () => {
    const v = buildVerdict(PAIR, { verified: true });
    expect(v.score).toBeGreaterThanOrEqual(80);
    expect(v.grade).toBe('A');
    expect(v.verdict).toBe('STRONG');
    expect(typeof v.roast).toBe('string');
    expect(v.signals.length).toBeGreaterThan(4);
    expect(v.signals.every((s) => s.source)).toBe(true);
  });
  it('scores a dead/rug-shaped token low', () => {
    const v = buildVerdict(BAD_PAIR, { verified: false });
    expect(v.score).toBeLessThanOrEqual(30);
    expect(['E', 'D']).toContain(v.grade);
  });
  it('NO_MARKET verdict when no pair', () => {
    const v = buildVerdict(null, null);
    expect(v.verdict).toBe('NO_MARKET');
    expect(v.grade).toBe('F');
  });
});

describe('worker routes', () => {
  it('health is free and lists endpoints', async () => {
    const r = await appWith(PAIR).fetch(req('/health', false));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.paidEndpoints).toContain('/v1/verdict');
  });
  it('bare probe returns 402 with payTo in body', async () => {
    const r = await appWith(PAIR).fetch(req('/v1/verdict', false));
    expect(r.status).toBe(402);
    const j = await r.json();
    expect(j.accepts[0].payTo).toBe('0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512');
    expect(j.accepts[0].amount).toBe('10000');
  });
  it('invalid address gets honest 400 before payment', async () => {
    const r = await appWith(PAIR).fetch(req('/v1/verdict?address=notanaddress', false));
    expect(r.status).toBe(400);
  });
  it('invalid chain gets 400', async () => {
    const r = await appWith(PAIR).fetch(req('/v1/verdict?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913&chain=avalanche', false));
    expect(r.status).toBe(400);
  });
  it('verdict (bypass) returns full verdict', async () => {
    const r = await appWith(PAIR).fetch(req('/v1/verdict?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.grade).toBe('A');
    expect(j.market.symbol).toBe('USDC');
    expect(j.roast).toContain('looks alive');
    // synchronous warm-up in the pre-gate populated the cache before the paid call
    expect(r.headers.get('x-cache')).toBe('hit');
  });
  it('price returns snapshot', async () => {
    const r = await appWith(PAIR).fetch(req('/v1/price?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.priceUsd).toBe(1.001);
    expect(j.source).toBe('dexscreener');
  });
  it('price 404 when no market', async () => {
    const r = await appWith(null).fetch(req('/v1/price?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'));
    expect(r.status).toBe(404);
  });
  it('trending filters and sorts by liquidity', async () => {
    const app = createWorkerApp({}, {
      fetchImpl: async (url) => {
        if (url.includes('search')) {
          return { ok: true, status: 200, json: async () => ({ pairs: [
            { ...PAIR, baseToken: { address: '0x1', symbol: 'A' }, liquidity: { usd: 20000 } },
            { ...PAIR, baseToken: { address: '0x2', symbol: 'B' }, liquidity: { usd: 900000 }, chainId: 'eth' },
            { ...PAIR, baseToken: { address: '0x3', symbol: 'C' }, liquidity: { usd: 500 } },
          ] }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
      facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }), verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) },
      bypassHeader: 'x-test-bypass',
    });
    const r = await app.fetch(req('/v1/trending?chain=base'));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.count).toBe(1);
    expect(j.tokens[0].symbol).toBe('A');
  });
  it('ignores pairs where the token is only the quote side', async () => {
    const QUOTE_ONLY = { ...PAIR, baseToken: { address: '0xdead', name: 'Other', symbol: 'OTH' }, quoteToken: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC' } };
    const app = createWorkerApp({}, {
      fetchImpl: async (url) => {
        if (url.includes('api.dexscreener.com')) return { ok: true, status: 200, json: async () => ({ pairs: [QUOTE_ONLY] }) };
        return { ok: false, status: 404, json: async () => ({}) };
      },
      facilitator: { getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }] }), verify: async () => ({ isValid: true }), settle: async () => ({ success: true }) },
      bypassHeader: 'x-test-bypass',
    });
    const r = await app.fetch(req('/v1/verdict?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'));
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.verdict).toBe('NO_MARKET');
    expect(j.token).toBe(null);
  });
  it('manifest advertises all paid resources', async () => {
    const r = await appWith(PAIR).fetch(req('/.well-known/x402', false));
    const j = await r.json();
    expect(j.resources.map((x) => x.resource)).toHaveLength(3);
    expect(j.resources.every((x) => x.accepts[0].payTo)).toBe(true);
  });
});
