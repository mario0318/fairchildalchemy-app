import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../server.js';

// Stands in for Stripe. Requests to the local app still go out for real.
async function withStore({ sales = [], salesStatus = 200 }, run) {
  const realFetch = globalThis.fetch;
  const realKey = process.env.STRIPE_SECRET;
  const calls = { lookups: [], created: [] };
  process.env.STRIPE_SECRET = 'sk_test_local';
  globalThis.fetch = async (url, options = {}) => {
    if (!String(url).startsWith('https://api.stripe.com/')) return realFetch(url, options);
    if (options.method === 'POST') {
      calls.created.push(new URLSearchParams(options.body));
      return Response.json({ id: 'cs_1', url: 'https://checkout.stripe.com/c/1' });
    }
    const query = new URL(url).searchParams;
    calls.lookups.push(query);
    if (salesStatus !== 200) return Response.json({ error: {} }, { status: salesStatus });
    const start = query.get('starting_after') ? sales.findIndex(s => s.id === query.get('starting_after')) + 1 : 0;
    const data = sales.slice(start, start + 100);
    return Response.json({ data, has_more: start + 100 < sales.length });
  };
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const buy = id => fetch(`${base}/api/checkout-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ product_id: id })
  });
  const unitsLeft = async id => {
    const catalog = await (await fetch(`${base}/data/fairchild.json`)).json();
    return catalog.categories.flatMap(c => c.items).find(i => i.id === id).units_available;
  };
  try {
    await run({ buy, unitsLeft, calls });
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.STRIPE_SECRET;
    else process.env.STRIPE_SECRET = realKey;
    await new Promise(resolve => server.close(resolve));
  }
}

const sale = (id, n) => Array.from({ length: n }, (_, i) => ({ id: `cs_${id}_${i}`, metadata: { fairchild_item_id: id } }));
const LIMITED = 'bronze-celestial-weight'; // 2 in stock
const OPEN = 'fig-cypress-candle';

test('a limited piece sells until the last one', async () => {
  await withStore({ sales: sale(LIMITED, 1) }, async ({ buy, unitsLeft, calls }) => {
    assert.equal(await unitsLeft(LIMITED), 1);
    const response = await buy(LIMITED);
    assert.equal(response.status, 200);
    const session = calls.created[0];
    assert.equal(session.get('shipping_address_collection[allowed_countries][0]'), 'US');
    const minutes = (Number(session.get('expires_at')) - Date.now() / 1000) / 60;
    assert.ok(minutes > 30 && minutes <= 31, `expires in ${minutes} minutes`);
  });
});

test('a sold out piece cannot start a checkout', async () => {
  await withStore({ sales: sale(LIMITED, 3) }, async ({ buy, unitsLeft, calls }) => {
    assert.equal(await unitsLeft(LIMITED), 0);
    const response = await buy(LIMITED);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).sold_out, true);
    assert.equal(calls.created.length, 0);
  });
});

test('sales past the first page still count', async () => {
  await withStore({ sales: [...sale(OPEN, 150), ...sale(LIMITED, 2)] }, async ({ buy, calls }) => {
    assert.equal((await buy(LIMITED)).status, 409);
    assert.equal(calls.lookups.length, 2);
    assert.equal(calls.lookups[0].get('status'), 'complete');
  });
});

test('checkout ignores the cached count', async () => {
  const sales = sale(LIMITED, 1);
  await withStore({ sales }, async ({ buy, unitsLeft }) => {
    assert.equal(await unitsLeft(LIMITED), 1);
    sales.push(...sale(`${LIMITED}`, 1).map(s => ({ ...s, id: 'cs_late' })));
    assert.equal((await buy(LIMITED)).status, 409);
  });
});

test('items without a limit skip the stock check', async () => {
  await withStore({ sales: sale(OPEN, 9) }, async ({ buy, calls }) => {
    assert.equal((await buy(OPEN)).status, 200);
    assert.equal(calls.lookups.length, 0);
    assert.equal(calls.created[0].has('expires_at'), false);
  });
});

test('if sales cannot be read, the catalog loads but limited checkout stops', async () => {
  await withStore({ salesStatus: 500 }, async ({ buy, unitsLeft, calls }) => {
    assert.equal(await unitsLeft(LIMITED), 2);
    assert.equal((await buy(LIMITED)).status, 502);
    assert.equal(calls.created.length, 0);
  });
});
