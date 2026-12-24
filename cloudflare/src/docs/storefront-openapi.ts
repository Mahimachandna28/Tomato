// OpenAPI paths served only by the Cloudflare Worker: the TOMATO storefront,
// Razorpay test-mode payments and the partner / rider / admin dashboards.
// Merged into /openapi.json by docs.ts; the shared Node spec is unchanged.

const bearer = [{ bearerAuth: [] }];
const oauthProvider = {
  name: 'provider',
  in: 'path',
  required: true,
  schema: { type: 'string', enum: ['google'] },
};
const json = (description: string) => ({
  description,
  content: { 'application/json': { schema: { type: 'object' } } },
});
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});
const errors = {
  '400': err('Validation error or bad signature'),
  '401': err('Missing or invalid token'),
  '403': err('Wrong role or not your resource'),
  '404': err('Not found'),
  '409': err('Conflict with current state (e.g. PRICE_CHANGED, ALREADY_PAID)'),
  '422': err('Business rule refused (e.g. COUPON_INVALID, OUT_OF_DELIVERY_AREA)'),
};
const body = (schema: Record<string, unknown>) => ({ required: true, content: { 'application/json': { schema } } });
const pathId = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
const limit = { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } };
const latLng = [
  { name: 'lat', in: 'query', schema: { type: 'number' }, description: 'Delivery point latitude' },
  { name: 'lng', in: 'query', schema: { type: 'number' }, description: 'Delivery point longitude' },
];
const cartLine = {
  type: 'object',
  required: ['menu_item_id', 'quantity'],
  properties: {
    menu_item_id: { type: 'string', format: 'uuid' },
    quantity: { type: 'integer', minimum: 1, maximum: 20 },
    options: {
      type: 'object',
      additionalProperties: { type: 'array', items: { type: 'string' } },
      example: { size: ['medium'] },
    },
  },
};
const quote = {
  type: 'object',
  required: ['restaurant_id', 'items'],
  properties: {
    restaurant_id: { type: 'string', format: 'uuid' },
    items: { type: 'array', minItems: 1, maxItems: 30, items: cartLine },
    coupon: { type: 'string', nullable: true, example: 'TOMATO50' },
  },
};
const address = {
  type: 'object',
  required: ['address', 'lat', 'lng'],
  properties: {
    label: { type: 'string', default: 'Home' },
    address: { type: 'string', minLength: 5 },
    lat: { type: 'number' },
    lng: { type: 'number' },
  },
};

