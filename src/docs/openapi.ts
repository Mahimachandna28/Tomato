/**
 * OpenAPI 3.0 description of the Tomato Live API, served at /openapi.json and
 * rendered by Swagger UI at /docs. Kept beside the code and checked by tests
 * (every mounted route must be documented).
 */
const uuid = { type: 'string', format: 'uuid' } as const;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown, example?: unknown) => ({
  'application/json': { schema, ...(example !== undefined ? { example } : {}) },
});
const err = (description: string, code: string, message: string) => ({
  description,
  content: json(ref('Error'), { success: false, error: { code, message } }),
});
const bearer = [{ bearerAuth: [] }];
const idParam = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: uuid,
});

const E = {
  400: err('Validation error', 'VALIDATION_ERROR', 'latitude must be between -90 and 90'),
  401: err('Missing or invalid token', 'UNAUTHORIZED', 'Authentication required'),
  403: err(
    'Authenticated but not allowed (role or ownership)',
    'FORBIDDEN_OWNERSHIP',
    'You do not have access to this order',
  ),
  404: err('Not found', 'ORDER_NOT_FOUND', 'Order not found'),
  429: err('Rate limit exceeded (see Retry-After)', 'RATE_LIMITED', 'Rate limit exceeded for auth; retry later'),
};

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Food delivery dispatch and real-time tracking backend.\n\n' +
      'All errors use `{"success": false, "error": {"code", "message"}}`. Authenticate with ' +
      '`Authorization: Bearer <JWT>` (from /api/auth/login, /api/auth/register or /api/eval/actors).\n\n' +
      'Order lifecycle: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (or `CANCELLED`). ' +
      'Payment must succeed (signed webhook) before a restaurant can accept.',
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Health' },
    { name: 'Auth' },
    { name: 'Orders' },
    { name: 'Tracking' },
    { name: 'Payments' },
    { name: 'Restaurants' },
    { name: 'Riders' },
    { name: 'Offers' },
    { name: 'Support' },
    { name: 'Evaluation' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      evalKey: { type: 'apiKey', in: 'header', name: 'X-Eval-Key' },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['success', 'error'],
        properties: {
          success: { type: 'boolean', enum: [false] },
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'INVALID_STATUS_TRANSITION' },
              message: { type: 'string' },
              details: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 28.6139 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.209 },
        },
      },
      OrderStatus: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
      AuthResponse: {
        type: 'object',
        properties: {
          token: { type: 'string' },
          token_type: { type: 'string', example: 'Bearer' },
          expires_in: { type: 'string', example: '1h' },
          user: ref('User'),
        },
      },
      User: {
        type: 'object',
        properties: {
          id: uuid,
          email: { type: 'string' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
          actor_id: { ...uuid, nullable: true, description: 'customer/restaurant/rider id' },
        },
      },
      CreateOrder: {
        type: 'object',
        required: ['restaurant_id'],
        description: 'Provide `items` (with unit_price) or `total`. `delivery` defaults to the customer location.',
        properties: {
          restaurant_id: uuid,
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                unit_price: { type: 'integer', minimum: 0 },
                quantity: { type: 'integer', minimum: 1, default: 1 },
              },
            },
          },
          total: { type: 'integer', minimum: 1, description: 'Integer currency units' },
          delivery: {
            allOf: [ref('LatLng'), { type: 'object', properties: { address: { type: 'string' } } }],
          },
          notes: { type: 'string', maxLength: 500 },
        },
        example: {
          restaurant_id: '7d3c1b8e-4c1e-4d7a-9a51-2f0f4d8a9c11',
          total: 450,
          delivery: { lat: 28.62, lng: 77.21 },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: uuid,
          status: ref('OrderStatus'),
          total: { type: 'integer' },
          currency: { type: 'string', example: 'INR' },
          customer_id: uuid,
          restaurant_id: uuid,
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
          dispatch_status: {
            type: 'string',
            enum: ['NOT_STARTED', 'SEARCHING', 'OFFERED', 'NO_RIDER', 'ASSIGNED', 'CLOSED'],
          },
          rider_id: { ...uuid, nullable: true },
          batch_id: { ...uuid, nullable: true },
          items: { type: 'array', items: { type: 'object' } },
          delivery: { type: 'object' },
          timestamps: { type: 'object', additionalProperties: { type: 'string', format: 'date-time', nullable: true } },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      Eta: {
        type: 'object',
        properties: {
          eta_seconds: { type: 'integer', nullable: true },
          eta_at: { type: 'string', format: 'date-time', nullable: true },
          remaining_km: { type: 'number', nullable: true },
          stage: {
            type: 'string',
            enum: [
              'awaiting_acceptance',
              'preparing',
              'awaiting_rider',
              'rider_to_restaurant',
              'rider_to_customer',
              'delivered',
              'cancelled',
            ],
          },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          components: { type: 'object', additionalProperties: { type: 'integer' } },
          disclaimer: { type: 'string' },
        },
      },
      Offer: {
        type: 'object',
        required: ['offer_id', 'order_id'],
        properties: {
          offer_id: uuid,
          order_id: uuid,
          status: { type: 'string', enum: ['PENDING'] },
          expires_at: { type: 'string', format: 'date-time' },
          expires_in_ms: { type: 'integer' },
          distance_km: { type: 'number', nullable: true },
          total: { type: 'integer' },
          batch_with_order_id: { ...uuid, nullable: true },
          pickup: { type: 'object' },
          dropoff: ref('LatLng'),
        },
      },
      DelayClassification: {
        type: 'object',
        properties: {
          id: uuid,
          is_late: { type: 'boolean' },
          minutes_late: { type: 'number' },
          elapsed_minutes: { type: 'number' },
          sla_minutes: { type: 'integer' },
          primary_reason: {
            type: 'string',
            enum: [
              'PAYMENT_PENDING',
              'RESTAURANT_ACCEPTANCE_DELAY',
              'KITCHEN_PREP_DELAY',
              'RIDER_ASSIGNMENT_DELAY',
              'RIDER_PICKUP_DELAY',
              'DELIVERY_TRANSIT_DELAY',
              'RIDER_SIGNAL_LOST',
              'ORDER_CANCELLED',
              'NO_DELAY',
            ],
          },
          reasons: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: { tags: ['Health'], summary: 'Liveness', responses: { 200: { description: 'Process is up' } } },
    },
    '/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness (PostgreSQL + Redis)',
        responses: { 200: { description: 'Dependencies reachable' }, 503: { description: 'A dependency is down' } },
      },
    },
    '/metrics': {
      get: {
        tags: ['Health'],
        summary: 'Prometheus metrics',
        responses: { 200: { description: 'text/plain metrics' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant or rider (admins cannot self-register)',
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['role', 'email', 'password', 'name'],
              properties: {
                role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                email: { type: 'string', format: 'email' },
                password: { type: 'string', minLength: 8 },
                name: { type: 'string' },
                lat: { type: 'number', description: 'restaurant: required; customer: default delivery point' },
                lng: { type: 'number' },
                capacity: { type: 'integer', minimum: 1, maximum: 5, description: 'rider only' },
                prep_minutes: { type: 'integer', description: 'restaurant only' },
              },
            },
            {
              role: 'customer',
              email: 'asha@example.com',
              password: 'Password123!',
              name: 'Asha',
              lat: 28.62,
              lng: 77.21,
            },
          ),
        },
        responses: {
          201: { description: 'Registered', content: json(ref('AuthResponse')) },
          400: E[400],
          409: err('Email already registered', 'EMAIL_TAKEN', 'Email is already registered'),
          429: E[429],
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Log in and receive a JWT',
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['email', 'password'],
              properties: { email: { type: 'string' }, password: { type: 'string' } },
            },
            { email: 'customer1@tomato.local', password: 'Password123!' },
          ),
        },
        responses: {
          200: { description: 'Logged in', content: json(ref('AuthResponse')) },
          401: err('Wrong credentials', 'INVALID_CREDENTIALS', 'Invalid email or password'),
          429: E[429],
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        security: bearer,
        summary: 'Current user',
        responses: {
          200: { description: 'User', content: json({ type: 'object', properties: { user: ref('User') } }) },
          401: E[401],
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        security: bearer,
        summary: 'Place an order (customer). Idempotent when an Idempotency-Key is sent.',
        description:
          'Idempotency-Key is optional. With a key, the same key and body replays the original order (201, `Idempotent-Replayed: true`); ' +
          'the same key with a different body is rejected (422 IDEMPOTENCY_KEY_REUSED), and concurrent duplicates create one order. ' +
          'Without a key, every request creates a new order.',
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 255 } },
        ],
        requestBody: { required: true, content: json(ref('CreateOrder')) },
        responses: {
          201: { description: 'Created (or replayed)', content: json(ref('Order')) },
          400: err(
            'Validation error or invalid key',
            'IDEMPOTENCY_KEY_INVALID',
            'Idempotency-Key must be 1-255 visible ASCII characters',
          ),
          401: E[401],
          403: E[403],
          404: err('Restaurant not found', 'RESTAURANT_NOT_FOUND', 'Restaurant not found'),
          422: err(
            'Key reused with a different body',
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was used with a different request',
          ),
          429: E[429],
        },
      },
      get: {
        tags: ['Orders'],
        security: bearer,
        summary: 'List orders visible to the caller',
        parameters: [
          { name: 'status', in: 'query', schema: ref('OrderStatus') },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
        ],
        responses: {
          200: {
            description: 'Orders',
            content: json({ type: 'object', properties: { orders: { type: 'array', items: ref('Order') } } }),
          },
          401: E[401],
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        security: bearer,
        summary: 'Get an order (owner customer, its restaurant, its rider, or admin)',
        parameters: [idParam('id', 'Order id')],
        responses: {
          200: { description: 'Order', content: json(ref('Order')) },
          401: E[401],
          403: E[403],
          404: E[404],
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        security: bearer,
        summary: 'Transition order status',
        description:
          'Restaurant: ACCEPTED (requires successful payment), READY, PICKED_UP. Rider: PICKED_UP, DELIVERED (assigned rider only). ' +
          'Cancellation: customer while PLACED; restaurant while PLACED/ACCEPTED; admin until PICKED_UP. ' +
          'Repeating the current status is a no-op 200.',
        parameters: [idParam('id', 'Order id')],
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['status'],
              properties: { status: ref('OrderStatus'), reason: { type: 'string' } },
            },
            { status: 'ACCEPTED' },
          ),
        },
        responses: {
          200: { description: 'Updated order', content: json(ref('Order')) },
          400: E[400],
          401: E[401],
          403: E[403],
          404: E[404],
          409: {
            description: 'Illegal transition, payment not yet succeeded, or cancellation not allowed',
            content: {
              'application/json': {
                schema: ref('Error'),
                examples: {
                  transition: {
                    value: {
                      success: false,
                      error: {
                        code: 'INVALID_STATUS_TRANSITION',
                        message: 'Illegal status transition PLACED -> READY',
                      },
                    },
                  },
                  payment: {
                    value: {
                      success: false,
                      error: {
                        code: 'PAYMENT_REQUIRED',
                        message: 'Payment must succeed before the order can be accepted',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/orders/{id}/eta': {
      get: {
        tags: ['Tracking'],
        security: bearer,
        summary: 'Current ETA estimate',
        parameters: [idParam('id', 'Order id')],
        responses: { 200: { description: 'ETA', content: json(ref('Eta')) }, 401: E[401], 403: E[403], 404: E[404] },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'Auth: `Authorization: Bearer` header or `?access_token=` (EventSource cannot set headers).\n\n' +
          'Events: `snapshot`, `status`, `payment`, `dispatch`, `rider_assigned`, `location`, `eta`, `delivered`, `end`, ' +
          'plus `: ping` heartbeat comments. Order-history events carry an `id:`; reconnect with `Last-Event-ID` to replay ' +
          'only what was missed. Rider location is never sent after delivery; the stream ends for terminal orders.',
        parameters: [
          idParam('id', 'Order id'),
          { name: 'access_token', in: 'query', schema: { type: 'string' } },
          { name: 'Last-Event-ID', in: 'header', schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'text/event-stream', content: { 'text/event-stream': { schema: { type: 'string' } } } },
          204: { description: 'Terminal order and nothing newer than Last-Event-ID' },
          401: E[401],
          403: E[403],
          404: E[404],
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment provider webhook',
        description:
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")>`; ' +
          'timestamps older than 5 minutes are rejected. Each event id is applied exactly once.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['id', 'type', 'data'],
              properties: {
                id: { type: 'string' },
                type: { type: 'string', enum: ['payment.succeeded'] },
                data: {
                  type: 'object',
                  required: ['order_id', 'amount'],
                  properties: { order_id: uuid, amount: { type: 'integer' } },
                },
              },
            },
            {
              id: 'evt_123',
              type: 'payment.succeeded',
              data: { order_id: '7d3c1b8e-4c1e-4d7a-9a51-2f0f4d8a9c11', amount: 450 },
            },
          ),
        },
        responses: {
          200: {
            description: 'Processed or ignored (already paid)',
            content: json(
              { type: 'object' },
              { received: true, event_id: 'evt_123', status: 'processed', payment_status: 'SUCCEEDED' },
            ),
          },
          400: E[400],
          401: err(
            'Missing, malformed, stale or wrong signature',
            'INVALID_SIGNATURE',
            'Signature verification failed',
          ),
          404: E[404],
          409: err('Event already processed', 'DUPLICATE_EVENT', 'Event evt_123 has already been received'),
          422: err(
            'Amount differs from order total',
            'AMOUNT_MISMATCH',
            'Payment amount does not match the order total',
          ),
        },
      },
    },
    '/api/riders/nearby': {
      get: {
        tags: ['Riders'],
        security: bearer,
        summary: 'Online riders near a point (admin)',
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'radius_km', in: 'query', schema: { type: 'number', default: 5 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: {
          200: {
            description:
              'Riders, nearest first. The Cloudflare deployment adds is_eval: true to evaluator test riders.',
          },
          401: E[401],
          403: E[403],
        },
      },
    },
    '/api/riders/{id}': {
      get: {
        tags: ['Riders'],
        security: bearer,
        summary: 'Rider profile, capacity and last location (self or admin)',
        parameters: [idParam('id', 'Rider id')],
        responses: { 200: { description: 'Rider' }, 401: E[401], 403: E[403], 404: E[404] },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        security: bearer,
        summary: 'GPS ping (rider self). Stored in Redis GEO; silent > 60 s = offline.',
        parameters: [idParam('id', 'Rider id')],
        requestBody: {
          required: true,
          content: json(
            {
              allOf: [
                ref('LatLng'),
                { type: 'object', properties: { heading: { type: 'number' }, speed: { type: 'number' } } },
              ],
            },
            { lat: 28.6139, lng: 77.209 },
          ),
        },
        responses: {
          200: {
            description: 'Recorded',
            content: json(
              { type: 'object' },
              { rider_id: '…', lat: 28.6139, lng: 77.209, online: true, recorded_at: '2026-01-01T12:00:00.000Z' },
            ),
          },
          400: E[400],
          401: E[401],
          403: E[403],
          429: E[429],
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Offers'],
        security: bearer,
        summary: 'Live (pending, unexpired) offers for the rider',
        parameters: [idParam('id', 'Rider id')],
        responses: {
          200: {
            description: 'Offers',
            content: json(
              { type: 'object', properties: { offers: { type: 'array', items: ref('Offer') } } },
              { offers: [{ offer_id: '…', order_id: '…' }] },
            ),
          },
          401: E[401],
          403: E[403],
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Offers'],
        security: bearer,
        summary: 'Accept an offer (atomic; exactly one rider wins an order)',
        description: 'Re-accepting an accepted offer returns 200. Offers are 30 s; the database clock decides expiry.',
        parameters: [idParam('id', 'Rider id'), idParam('offerId', 'Offer id')],
        responses: {
          200: {
            description: 'Accepted',
            content: json({ type: 'object' }, { offer_id: '…', order_id: '…', status: 'ACCEPTED', rider_id: '…' }),
          },
          401: E[401],
          403: E[403],
          404: err('Unknown offer or not this rider', 'OFFER_NOT_FOUND', 'Offer not found'),
          409: err(
            'Order taken / rider full / offer not pending',
            'ORDER_ALREADY_ASSIGNED',
            'Order is already assigned to another rider',
          ),
          410: err('Offer expired (database clock)', 'OFFER_EXPIRED', 'Offer expired before it was accepted'),
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Offers'],
        security: bearer,
        summary: 'Reject an offer; the order is re-dispatched to the next rider',
        parameters: [idParam('id', 'Rider id'), idParam('offerId', 'Offer id')],
        requestBody: { content: json({ type: 'object', properties: { reason: { type: 'string' } } }) },
        responses: {
          200: { description: 'Rejected' },
          401: E[401],
          403: E[403],
          404: E[404],
          409: err('Not pending', 'OFFER_NOT_PENDING', 'Offer is not pending'),
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        security: bearer,
        summary: 'Grounded AI support answer about an order',
        description:
          'The assistant may only use backend tools (getCustomerOrder, getLatestRiderLocation, getOrderTimeline, classifyDelay) ' +
          'scoped to the caller and this order. Ungrounded model answers, provider errors or AI_PROVIDER=none produce a ' +
          'deterministic answer built from the same tools (`mode: "fallback"`). Delay classifications are stored.',
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['question'],
              properties: { question: { type: 'string', maxLength: 1000 }, order_id: uuid },
            },
            { order_id: '7d3c1b8e-4c1e-4d7a-9a51-2f0f4d8a9c11', question: 'Why is my order late?' },
          ),
        },
        responses: {
          200: {
            description: 'Answer',
            content: json({
              type: 'object',
              properties: {
                order_id: uuid,
                answer: { type: 'string' },
                mode: { type: 'string', enum: ['ai', 'fallback'] },
                provider: { type: 'string', nullable: true },
                model: { type: 'string', nullable: true },
                grounded: { type: 'boolean' },
                fallback_reason: { type: 'string' },
                tools_used: { type: 'array', items: { type: 'object' } },
                delay_classification: { allOf: [ref('DelayClassification')], nullable: true },
              },
            }),
          },
          400: E[400],
          401: E[401],
          403: E[403],
          404: E[404],
          429: E[429],
        },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        security: bearer,
        summary: 'Restaurant directory (any signed-in user)',
        responses: {
          200: {
            description: 'Restaurants, open ones first',
            content: json({
              type: 'object',
              properties: {
                restaurants: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: uuid,
                      name: { type: 'string' },
                      address: { type: 'string', nullable: true },
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                      prep_minutes: { type: 'integer' },
                      is_open: { type: 'boolean' },
                    },
                  },
                },
              },
            }),
          },
          401: E[401],
        },
      },
    },
    '/api/support/delays': {
      get: {
        tags: ['Support'],
        security: bearer,
        summary: 'Stored delay classifications (admin)',
        parameters: [
          { name: 'reason', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } },
        ],
        responses: { 200: { description: 'Counts by reason and recent classifications' }, 401: E[401], 403: E[403] },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create evaluation actors (EVAL_MODE=true only; 404 otherwise)',
        description: 'Riders are placed online near `near`. If EVAL_API_KEY is set, send it as X-Eval-Key.',
        security: [{}, { evalKey: [] }],
        requestBody: {
          required: true,
          content: json(
            {
              type: 'object',
              required: ['near'],
              properties: {
                riders: { type: 'integer', minimum: 0, maximum: 1000 },
                restaurants: { type: 'integer', minimum: 0, maximum: 500 },
                customers: { type: 'integer', minimum: 0, maximum: 1000 },
                near: ref('LatLng'),
                rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
              },
            },
            { riders: 10, restaurants: 2, customers: 5, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
          ),
        },
        responses: {
          201: {
            description: 'Actors with usable JWTs',
            content: json({
              type: 'object',
              properties: {
                riders: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { id: uuid, token: { type: 'string' }, capacity: { type: 'integer' } },
                  },
                },
                restaurants: {
                  type: 'array',
                  items: { type: 'object', properties: { id: uuid, token: { type: 'string' } } },
                },
                customers: {
                  type: 'array',
                  items: { type: 'object', properties: { id: uuid, token: { type: 'string' } } },
                },
              },
            }),
          },
          400: E[400],
          401: err('X-Eval-Key required', 'EVAL_KEY_INVALID', 'Missing or invalid X-Eval-Key'),
          404: err('EVAL_MODE disabled', 'ROUTE_NOT_FOUND', 'Route POST /api/eval/actors not found'),
        },
      },
    },
    '/api/eval/payments/{orderId}/succeed': {
      post: {
        tags: ['Evaluation'],
        security: bearer,
        summary: 'Demo payment provider (EVAL_MODE=true only; 404 otherwise)',
        description:
          'For the web app and demos: the server builds a `payment.succeeded` event for the order total, signs it with PAYMENT_WEBHOOK_SECRET and runs it through the same signature verification and webhook handler as POST /api/payments/webhook. Customer (own order) or admin. On the Cloudflare deployment only evaluator-created customers (POST /api/eval/actors) may use it for their own orders; real storefront customers get 403 DEMO_PAYMENT_NOT_ALLOWED and pay with Razorpay (test mode).',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: uuid }],
        responses: {
          200: {
            description: 'Event processed (or ignored if the order was already paid)',
            content: json(
              {
                type: 'object',
                properties: {
                  event_id: { type: 'string' },
                  status: { type: 'string', enum: ['processed', 'ignored'] },
                  payment_status: { type: 'string' },
                  order_status: { type: 'string' },
                  reason: { type: 'string' },
                },
              },
              { event_id: 'evt_demo_…', status: 'processed', payment_status: 'SUCCEEDED', order_status: 'PLACED' },
            ),
          },
          400: E[400],
          401: E[401],
          403: E[403],
          404: E[404],
        },
      },
    },
  },
} as const;
