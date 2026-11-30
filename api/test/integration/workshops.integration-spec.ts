import { RegistrationStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  bookingInclude,
  MAX_PENDING_BOOKINGS,
} from "@/features/workshops/workshops.service";
import {
  createHarness,
  type Harness,
  makeStudio,
  makeUsers,
  race,
  resetData,
  studioHour,
} from "./harness";

const RACERS = 20;

describe("open-studio booking under concurrency", () => {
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

  function requestAll(
    slug: string,
    userIds: number[],
    hour: Date,
    participants: number,
  ) {
    return race(
      userIds.map(
        (userId) => () =>
          harness.workshops.book(userId, {
            accepted_terms: true,
            config_slug: slug,
            slot_starts: [hour],
            hours: 1,
            participants,
          }),
      ),
    );
  }

  function pendingRows() {
    return harness.prisma.workshopBooking.findMany({
      where: { status: RegistrationStatus.PENDING },
      include: bookingInclude,
    });
  }

  // The studio accepts every request still waiting, all at once, the way two admins might.
  async function approveAll(
    next: RegistrationStatus = RegistrationStatus.APPROVED,
  ) {
    const rows = await pendingRows();
    return race(
      rows.map(
        (row) => () => harness.workshops.applyStatus(row, next, null, "ADMIN"),
      ),
    );
  }

  it("holds no wheel while twenty guests ask for the last one", async () => {
    const studio = await makeStudio(harness.prisma, 1);
    const users = await makeUsers(harness.prisma, RACERS);
    const hour = studioHour(studio, 3, 0);

    const outcome = await requestAll(
      studio.slug,
      users.map((user) => user.id),
      hour,
      1,
    );

    expect(outcome.wins).toHaveLength(RACERS);
    expect(await harness.prisma.workshopBooking.count()).toBe(RACERS);
  });

  it("accepts the last wheel for exactly one of twenty requests", async () => {
    const studio = await makeStudio(harness.prisma, 1);
    const users = await makeUsers(harness.prisma, RACERS);
    const hour = studioHour(studio, 3, 0);
    await requestAll(
      studio.slug,
      users.map((user) => user.id),
      hour,
      1,
    );

    const outcome = await approveAll(RegistrationStatus.CONFIRMED);

    expect(outcome.wins).toHaveLength(1);
    expect(
      outcome.errors.filter(
        (message) => !message.startsWith("Can't accept this booking"),
      ),
    ).toEqual([]);
    expect(await pendingRows()).toHaveLength(RACERS - 1);
  });

  it("fits exactly two three-person parties into a six wheel hour", async () => {
    const studio = await makeStudio(harness.prisma, 6);
    const users = await makeUsers(harness.prisma, RACERS);
    const hour = studioHour(studio, 3, 0);
    await requestAll(
      studio.slug,
      users.map((user) => user.id),
      hour,
      3,
    );

    const outcome = await approveAll();

    expect(outcome.wins).toHaveLength(2);
    expect(
      await harness.prisma.workshopBooking.count({
        where: { status: RegistrationStatus.APPROVED },
      }),
    ).toBe(2);
  });

  it("still accepts a request once its hour is inside the booking lead time", async () => {
    const studio = await makeStudio(harness.prisma, 2);
    const [guest] = await makeUsers(harness.prisma, 1);
    if (!guest) throw new Error("no user");
    const booking = await harness.workshops.book(guest.id, {
      accepted_terms: true,
      config_slug: studio.slug,
      slot_starts: [studioHour(studio, 3, 0)],
      hours: 1,
      participants: 2,
    });
    // The studio answers late: the session now starts within the hour, off the opening grid.
    const soon = new Date(Date.now() + 30 * 60_000);
    const end = new Date(soon.getTime() + studio.slot_minutes * 60_000);
    await harness.prisma.workshopBooking.update({
      where: { id: booking.id },
      data: { starts_at: soon, ends_at: end },
    });
    await harness.prisma.workshopBookingSlot.updateMany({
      where: { booking_id: booking.id },
      data: { starts_at: soon, ends_at: end },
    });
    const [row] = await pendingRows();
    if (!row) throw new Error("no pending booking");

    const accepted = await harness.workshops.applyStatus(
      row,
      RegistrationStatus.APPROVED,
      null,
      "ADMIN",
    );

    expect(accepted.status).toBe(RegistrationStatus.APPROVED);
  });

  it("refuses a guest's next request once the pending cap is reached", async () => {
    const studio = await makeStudio(harness.prisma, 6);
    const [guest] = await makeUsers(harness.prisma, 1);
    if (!guest) throw new Error("no user");
    const ask = (hourIndex: number) =>
      harness.workshops.book(guest.id, {
        accepted_terms: true,
        config_slug: studio.slug,
        slot_starts: [studioHour(studio, 3, hourIndex)],
        hours: 1,
        participants: 1,
      });
    const waiting = [];
    for (let index = 0; index < MAX_PENDING_BOOKINGS; index += 1) {
      waiting.push(await ask(index));
    }

    await expect(ask(MAX_PENDING_BOOKINGS)).rejects.toThrow(
      `You already have ${MAX_PENDING_BOOKINGS} sessions waiting for the studio`,
    );
    expect(await harness.prisma.workshopBooking.count()).toBe(
      MAX_PENDING_BOOKINGS,
    );

    // Withdrawing one makes room in the queue again.
    const first = waiting[0];
    if (!first) throw new Error("no booking");
    await harness.workshops.cancel(guest.id, first.id, null);
    await expect(ask(MAX_PENDING_BOOKINGS)).resolves.toMatchObject({
      status: RegistrationStatus.PENDING,
    });
  });

  it("refuses a two hour booking when only one of the hours has room", async () => {
    const studio = await makeStudio(harness.prisma, 2);
    const users = await makeUsers(harness.prisma, RACERS + 1);
    const holder = users[0];
    if (!holder) throw new Error("no user");
    const full = studioHour(studio, 3, 0);
    const free = studioHour(studio, 3, 1);
    await harness.workshops.book(holder.id, {
      accepted_terms: true,
      config_slug: studio.slug,
      slot_starts: [full],
      hours: 1,
      participants: 2,
    });
    await approveAll();

    const outcome = await race(
      users.slice(1).map(
        (user) => () =>
          harness.workshops.book(user.id, {
            accepted_terms: true,
            config_slug: studio.slug,
            slot_starts: [full, free],
            hours: 2,
            participants: 1,
          }),
      ),
    );

    expect(outcome.wins).toHaveLength(0);
    expect(await harness.prisma.workshopBooking.count()).toBe(1);
    // No half-written booking left an hour reserved on the free side.
    expect(
      await harness.prisma.workshopBookingSlot.count({
        where: { starts_at: free },
      }),
    ).toBe(0);
  });

  it("cancels a booking once and frees the hour exactly once", async () => {
    const studio = await makeStudio(harness.prisma, 1);
    const users = await makeUsers(harness.prisma, 2);
    const [owner, next] = users;
    if (!owner || !next) throw new Error("no users");
    const hour = studioHour(studio, 3, 0);
    const booking = await harness.workshops.book(owner.id, {
      accepted_terms: true,
      config_slug: studio.slug,
      slot_starts: [hour],
      hours: 1,
      participants: 1,
    });
    await approveAll();

    const outcome = await race(
      Array.from(
        { length: RACERS },
        () => () => harness.workshops.cancel(owner.id, booking.id, "sorry"),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    const row = await harness.prisma.workshopBooking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(row.status).toBe(RegistrationStatus.CANCELLED);
    // The wheel is free again, and free exactly once.
    await harness.workshops.book(next.id, {
      accepted_terms: true,
      config_slug: studio.slug,
      slot_starts: [hour],
      hours: 1,
      participants: 1,
    });
    expect((await approveAll()).wins).toHaveLength(1);
    await expect(
      harness.workshops.book(owner.id, {
        accepted_terms: true,
        config_slug: studio.slug,
        slot_starts: [hour],
        hours: 1,
        participants: 1,
      }),
    ).rejects.toThrow();
  });
});
