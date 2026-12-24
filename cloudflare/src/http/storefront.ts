import type { Hono } from 'hono';
import { z } from 'zod';
import { adminService } from '../admin/service';
import {
  addressService,
  AddressSchema,
  checkoutService,
  CheckoutSchema,
  ProfileSchema,
  profileService,
} from '../catalog/checkout';
import {
  MenuItemCreateSchema,
  MenuItemUpdateSchema,
  partnerService,
  RestaurantSettingsSchema,
} from '../catalog/partner';
import { QuoteSchema } from '../catalog/pricing';
import { cityBySlug } from '../catalog/india/cities';
import { seedCatalog } from '../catalog/seed';
import { catalogService } from '../catalog/service';
import { checkoutSessions } from '../catalog/checkout-session';
import { coordinator } from '../dispatch/coordinator';
import { geocode, GeocodeSchema } from '../geo/geocode';
import { readIdempotencyKey } from '../orders/service';
import {
  CreatePaymentSchema,
  PaymentFailureSchema,
  publicStatus,
  razorpayService,
  VerifyPaymentSchema,
} from '../payments/razorpay';
import { assertSelf, authenticate, authorize, cfg, jsonBody, type AppEnv } from './context';
import { AppError, parse, unwrap } from './errors';
import { POLICIES, rateLimit } from './rate-limit';

const id = (what: string) => z.string().uuid(`${what} must be a valid id`);
const slug = z.string().regex(/^[a-z0-9-]{1,80}$/, 'invalid restaurant');
const point = z
  .object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) })
  .partial();
const SearchQuery = z.object({
  q: z.string().trim().min(1, 'Type something to search').max(80),
  lat: z.coerce.number({ invalid_type_error: 'lat of the delivery point is required' }).min(-90).max(90),
  lng: z.coerce.number({ invalid_type_error: 'lng of the delivery point is required' }).min(-180).max(180),
  limit: z.coerce.number().int().min(1).max(30).default(12),
});
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) });

function at(q: z.infer<typeof point>) {
  return q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : null;
}

/**
 * Storefront API used by the TOMATO web app. Additive: every route here is new;
 * the evaluated routes in app.ts (orders, riders, payments webhook, eval) are unchanged.
 */
