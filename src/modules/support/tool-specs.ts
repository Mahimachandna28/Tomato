/**
 * Support tool contracts: scope, output shape and the JSON tool specs given to
 * the model. Pure (no database or env imports), so both the Node backend and
 * the Cloudflare Worker use the same definitions.
 */
export interface ToolScope {
  orderId: string;
  customerId: string;
}

export type ToolOutput = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; message: string };

export interface ToolSpec {
  name: SupportToolName;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
    additionalProperties: false;
  };
}

export const SUPPORT_TOOL_NAMES = [
  'getCustomerOrder',
  'getLatestRiderLocation',
  'getOrderTimeline',
  'classifyDelay',
] as const;
export type SupportToolName = (typeof SUPPORT_TOOL_NAMES)[number];

const orderIdProp = {
  type: 'string',
  description: 'Reference of the order being discussed, exactly as given in the request.',
};
const customerIdProp = {
  type: 'string',
  description: 'Reference of the customer who owns the order, exactly as given in the request.',
};

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'getCustomerOrder',
    description:
      'Returns the order (status, payment status, total, items, restaurant, key timestamps and the current ETA estimate). ' +
      'Call this first for any question about the order.',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'getLatestRiderLocation',
    description:
      "Returns the assigned rider's latest GPS fix and its age. Returns available=false when no rider is assigned " +
      'or the order is already delivered or cancelled (location is not shared after delivery).',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'getOrderTimeline',
    description:
      'Returns the ordered list of recorded events for the order (status changes, payment, rider assignment).',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp, customerId: customerIdProp },
      required: ['orderId', 'customerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'classifyDelay',
    description:
      'Deterministically classifies whether the order is late and why, from its recorded timestamps. ' +
      'Use it for any question about lateness or waiting. The classification is stored for operations reporting.',
    input_schema: {
      type: 'object',
      properties: { orderId: orderIdProp },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
];
