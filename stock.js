// Counts real sales so limited pieces stop selling when they run out.
//
// units_available in data/fairchild.json is the count as of brand.stock_counted_at. Every
// completed checkout since then takes one off. After restocking or a cancelled order, set the
// new count and move stock_counted_at to now.

const STRIPE_SESSIONS_URL = 'https://api.stripe.com/v1/checkout/sessions';
const CACHE_MS = 60_000;
const MAX_PAGES = 50;

export function isLimited(item) {
  return item.status === 'limited' && Number.isInteger(item.units_available);
}

// Covers both the normal checkout and the backup payment links: each carries the item ID.
async function countSales(apiKey, since) {
  const sold = new Map();
  let after = '';

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ status: 'complete', limit: '100', 'created[gte]': String(since) });
    if (after) params.set('starting_after', after);

    const response = await fetch(`${STRIPE_SESSIONS_URL}?${params}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`Stripe sales lookup failed: ${response.status}`);

    const json = await response.json();
    for (const session of json.data) {
      const id = session.metadata?.fairchild_item_id;
      if (id) sold.set(id, (sold.get(id) || 0) + 1);
    }
    if (!json.has_more || json.data.length === 0) return sold;
    after = json.data.at(-1).id;
  }
  throw new Error('Stripe sales lookup returned too many pages.');
}

export function createStock() {
  let cached = null;
  let cachedAt = 0;
  let pending = null;

  async function sales(catalog, { fresh = false } = {}) {
    const apiKey = process.env.STRIPE_SECRET || process.env.STRIPE_SECRET_KEY;
    if (!apiKey) throw new Error('Stripe is not configured.');
    if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
    if (!fresh && pending) return pending;

    const since = Math.floor(Date.parse(catalog.brand.stock_counted_at) / 1000);
    if (!Number.isFinite(since)) throw new Error('brand.stock_counted_at is missing or invalid.');

    const lookup = countSales(apiKey, since).then((sold) => {
      cached = sold;
      cachedAt = Date.now();
      return sold;
    });
    if (fresh) return lookup;

    pending = lookup.finally(() => {
      pending = null;
    });
    return pending;
  }

  const left = (item, sold) => Math.max(0, item.units_available - (sold.get(item.id) || 0));

  return {
    // Always asks Stripe, so the last piece can't be sold from a stale count.
    async remaining(catalog, item) {
      return left(item, await sales(catalog, { fresh: true }));
    },

    // For display: counts can be up to a minute old.
    async withLiveCounts(catalog) {
      const sold = await sales(catalog);
      const live = structuredClone(catalog);
      for (const category of live.categories) {
        for (const item of category.items) {
          if (isLimited(item)) item.units_available = left(item, sold);
        }
      }
      return live;
    }
  };
}
