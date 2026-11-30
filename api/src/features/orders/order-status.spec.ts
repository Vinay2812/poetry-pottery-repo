import { OrderStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  canTransition,
  COUPON_HOLDING,
  releasesCoupon,
  releasesStock,
  STOCK_HOLDING,
  takesStock,
} from "./order-status";

describe("order status rules", () => {
  it("holds no stock while pending but keeps the coupon", () => {
    expect(STOCK_HOLDING).not.toContain(OrderStatus.PENDING);
    expect(COUPON_HOLDING).toContain(OrderStatus.PENDING);
    for (const status of STOCK_HOLDING) {
      expect(COUPON_HOLDING).toContain(status);
    }
  });

  it.each([OrderStatus.CONFIRMED, OrderStatus.PAID])(
    "takes stock when a pending order is accepted as %s",
    (next) => {
      expect(canTransition(OrderStatus.PENDING, next)).toBe(true);
      expect(takesStock(OrderStatus.PENDING, next)).toBe(true);
      expect(releasesStock(OrderStatus.PENDING, next)).toBe(false);
      expect(releasesCoupon(OrderStatus.PENDING, next)).toBe(false);
    },
  );

  it("releases the coupon but not stock when a pending order is cancelled", () => {
    expect(takesStock(OrderStatus.PENDING, OrderStatus.CANCELLED)).toBe(false);
    expect(releasesStock(OrderStatus.PENDING, OrderStatus.CANCELLED)).toBe(
      false,
    );
    expect(releasesCoupon(OrderStatus.PENDING, OrderStatus.CANCELLED)).toBe(
      true,
    );
  });

  it("releases stock and the coupon when an accepted order is cancelled or refunded", () => {
    const leaving: [OrderStatus, OrderStatus][] = [
      [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
      [OrderStatus.PAID, OrderStatus.REFUNDED],
      [OrderStatus.SHIPPED, OrderStatus.REFUNDED],
      [OrderStatus.DELIVERED, OrderStatus.REFUNDED],
    ];
    for (const [from, to] of leaving) {
      expect(canTransition(from, to)).toBe(true);
      expect(releasesStock(from, to)).toBe(true);
      expect(releasesCoupon(from, to)).toBe(true);
      expect(takesStock(from, to)).toBe(false);
    }
  });

  it("neither takes nor releases while moving forward within the holding states", () => {
    const forward: [OrderStatus, OrderStatus][] = [
      [OrderStatus.CONFIRMED, OrderStatus.PAID],
      [OrderStatus.PAID, OrderStatus.SHIPPED],
      [OrderStatus.SHIPPED, OrderStatus.DELIVERED],
    ];
    for (const [from, to] of forward) {
      expect(takesStock(from, to)).toBe(false);
      expect(releasesStock(from, to)).toBe(false);
      expect(releasesCoupon(from, to)).toBe(false);
    }
  });

  it("never takes stock on a legal transition other than accepting a pending order", () => {
    const all = Object.values(OrderStatus);
    for (const from of all) {
      for (const to of all) {
        if (!canTransition(from, to)) continue;
        expect(takesStock(from, to)).toBe(
          from === OrderStatus.PENDING && STOCK_HOLDING.includes(to),
        );
      }
    }
  });
});