export const storefrontPaths = {
  '/api/catalog': {
    get: {
      tags: ['Storefront'],
      summary: 'Restaurants, menus, categories and coupons (demo data) for a delivery point',
      description:
        'With lat/lng: only active restaurants whose own delivery radius (delivery_radius_km) covers the point, open ones first, then nearest, then best rated, plus their menu items. `location` summarises the point; when nothing delivers there, `location.nearest_city` names the closest city with demo restaurants. Without lat/lng: every active restaurant (no distance filter).',
      parameters: latLng,
      responses: { '200': json('Catalogue with distance, delivery time and serviceability per restaurant') },
    },
  },
  '/api/catalog/restaurants/{slug}': {
    get: {
      tags: ['Storefront'],
      summary: 'One restaurant and its full menu',
      parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }, ...latLng],
      responses: { '200': json('Restaurant and menu items with customisation options'), '404': errors['404'] },
    },
  },
  '/api/search': {
    get: {
      tags: ['Storefront'],
      summary: 'Search dishes, restaurants and cuisines that deliver to a point',
      description:
        'Case-insensitive; matches word prefixes, parts of words and small typos. Only restaurants that can take an order for the point right now (active, open, point inside their own delivery radius) and their dishes are searched: the same rule as GET /api/catalog and checkout. Returns dishes (with restaurant, price, veg flag and a small thumbnail URL), restaurants and categories.',
      parameters: [
        { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 80 } },
        { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
        { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, maximum: 30, default: 12 },
        },
      ],
      responses: { '200': json('{query, location, dishes, restaurants, categories, total}'), '400': errors['400'] },
    },
  },
  '/api/checkout/quote': {
    post: {
      tags: ['Storefront'],
      summary: 'Server-side price of a cart: subtotal, delivery fee, coupon, GST 5% and total (INR)',
      security: bearer,
      requestBody: body(quote),
      responses: { '200': json('Authoritative quote'), ...errors },
    },
  },
  '/api/checkout/orders': {
    post: {
      tags: ['Storefront'],
      summary: 'Start checkout from a cart; prices are recomputed on the server',
      description:
        'Payment-first: creates a checkout with status AWAITING_PAYMENT, not an order. The order (same id, status PLACED) is created only after the payment is verified server-side (Razorpay signature + payment lookup, or a signed Razorpay webhook). Returns 409 PRICE_CHANGED (with the new quote) when expected_total differs. Idempotent per Idempotency-Key.',
      security: bearer,
      parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } }],
      requestBody: body({
        allOf: [
          quote,
          {
            type: 'object',
            required: ['address', 'contact'],
            properties: {
              address,
              contact: {
                type: 'object',
                required: ['name', 'phone'],
                properties: { name: { type: 'string' }, phone: { type: 'string', example: '9876543210' } },
              },
              notes: { type: 'string' },
              expected_total: { type: 'integer' },
            },
          },
        ],
      }),
      responses: { '201': json('{ order, quote }'), ...errors },
    },
  },
  '/api/orders/{id}/details': {
    get: {
      tags: ['Storefront'],
      summary: 'Bill breakdown, restaurant, rider and delivery contact for an order',
      security: bearer,
      parameters: [pathId('id')],
      responses: { '200': json('Order details'), ...errors },
    },
  },
  '/api/auth/oauth/providers': {
    get: {
      tags: ['Auth'],
      summary: 'Social sign-in providers and whether each is configured',
      responses: { '200': json('{ providers: [{ id: "google", name, enabled }] }') },
    },
  },
  '/api/auth/oauth/{provider}/start': {
    get: {
      tags: ['Auth'],
      summary:
        'Browser navigation: redirects (302) to Google sign-in (OpenID Connect, PKCE, state and nonce in a signed HttpOnly cookie). Optional `next` is a same-site path to return to.',
      parameters: [oauthProvider, { name: 'next', in: 'query', schema: { type: 'string' } }],
      responses: { '302': { description: 'Redirect to the provider, or to /login?oauth_error=CODE' } },
    },
  },
  '/api/auth/oauth/{provider}/callback': {
    get: {
      tags: ['Auth'],
      summary:
        'Provider redirect target. New social accounts become customers; an existing customer is linked only for a provider-verified email; restaurant, rider and admin accounts are never signed in this way. Redirects to /auth/callback#token=…&next=… or /login?oauth_error=CODE.',
      parameters: [
        oauthProvider,
        { name: 'code', in: 'query', schema: { type: 'string' } },
        { name: 'state', in: 'query', schema: { type: 'string' } },
      ],
      responses: { '302': { description: 'Redirect back to the web app' } },
    },
  },
  '/api/payments/razorpay/config': {
    get: {
      tags: ['Payments'],
      summary:
        'Whether Razorpay Checkout is configured (test mode only unless live is approved); returns the public key id only',
      responses: { '200': json('{ provider, enabled, mode, key_id, reason }') },
    },
  },
  '/api/payments/razorpay/order': {
    post: {
      tags: ['Payments'],
      summary: 'Create (or reuse) a Razorpay order for an unpaid TOMATO order',
      security: bearer,
      requestBody: body({
        type: 'object',
        required: ['order_id'],
        properties: { order_id: { type: 'string', format: 'uuid' } },
      }),
      responses: { '200': json('Razorpay order for Checkout'), '502': err('Razorpay API unavailable'), ...errors },
    },
  },
  '/api/payments/razorpay/verify': {
    post: {
      tags: ['Payments'],
      summary: 'Verify the Checkout signature (HMAC-SHA256) on the server and record the payment',
      security: bearer,
      requestBody: body({
        type: 'object',
        required: ['order_id', 'razorpay_order_id', 'razorpay_payment_id', 'razorpay_signature'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          razorpay_order_id: { type: 'string' },
          razorpay_payment_id: { type: 'string' },
          razorpay_signature: { type: 'string' },
        },
      }),
      responses: { '200': json('{ verified, payment_status, order_status }'), ...errors },
    },
  },
  '/api/payments/razorpay/failure': {
    post: {
      tags: ['Payments'],
      summary: 'Record a failed or cancelled Checkout attempt (no money moved); the customer may retry',
      security: bearer,
      requestBody: body({
        type: 'object',
        required: ['order_id', 'razorpay_order_id', 'reason'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          razorpay_order_id: { type: 'string' },
          reason: { type: 'string', enum: ['failed', 'cancelled'] },
          description: { type: 'string' },
        },
      }),
      responses: { '200': json('{ recorded, payment_status, retry_allowed }'), ...errors },
    },
  },
  '/api/payments/razorpay/webhook': {
    post: {
      tags: ['Payments'],
      summary: 'Razorpay webhook (payment.captured, order.paid, payment.failed), verified with X-Razorpay-Signature',
      description: 'Separate from the challenge webhook /api/payments/webhook, which is unchanged.',
      parameters: [{ name: 'X-Razorpay-Signature', in: 'header', required: true, schema: { type: 'string' } }],
      responses: { '200': json('Processed or ignored'), '400': errors['400'] },
    },
  },
  '/api/me/profile': {
    get: {
      tags: ['Customer'],
      summary: 'Signed-in user profile',
      security: bearer,
      responses: { '200': json('Profile'), '401': errors['401'] },
    },
    post: {
      tags: ['Customer'],
      summary: 'Update name and phone',
      security: bearer,
      requestBody: body({ type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' } } }),
      responses: { '200': json('Profile'), ...errors },
    },
  },
  '/api/checkout/sessions': {
    get: {
      tags: ['Storefront'],
      summary: "The customer's unpaid checkouts (last 7 days)",
      description: 'Checkouts awaiting payment. They are not orders: no restaurant, rider or dispatch sees them.',
      security: bearer,
      responses: { '200': json('{ checkouts: [order-shaped, status AWAITING_PAYMENT] }'), ...errors },
    },
  },
  '/api/checkout/sessions/{id}': {
    get: {
      tags: ['Storefront'],
      summary: 'An unpaid (or abandoned) checkout',
      description:
        'Owner customer or admin. Once paid, checkout.status is PLACED and the order is served by GET /api/orders/{id} (same id).',
      security: bearer,
      parameters: [pathId('id')],
      responses: { '200': json('{ order, details, checkout }'), ...errors },
    },
  },
  '/api/checkout/sessions/{id}/cancel': {
    post: {
      tags: ['Storefront'],
      summary: 'Abandon an unpaid checkout',
      description: 'A payment that still arrives afterwards does not place an order; it is flagged for refund.',
      security: bearer,
      parameters: [pathId('id')],
      requestBody: {
        content: { 'application/json': { schema: { type: 'object', properties: { reason: { type: 'string' } } } } },
      },
      responses: { '200': json('{ order, details, checkout }'), ...errors },
    },
  },
  '/api/geocode': {
    post: {
      tags: ['Storefront'],
      summary: 'Locate a manually entered delivery address',
      description:
        'Looks up the street, city and PIN code on OpenStreetMap (Nominatim, India only; © OpenStreetMap contributors). Public, rate limited to 20 per minute per IP. Returns coordinates and a precision (street, locality or postcode). Never substitutes a location: 422 ADDRESS_NOT_FOUND when nothing matching the PIN code is found, 503 GEOCODER_UNAVAILABLE when the lookup service is down.',
      requestBody: body({
        type: 'object',
        required: ['house', 'street', 'city', 'pin'],
        properties: {
          house: { type: 'string', description: 'House, flat or building number' },
          street: { type: 'string', description: 'Street, area or locality' },
          landmark: { type: 'string' },
          city: { type: 'string' },
          pin: { type: 'string', pattern: '^[1-9][0-9]{5}$', description: 'Indian 6-digit PIN code' },
        },
      }),
      responses: { '200': json('{ lat, lng, precision, matched, address, attribution }'), ...errors },
    },
  },
  '/api/me/addresses': {
    get: {
      tags: ['Customer'],
      summary: 'Saved delivery addresses',
      security: bearer,
      responses: { '200': json('{ addresses }'), ...errors },
    },
    post: {
      tags: ['Customer'],
      summary: 'Save an address (max 10)',
      security: bearer,
      requestBody: body(address),
      responses: { '201': json('Address'), ...errors },
    },
  },
  '/api/me/addresses/{id}/default': {
    post: {
      tags: ['Customer'],
      summary: 'Make an address the default',
      security: bearer,
      parameters: [pathId('id')],
      responses: { '200': json('Address'), ...errors },
    },
  },
  '/api/me/addresses/{id}/delete': {
    post: {
      tags: ['Customer'],
      summary: 'Delete a saved address',
      security: bearer,
      parameters: [pathId('id')],
      responses: { '200': json('{ deleted }'), ...errors },
    },
  },
  '/api/riders/{id}/availability': {
    post: {
      tags: ['Riders'],
      summary: 'Go offline: pending offers are released and those orders re-dispatched (a location ping sets ONLINE)',
      security: bearer,
      parameters: [pathId('id')],
      requestBody: body({
        type: 'object',
        required: ['online'],
        properties: { online: { type: 'boolean', enum: [false] } },
      }),
      responses: { '200': json('{ status, offers_cancelled }'), ...errors },
    },
  },
  '/api/partner/menu': {
    get: {
      tags: ['Restaurant partner'],
      summary: 'Own restaurant and menu',
      security: bearer,
      responses: { '200': json('Menu'), ...errors },
    },
    post: {
      tags: ['Restaurant partner'],
      summary: 'Add a menu item',
      security: bearer,
      requestBody: body({
        type: 'object',
        required: ['name', 'section', 'category', 'price', 'is_veg', 'image'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          section: { type: 'string' },
          category: { type: 'string' },
          price: { type: 'integer', minimum: 1 },
          is_veg: { type: 'boolean' },
          image: { type: 'string', description: 'Catalogue photo key' },
        },
      }),
      responses: { '201': json('Menu item'), ...errors },
    },
  },
  '/api/partner/menu/{itemId}': {
    post: {
      tags: ['Restaurant partner'],
      summary: 'Edit an own menu item (name, description, price, availability, bestseller)',
      security: bearer,
      parameters: [pathId('itemId')],
      requestBody: body({
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          price: { type: 'integer' },
          is_available: { type: 'boolean' },
          bestseller: { type: 'boolean' },
        },
      }),
      responses: { '200': json('Menu item'), ...errors },
    },
  },
  '/api/partner/settings': {
    post: {
      tags: ['Restaurant partner'],
      summary: 'Open/close for orders and set preparation time',
      security: bearer,
      requestBody: body({
        type: 'object',
        properties: { is_open: { type: 'boolean' }, prep_minutes: { type: 'integer', minimum: 5, maximum: 90 } },
      }),
      responses: { '200': json('Restaurant'), ...errors },
    },
  },
  '/api/partner/stats': {
    get: {
      tags: ['Restaurant partner'],
      summary: 'Orders, revenue, prep time and top dishes',
      security: bearer,
      responses: { '200': json('Statistics'), ...errors },
    },
  },
  '/api/admin/overview': {
    get: {
      tags: ['Admin'],
      summary: 'Users, orders, revenue, payments, riders and delivery performance',
      security: bearer,
      responses: { '200': json('Overview'), ...errors },
    },
  },
  '/api/admin/customers': {
    get: {
      tags: ['Admin'],
      summary: 'Customers with order count and spend',
      security: bearer,
      parameters: [limit],
      responses: { '200': json('{ customers }'), ...errors },
    },
  },
  '/api/admin/riders': {
    get: {
      tags: ['Admin'],
      summary: 'Riders with status, load and deliveries',
      security: bearer,
      parameters: [limit],
      responses: { '200': json('{ riders }'), ...errors },
    },
  },
  '/api/admin/restaurants': {
    get: {
      tags: ['Admin'],
      summary: 'Restaurants with orders and revenue',
      security: bearer,
      parameters: [limit],
      responses: { '200': json('{ restaurants }'), ...errors },
    },
  },
  '/api/admin/restaurants/{id}': {
    post: {
      tags: ['Admin'],
      summary: 'Open or close a restaurant',
      security: bearer,
      parameters: [pathId('id')],
      requestBody: body({ type: 'object', required: ['is_open'], properties: { is_open: { type: 'boolean' } } }),
      responses: { '200': json('{ id, is_open }'), ...errors },
    },
  },
  '/api/admin/payments': {
    get: {
      tags: ['Admin'],
      summary: 'Recent payments with order and Razorpay attempt status',
      security: bearer,
      parameters: [limit],
      responses: { '200': json('{ payments }'), ...errors },
    },
  },
  '/api/admin/catalog/seed': {
    post: {
      tags: ['Admin'],
      summary: 'Seed the demo catalogue (idempotent; never overwrites menu edits)',
      description:
        'Upserts the demo restaurants (12 in central Delhi plus the India-wide set in 20 cities) with stable ids and slugs. Running it again creates nothing new. Partner-owned fields (menu prices, availability, open/closed, prep time) and customer, order, payment and rider data are never changed. `city` limits the run to one city slug.',
      security: bearer,
      parameters: [{ name: 'city', in: 'query', required: false, schema: { type: 'string', example: 'mumbai' } }],
      responses: {
        '200': json('{ restaurants, menu_items, cities, accounts_created, profiles_created, items_created }'),
        ...errors,
      },
    },
  },
} as const;
