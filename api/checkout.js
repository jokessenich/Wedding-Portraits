// Creates a Square checkout link for a portrait order.
// Prices are worked out here, never taken from the browser.
// Needs Vercel env vars SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID.
const crypto = require('crypto');

const PRICE = 2500;        // cents per portrait
const RUSH_FEE = 2000;     // cents, flat
const SHIP_REGULAR = 400;  // cents, USPS First-Class large envelope
const SHIP_RUSH = 1400;    // cents, USPS Priority Mail Flat Rate Envelope
const MAX_FACES = 30;
const VERSION = '2024-10-17';
const HOSTS = ['https://connect.squareup.com', 'https://connect.squareupsandbox.com'];

async function square(path, opts = {}) {
  // Try production first; a sandbox token gets 401 there, so fall back to sandbox.
  let last;
  for (const host of HOSTS) {
    const r = await fetch(host + path, {
      ...opts,
      headers: {
        'Authorization': 'Bearer ' + process.env.SQUARE_ACCESS_TOKEN,
        'Square-Version': VERSION,
        'Content-Type': 'application/json',
      },
    });
    const body = await r.json().catch(() => ({}));
    last = { ok: r.ok, status: r.status, body, mode: host.includes('sandbox') ? 'sandbox' : 'production' };
    if (r.status !== 401) return last;
  }
  return last;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.SQUARE_ACCESS_TOKEN, loc = process.env.SQUARE_LOCATION_ID;
  if (!token || !loc) return res.status(503).json({ error: 'not_configured' });

  // GET = health check: confirms the keys work, reveals nothing secret.
  if (req.method === 'GET') {
    const r = await square('/v2/locations/' + encodeURIComponent(loc));
    if (!r.ok) return res.status(502).json({ ready: false, mode: r.mode, status: r.status, error: (r.body.errors || [])[0]?.code || 'unknown' });
    const l = r.body.location || {};
    return res.json({ ready: true, mode: r.mode, location: l.name, status: l.status, currency: l.currency });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (_) { b = {}; } }
  const n = Number(b.faces);
  const code = String(b.code || '');
  const rush = b.speed === 'rush';
  const mail = b.delivery === 'mail';
  if (!Number.isInteger(n) || n < 1 || n > MAX_FACES || !/^BO-[A-Z0-9]{4}$/.test(code)) {
    return res.status(400).json({ error: 'bad_order' });
  }

  const usd = amount => ({ amount, currency: 'USD' });
  const items = [{ name: 'Watercolor & ink portrait, 5×7', quantity: String(n), base_price_money: usd(PRICE) }];
  if (rush) items.push({ name: 'Rush', quantity: '1', base_price_money: usd(RUSH_FEE) });
  if (mail) items.push({ name: rush ? 'Shipping, Priority Mail' : 'Shipping, First-Class', quantity: '1', base_price_money: usd(rush ? SHIP_RUSH : SHIP_REGULAR) });

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const origin = /(^|\.)bosqueoscuro\.com$/.test(host) ? 'https://' + host : 'https://events.bosqueoscuro.com';
  const email = String(b.email || '').trim();

  const payload = {
    idempotency_key: crypto.randomUUID(),
    description: 'Portrait order ' + code,
    payment_note: 'Portrait order ' + code,
    order: { location_id: loc, reference_id: code, line_items: items },
    checkout_options: {
      redirect_url: origin + '/portrait?paid=' + code,
      merchant_support_email: 'jasmin@bosqueoscuro.com',
      ask_for_shipping_address: false,
    },
  };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) payload.pre_populated_data = { buyer_email: email };

  const r = await square('/v2/online-checkout/payment-links', { method: 'POST', body: JSON.stringify(payload) });
  if (!r.ok || !r.body.payment_link) {
    console.error('Square error', r.status, JSON.stringify(r.body.errors || r.body));
    return res.status(502).json({ error: 'square' });
  }
  const total = n * PRICE + (rush ? RUSH_FEE : 0) + (mail ? (rush ? SHIP_RUSH : SHIP_REGULAR) : 0);
  return res.json({ url: r.body.payment_link.url, link_id: r.body.payment_link.id, order_id: r.body.payment_link.order_id, total, mode: r.mode });
};
