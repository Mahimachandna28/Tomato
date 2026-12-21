import type { OrderWithRelations } from './orders.repository';

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Public order JSON. Always contains id, status and total (evaluation contract). */
export function presentOrder(o: OrderWithRelations) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: o.currency,
    customer_id: o.customerId,
    restaurant_id: o.restaurantId,
    restaurant: o.restaurant
      ? { id: o.restaurant.id, name: o.restaurant.name, lat: o.restaurant.lat, lng: o.restaurant.lng }
      : null,
    payment_status: o.paymentStatus,
    dispatch_status: o.dispatchStatus,
    rider_id: o.assignedRiderId,
    rider: o.assignedRider ? { id: o.assignedRider.id, name: o.assignedRider.name } : null,
    batch_id: o.batchId,
    items: o.items.map((i) => ({ name: i.name, unit_price: i.unitPrice, quantity: i.quantity })),
    delivery: { lat: o.deliveryLat, lng: o.deliveryLng, address: o.deliveryAddress },
    notes: o.notes,
    cancel_reason: o.cancelReason,
    timestamps: {
      created_at: iso(o.createdAt),
      paid_at: iso(o.paidAt),
      accepted_at: iso(o.acceptedAt),
      ready_at: iso(o.readyAt),
      assigned_at: iso(o.assignedAt),
      picked_up_at: iso(o.pickedUpAt),
      delivered_at: iso(o.deliveredAt),
      cancelled_at: iso(o.cancelledAt),
    },
    created_at: iso(o.createdAt),
    updated_at: iso(o.updatedAt),
  };
}

export type OrderJson = ReturnType<typeof presentOrder>;
