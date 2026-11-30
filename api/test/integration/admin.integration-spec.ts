import { EventStatus, OrderStatus, RegistrationStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  LIVE_STATUSES,
  SEAT_HOLDING,
} from "@/features/events/registration-status";
import { orderInclude } from "@/features/orders/orders.service";
import { STOCK_HOLDING } from "@/features/orders/order-status";
import type { AdminEventInput } from "@/features/admin/events/events.type";
import {
  createHarness,
  type Harness,
  makeEvent,
  makeProduct,
  makeUsers,
  race,
  resetData,
  placeAtQuote,
} from "./harness";

const RACERS = 12;

// The console edit form sends the whole event back, so every race rewrites all of it.
function eventInput(totalSeats: number): AdminEventInput {
  const starts = new Date(Date.now() + 14 * 86_400_000);
  return {
    title: "Evening, edited",
    description: "An evening of clay and verse",
    starts_at: starts,
    ends_at: new Date(starts.getTime() + 7_200_000),
    location: "The studio",
    address: "1 Kiln Lane",
    price: 500,
    total_seats: totalSeats,
    image_url: "https://example.test/evening.jpg",
  };
}

describe("admin writes against the storefront", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetData(harness.prisma);
  });

  async function seatsHeld(eventId: number): Promise<number> {
    const held = await harness.prisma.eventRegistration.aggregate({
      where: { event_id: eventId, status: { in: [...SEAT_HOLDING] } },
      _sum: { seats: true },
    });
    return held._sum.seats ?? 0;
  }

  // Seats are taken by the studio's approval, so a guest "holding" seats means an accepted request.
  async function requestAndApprove(
    eventId: number,
    userId: number,
    seats: number,
  ): Promise<string> {
    const placed = await harness.events.register(userId, {
      event_id: eventId,
      seats,
      accepted_terms: true,
    });
    await harness.adminEvents.setRegistrationStatus(
      placed.id,
      RegistrationStatus.APPROVED,
      null,
    );
    return placed.id;
  }

  function pendingRegistrationIds(eventId: number) {
    return harness.prisma.eventRegistration.findMany({
      where: { event_id: eventId, status: RegistrationStatus.PENDING },
      select: { id: true },
    });
  }

  function pendingOrders() {
    return harness.prisma.order.findMany({
      where: { status: OrderStatus.PENDING },
      include: orderInclude,
    });
  }

  it("keeps the seats the studio accepts while an event edit is in flight", async () => {
    const event = await makeEvent(harness.prisma, 10);
    const users = await makeUsers(harness.prisma, RACERS);
    for (const user of users) {
      await harness.events.register(user.id, {
        event_id: event.id,
        seats: 1,
        accepted_terms: true,
      });
    }
    const pending = await pendingRegistrationIds(event.id);

    await race<unknown>([
      () => harness.adminEvents.update(event.id, eventInput(15)),
      ...pending.map(
        (row) => () =>
          harness.adminEvents.setRegistrationStatus(
            row.id,
            RegistrationStatus.APPROVED,
            null,
          ),
      ),
    ]);

    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.available_seats).toBe(
      after.total_seats - (await seatsHeld(event.id)),
    );
    expect(after.available_seats).toBeGreaterThanOrEqual(0);
  });

  it("lets only one of two concurrent room resizes land", async () => {
    const event = await makeEvent(harness.prisma, 10);

    const outcome = await race<unknown>([
      () => harness.adminEvents.update(event.id, eventInput(12)),
      () => harness.adminEvents.update(event.id, eventInput(20)),
    ]);

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.available_seats).toBe(after.total_seats);
  });

  it("refuses to shrink a room past the seats guests already hold", async () => {
    const event = await makeEvent(harness.prisma, 10);
    const guests = await makeUsers(harness.prisma, 2);
    for (const guest of guests) {
      await requestAndApprove(event.id, guest.id, 4);
    }

    await expect(
      harness.adminEvents.update(event.id, eventInput(4)),
    ).rejects.toThrow(/still free/);

    await harness.adminEvents.update(event.id, eventInput(8));
    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.total_seats).toBe(8);
    expect(after.available_seats).toBe(0);
    expect(await seatsHeld(event.id)).toBe(8);
  });

  it("gives up the last three pieces to either the console or an accepted order, never both", async () => {
    const product = await makeProduct(harness.prisma, { stock: 5 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await harness.prisma.cartItem.create({
      data: { user_id: user.id, product_id: product.id, quantity: 3 },
    });
    await placeAtQuote(harness, user.id, {
      address_id: user.address_id,
      coupon_code: null,
    });
    const [order] = await pendingOrders();
    if (!order) throw new Error("no pending order");

    const outcome = await race<unknown>([
      () => harness.adminProducts.adjustStock(product.id, -3, "Three cracked"),
      () => harness.orders.applyStatus(order, OrderStatus.CONFIRMED),
    ]);

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(2);
  });

  it("never lets a console stock count undo a sale", async () => {
    const product = await makeProduct(harness.prisma, { stock: 20 });
    const users = await makeUsers(harness.prisma, RACERS);
    await harness.prisma.cartItem.createMany({
      data: users.map((user) => ({
        user_id: user.id,
        product_id: product.id,
        quantity: 1,
      })),
    });
    for (const user of users) {
      await placeAtQuote(harness, user.id, {
        address_id: user.address_id,
        coupon_code: null,
      });
    }
    const orders = await pendingOrders();

    await race<unknown>([
      () => harness.adminProducts.adjustStock(product.id, 4, "Four more fired"),
      ...orders.map(
        (order) => () => harness.orders.applyStatus(order, OrderStatus.PAID),
      ),
    ]);

    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    const sold = await harness.prisma.orderItem.aggregate({
      where: { order: { status: { in: [...STOCK_HOLDING] } } },
      _sum: { quantity: true },
    });
    expect(sold._sum.quantity).toBe(RACERS);
    expect(after.stock).toBe(24 - (sold._sum.quantity ?? 0));
  });

  it("refuses to call off an evening that has already run", async () => {
    const event = await makeEvent(harness.prisma, 10);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await requestAndApprove(event.id, user.id, 2);
    await harness.adminEvents.setStatus(event.id, EventStatus.COMPLETED);

    await expect(
      harness.adminEvents.cancel(event.id, "Kiln repair"),
    ).rejects.toThrow(/cannot move from completed/);

    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.available_seats).toBe(8);
    const registrations = await harness.prisma.eventRegistration.findMany({
      where: { event_id: event.id },
    });
    expect(registrations[0]?.status).toBe(RegistrationStatus.APPROVED);
  });

  it("leaves no live registration behind when guests book into a cancellation", async () => {
    const event = await makeEvent(harness.prisma, 20);
    const users = await makeUsers(harness.prisma, RACERS);
    const early = users.slice(0, 4);
    const late = users.slice(4);
    for (const [index, guest] of early.entries()) {
      // Half accepted, half still waiting: the sweep must close both.
      if (index % 2 === 0) {
        await requestAndApprove(event.id, guest.id, 1);
      } else {
        await harness.events.register(guest.id, {
          event_id: event.id,
          seats: 1,
          accepted_terms: true,
        });
      }
    }

    await race<unknown>([
      () => harness.adminEvents.cancel(event.id, "Kiln repair"),
      ...late.map(
        (user) => () =>
          harness.events.register(user.id, {
            event_id: event.id,
            seats: 1,
            accepted_terms: true,
          }),
      ),
    ]);

    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.status).toBe(EventStatus.CANCELLED);
    // A cancelled evening holds no seats: every guest was either refused or cancelled.
    expect(await seatsHeld(event.id)).toBe(0);
    expect(after.available_seats).toBe(after.total_seats);
    expect(
      await harness.prisma.eventRegistration.count({
        where: { event_id: event.id, status: { in: [...LIVE_STATUSES] } },
      }),
    ).toBe(0);
  });

  it("lets only one of two concurrent cancellations land and finishes the sweep", async () => {
    const event = await makeEvent(harness.prisma, 10);
    const guests = await makeUsers(harness.prisma, 3);
    for (const guest of guests) {
      await requestAndApprove(event.id, guest.id, 2);
    }

    const outcome = await race<unknown>([
      () => harness.adminEvents.cancel(event.id, "Kiln repair"),
      () => harness.adminEvents.cancel(event.id, "Instructor ill"),
    ]);

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.status).toBe(EventStatus.CANCELLED);
    expect(after.available_seats).toBe(after.total_seats);
    const rows = await harness.prisma.eventRegistration.findMany({
      where: { event_id: event.id },
    });
    expect(rows).toHaveLength(3);
    expect(
      rows.every((row) => row.status === RegistrationStatus.CANCELLED),
    ).toBe(true);
  });

  it("never leaves an evening half cancelled when another console move lands mid-sweep", async () => {
    const event = await makeEvent(harness.prisma, 12);
    const guests = await makeUsers(harness.prisma, 4);
    const placed = [];
    for (const guest of guests) {
      placed.push(
        await harness.events.register(guest.id, {
          accepted_terms: true,
          event_id: event.id,
          seats: 1,
        }),
      );
    }
    const target = placed[2];
    if (!target) throw new Error("no registration");
    for (const registration of placed) {
      if (registration.id === target.id) continue;
      await harness.adminEvents.setRegistrationStatus(
        registration.id,
        RegistrationStatus.APPROVED,
        null,
      );
    }

    await race<unknown>([
      () => harness.adminEvents.cancel(event.id, "Kiln repair"),
      () =>
        harness.adminEvents.setRegistrationStatus(
          target.id,
          RegistrationStatus.APPROVED,
          null,
        ),
    ]);

    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    const live = await seatsHeld(event.id);
    // Either the cancellation took the whole evening or none of it, never a mix.
    expect(live).toBe(after.status === EventStatus.CANCELLED ? 0 : 4);
    expect(after.available_seats).toBe(after.total_seats - live);
  });

  it("lets only one of two concurrent status moves land", async () => {
    const event = await makeEvent(harness.prisma, 10);

    const outcome = await race<unknown>([
      () => harness.adminEvents.setStatus(event.id, EventStatus.COMPLETED),
      () => harness.adminEvents.setStatus(event.id, EventStatus.DRAFT),
    ]);

    expect(outcome.wins).toHaveLength(1);
  });
});