export function registerStorefront(app: Hono<AppEnv>) {
  // ------------------------------------------------------------- catalogue (public)
  app.get('/api/catalog', async (c) => {
    const q = parse(point, c.req.query());
    c.header('Cache-Control', 'public, max-age=30');
    return c.json(await catalogService.all(c.env.DB, cfg(c), at(q)));
  });
  // Food search for the delivery point: only restaurants that deliver there now.
  app.get('/api/search', async (c) => {
    const q = parse(SearchQuery, c.req.query());
    c.header('Cache-Control', 'public, max-age=30');
    return c.json(await catalogService.search(c.env.DB, cfg(c), { lat: q.lat, lng: q.lng }, q.q, q.limit));
  });
  app.get('/api/catalog/restaurants/:slug', async (c) => {
    const q = parse(point, c.req.query());
    c.header('Cache-Control', 'public, max-age=15');
    return c.json(await catalogService.restaurant(c.env.DB, cfg(c), parse(slug, c.req.param('slug')), at(q)));
  });

  // ------------------------------------------------------------------- checkout
  app.post('/api/checkout/quote', authenticate, authorize('customer'), async (c) => {
    const input = parse(QuoteSchema, await jsonBody(c));
    return c.json(await checkoutService.quote(c.env.DB, cfg(c), input));
  });
  app.post('/api/checkout/orders', authenticate, authorize('customer'), rateLimit(POLICIES.orderCreate), async (c) => {
    const key = readIdempotencyKey(c.req.header('Idempotency-Key'));
    const input = parse(CheckoutSchema, await jsonBody(c));
    const { order, quote, replayed, statusCode } = await checkoutService.placeOrder(
      c.env.DB,
      cfg(c),
      c.get('auth'),
      input,
      key,
    );
    if (replayed) c.header('Idempotent-Replayed', 'true');
    return c.json({ order, quote }, statusCode as 201);
  });
  // Unpaid checkouts (pending-payment records). They become orders only after verified payment.
  app.get('/api/checkout/sessions', authenticate, authorize('customer'), async (c) =>
    c.json(await checkoutSessions.listAwaiting(c.env.DB, cfg(c), c.get('auth'))),
  );
  app.get('/api/checkout/sessions/:id', authenticate, authorize('customer', 'admin'), async (c) =>
    c.json(await checkoutSessions.get(c.env.DB, cfg(c), c.get('auth'), parse(id('order id'), c.req.param('id')))),
  );
  app.post('/api/checkout/sessions/:id/cancel', authenticate, authorize('customer'), async (c) => {
    const body = parse(z.object({ reason: z.string().trim().max(200).optional() }), (await jsonBody(c)) ?? {});
    return c.json(
      await checkoutSessions.cancel(
        c.env.DB,
        cfg(c),
        c.get('auth'),
        parse(id('order id'), c.req.param('id')),
        body.reason,
      ),
    );
  });
  app.get('/api/orders/:id/details', authenticate, async (c) => {
    return c.json(
      await checkoutService.details(c.env.DB, cfg(c), c.get('auth'), parse(id('order id'), c.req.param('id'))),
    );
  });

  // ------------------------------------------------------------ Razorpay (test mode)
  app.get('/api/payments/razorpay/config', (c) => c.json(publicStatus(c.env)));
  app.post(
    '/api/payments/razorpay/order',
    authenticate,
    authorize('customer'),
    rateLimit(POLICIES.orderCreate),
    async (c) => {
      const input = parse(CreatePaymentSchema, await jsonBody(c));
      return c.json(await razorpayService.createOrder(c.env, c.env.DB, c.get('auth'), input.order_id));
    },
  );
  app.post('/api/payments/razorpay/verify', authenticate, authorize('customer'), async (c) => {
    const input = parse(VerifyPaymentSchema, await jsonBody(c));
    return c.json(await razorpayService.verify(c.env, c.env.DB, c.get('auth'), input));
  });
  app.post('/api/payments/razorpay/failure', authenticate, authorize('customer'), async (c) => {
    const input = parse(PaymentFailureSchema, await jsonBody(c));
    return c.json(await razorpayService.failure(c.env, c.env.DB, c.get('auth'), input));
  });
  app.post('/api/payments/razorpay/webhook', rateLimit(POLICIES.webhook), async (c) => {
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (raw.length > 64 * 1024) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
    return c.json(await razorpayService.webhook(c.env, c.env.DB, raw, c.req.header('X-Razorpay-Signature')));
  });

  // ------------------------------------------------------------------- account
  app.get('/api/me/profile', authenticate, async (c) => c.json(await profileService.get(c.env.DB, c.get('auth'))));
  app.post('/api/me/profile', authenticate, async (c) => {
    const input = parse(ProfileSchema, await jsonBody(c));
    return c.json(await profileService.update(c.env.DB, c.get('auth'), input));
  });
  const customerId = (c: { get: (k: 'auth') => { actorId?: string } }) => c.get('auth').actorId!;
  // Manual delivery addresses: look up coordinates (guests too; rate limited per IP).
  app.post('/api/geocode', rateLimit(POLICIES.geocode), async (c) =>
    c.json(await geocode(parse(GeocodeSchema, await jsonBody(c)), new URL(c.req.url).origin)),
  );
  app.get('/api/me/addresses', authenticate, authorize('customer'), async (c) =>
    c.json({ addresses: await addressService.list(c.env.DB, customerId(c)) }),
  );
  app.post('/api/me/addresses', authenticate, authorize('customer'), async (c) => {
    const input = parse(AddressSchema.extend({ is_default: z.boolean().optional() }), await jsonBody(c));
    return c.json({ addresses: await addressService.add(c.env.DB, customerId(c), input) }, 201);
  });
  app.post('/api/me/addresses/:id/default', authenticate, authorize('customer'), async (c) =>
    c.json({
      addresses: await addressService.makeDefault(c.env.DB, customerId(c), parse(id('address id'), c.req.param('id'))),
    }),
  );
  app.post('/api/me/addresses/:id/delete', authenticate, authorize('customer'), async (c) =>
    c.json({
      addresses: await addressService.remove(c.env.DB, customerId(c), parse(id('address id'), c.req.param('id'))),
    }),
  );

  // --------------------------------------------------------------------- rider
  app.post('/api/riders/:id/availability', authenticate, authorize('rider'), async (c) => {
    const rid = parse(id('rider id'), c.req.param('id'));
    assertSelf(c.get('auth'), 'rider', rid);
    const body = parse(z.object({ online: z.literal(false) }), await jsonBody(c));
    void body; // going online is a location ping (POST /api/riders/:id/location)
    return c.json({ rider_id: rid, ...unwrap(await coordinator(c.env).goOffline(rid)) });
  });

  // ---------------------------------------------------------------- restaurant
  const restaurantId = (c: { get: (k: 'auth') => { actorId?: string } }) => c.get('auth').actorId!;
  app.get('/api/partner/menu', authenticate, authorize('restaurant'), async (c) =>
    c.json(await partnerService.menu(c.env.DB, cfg(c), restaurantId(c))),
  );
  app.post('/api/partner/menu', authenticate, authorize('restaurant'), async (c) => {
    const input = parse(MenuItemCreateSchema, await jsonBody(c));
    return c.json(await partnerService.createItem(c.env.DB, restaurantId(c), input), 201);
  });
  app.post('/api/partner/menu/:itemId', authenticate, authorize('restaurant'), async (c) => {
    const input = parse(MenuItemUpdateSchema, await jsonBody(c));
    return c.json(
      await partnerService.updateItem(
        c.env.DB,
        restaurantId(c),
        parse(id('menu item id'), c.req.param('itemId')),
        input,
      ),
    );
  });
  app.post('/api/partner/settings', authenticate, authorize('restaurant'), async (c) => {
    const input = parse(RestaurantSettingsSchema, await jsonBody(c));
    return c.json(await partnerService.settings(c.env.DB, restaurantId(c), input));
  });
  app.get('/api/partner/stats', authenticate, authorize('restaurant'), async (c) =>
    c.json(await partnerService.stats(c.env.DB, restaurantId(c))),
  );

  // --------------------------------------------------------------------- admin
  app.get('/api/admin/overview', authenticate, authorize('admin'), async (c) =>
    c.json(await adminService.overview(c.env.DB, cfg(c))),
  );
  app.get('/api/admin/customers', authenticate, authorize('admin'), async (c) =>
    c.json({ customers: await adminService.customers(c.env.DB, parse(limitQuery, c.req.query()).limit) }),
  );
  app.get('/api/admin/riders', authenticate, authorize('admin'), async (c) =>
    c.json({ riders: await adminService.riders(c.env.DB, cfg(c), parse(limitQuery, c.req.query()).limit) }),
  );
  app.get('/api/admin/restaurants', authenticate, authorize('admin'), async (c) =>
    c.json({ restaurants: await adminService.restaurants(c.env.DB, parse(limitQuery, c.req.query()).limit) }),
  );
  app.post('/api/admin/restaurants/:id', authenticate, authorize('admin'), async (c) => {
    const body = parse(z.object({ is_open: z.boolean() }), await jsonBody(c));
    return c.json(
      await adminService.setRestaurantOpen(c.env.DB, parse(id('restaurant id'), c.req.param('id')), body.is_open),
    );
  });
  app.get('/api/admin/payments', authenticate, authorize('admin'), async (c) =>
    c.json({ payments: await adminService.payments(c.env.DB, parse(limitQuery, c.req.query()).limit) }),
  );
  app.post('/api/admin/catalog/seed', authenticate, authorize('admin'), async (c) => {
    const city = c.req.query('city');
    if (city !== undefined && !cityBySlug.has(city)) {
      throw AppError.unprocessable(`Unknown city "${city}"`, 'UNKNOWN_CITY', { cities: [...cityBySlug.keys()] });
    }
    return c.json(await seedCatalog(c.env.DB, cfg(c), { city }));
  });
}
