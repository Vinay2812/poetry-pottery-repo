import { OrderStatus } from "@prisma/client";

// Customers may back out until the studio has recorded payment.
export const CUSTOMER_CANCELLABLE: readonly OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
];

// Stock leaves the shelf only once the studio accepts the order, and comes back on cancel or refund.
// A pending order is a request, so any number of them never take a piece off sale.
export const STOCK_HOLDING: readonly OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PAID,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
];

// A redeemed coupon counts from placement, so the quoted discount cannot vanish before approval.
export const COUPON_HOLDING: readonly OrderStatus[] = [
  OrderStatus.PENDING,
  ...STOCK_HOLDING,
];

export function takesStock(from: OrderStatus, to: OrderStatus): boolean {
  return !STOCK_HOLDING.includes(from) && STOCK_HOLDING.includes(to);
}

export function releasesStock(from: OrderStatus, to: OrderStatus): boolean {
  return STOCK_HOLDING.includes(from) && !STOCK_HOLDING.includes(to);
}

export function releasesCoupon(from: OrderStatus, to: OrderStatus): boolean {
  return COUPON_HOLDING.includes(from) && !COUPON_HOLDING.includes(to);
}

// Once paid, the only way back is a refund, so a paid, shipped or delivered order never cancels.
const ADMIN_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  [OrderStatus.PENDING]: [
    OrderStatus.CONFIRMED,
    OrderStatus.PAID,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.CONFIRMED]: [OrderStatus.PAID, OrderStatus.CANCELLED],
  [OrderStatus.PAID]: [OrderStatus.SHIPPED, OrderStatus.REFUNDED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED, OrderStatus.REFUNDED],
  [OrderStatus.DELIVERED]: [OrderStatus.REFUNDED],
  [OrderStatus.CANCELLED]: [],
  [OrderStatus.REFUNDED]: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ADMIN_TRANSITIONS[from].includes(to);
}

export const STATUS_TIMESTAMP: Partial<
  Record<
    OrderStatus,
    | "confirmed_at"
    | "paid_at"
    | "shipped_at"
    | "delivered_at"
    | "cancelled_at"
    | "refunded_at"
  >
> = {
  [OrderStatus.CONFIRMED]: "confirmed_at",
  [OrderStatus.PAID]: "paid_at",
  [OrderStatus.SHIPPED]: "shipped_at",
  [OrderStatus.DELIVERED]: "delivered_at",
  [OrderStatus.CANCELLED]: "cancelled_at",
  [OrderStatus.REFUNDED]: "refunded_at",
};
