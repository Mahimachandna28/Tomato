export const QUEUE = {
  dispatch: 'dispatch',
  offerExpiry: 'offer-expiry',
  maintenance: 'maintenance',
  deadLetter: 'dead-letter',
} as const;

export interface DispatchJobData {
  orderId: string;
  trigger: 'ready' | 'retry' | 'offer_expired' | 'offer_rejected' | 'rider_offline' | 'recovery' | 'capacity';
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

export interface DeadLetterJobData {
  queue: string;
  jobId: string | undefined;
  name: string;
  data: unknown;
  error: string;
  attemptsMade: number;
  failedAt: string;
}
