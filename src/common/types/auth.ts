export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type RoleName = (typeof ROLES)[number];

export interface AuthContext {
  userId: string;
  role: RoleName;
  /** Profile id for the role (customer/restaurant/rider id). Undefined for admins. */
  actorId?: string;
}
