import { EventStatus, RegistrationStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { registrationInclude } from "@/features/events/events.service";
import {
  createHarness,
  type Harness,
  makeEvent,
  makeUsers,
  race,
  resetData,
} from "./harness";

const RACERS = 20;

describe("event registration under concurrency", () => {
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

  function requestAll(eventId: number, userIds: number[], seats: number) {
    return race(
      userIds.map(
        (userId) => () =>
          harness.events.register(userId, {
            event_id: eventId,
            seats,
            accepted_terms: true,
          }),
      ),
    );
  }

  // Every pending request as the console reads it, ready to hand to applyStatus.
  function pendingRows(eventId: number) {
    return harness.prisma.eventRegistration.findMany({
      where: { event_id: eventId, status: RegistrationStatus.PENDING },
      include: registrationInclude,
    });
  }

  async function seatsLeft(eventId: number): Promise<number> {
    const row = await harness.prisma.event.findUniqueOrThrow({
      where: { id: eventId },
    });
    return row.available_seats;
  }

  it("takes no seats while twenty guests ask for the last one", async () => {
    const event = await makeEvent(harness.prisma, 1);
    const users = await makeUsers(harness.prisma, RACERS);

    const outcome = await requestAll(
      event.id,
      users.map((user) => user.id),
      1,
    );

    expect(outcome.wins).toHaveLength(RACERS);
    expect(await seatsLeft(event.id)).toBe(1);
  });

  it("refuses a request for more seats than are free", async () => {
    const event = await makeEvent(harness.prisma, 1);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");

    await expect(
      harness.events.register(user.id, {
        event_id: event.id,
        seats: 2,
        accepted_terms: true,
      }),
    ).rejects.toThrow("Only 1 seats left");
    expect(await harness.prisma.eventRegistration.count()).toBe(0);
  });

  it("approves the last seat for exactly one of twenty requests", async () => {
    const event = await makeEvent(harness.prisma, 1);
    const users = await makeUsers(harness.prisma, RACERS);
    await requestAll(
      event.id,
      users.map((user) => user.id),
      1,
    );
    const rows = await pendingRows(event.id);
    expect(rows).toHaveLength(RACERS);

    const outcome = await race(
      rows.map(
        (row, index) => () =>
          harness.events.applyStatus(
            row,
            index % 2 === 0
              ? RegistrationStatus.APPROVED
              : RegistrationStatus.CONFIRMED,
          ),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(
      outcome.errors.filter(
        (message) => message !== "Not enough seats left: 1 asked, 0 free",
      ),
    ).toEqual([]);
    expect(await seatsLeft(event.id)).toBe(0);
    // A refused approval rolls back with its status change, so the rest are still waiting.
    expect(await pendingRows(event.id)).toHaveLength(RACERS - 1);
  });

  it("never splits three seats across two-seat approvals", async () => {
    const event = await makeEvent(harness.prisma, 3);
    const users = await makeUsers(harness.prisma, RACERS);
    await requestAll(
      event.id,
      users.map((user) => user.id),
      2,
    );
    const rows = await pendingRows(event.id);

    const outcome = await race(
      rows.map(
        (row) => () =>
          harness.events.applyStatus(row, RegistrationStatus.APPROVED),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(await seatsLeft(event.id)).toBe(1);
  });

  it("refuses an approval once the evening is no longer published", async () => {
    const event = await makeEvent(harness.prisma, 6);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await harness.events.register(user.id, {
      event_id: event.id,
      seats: 2,
      accepted_terms: true,
    });
    const [row] = await pendingRows(event.id);
    if (!row) throw new Error("no pending request");
    await harness.prisma.event.update({
      where: { id: event.id },
      data: { status: EventStatus.COMPLETED },
    });

    await expect(
      harness.events.applyStatus(row, RegistrationStatus.CONFIRMED),
    ).rejects.toThrow("This event is no longer open");
    expect(await seatsLeft(event.id)).toBe(6);
    const after = await harness.prisma.eventRegistration.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.status).toBe(RegistrationStatus.PENDING);
  });

  it("gives back no seats when a pending request is withdrawn", async () => {
    const event = await makeEvent(harness.prisma, 6);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const registration = await harness.events.register(user.id, {
      accepted_terms: true,
      event_id: event.id,
      seats: 2,
    });

    await harness.events.cancel(user.id, registration.id, null);

    expect(await seatsLeft(event.id)).toBe(6);
  });

  it("cancels a registration once and returns the seats exactly once", async () => {
    const event = await makeEvent(harness.prisma, 6);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const registration = await harness.events.register(user.id, {
      accepted_terms: true,
      event_id: event.id,
      seats: 2,
    });
    const [pending] = await pendingRows(event.id);
    if (!pending) throw new Error("no pending request");
    await harness.events.applyStatus(pending, RegistrationStatus.APPROVED);
    expect(await seatsLeft(event.id)).toBe(4);

    const outcome = await race(
      Array.from(
        { length: RACERS },
        () => () => harness.events.cancel(user.id, registration.id, "sorry"),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(after.available_seats).toBe(6);
    const row = await harness.prisma.eventRegistration.findUniqueOrThrow({
      where: { id: registration.id },
    });
    expect(row.status).toBe(RegistrationStatus.CANCELLED);
  });

  it("lets only one status transition land on the same registration", async () => {
    const event = await makeEvent(harness.prisma, 6);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const placed = await harness.events.register(user.id, {
      accepted_terms: true,
      event_id: event.id,
      seats: 2,
    });
    const [pending] = await pendingRows(event.id);
    if (!pending) throw new Error("no pending request");
    await harness.events.applyStatus(pending, RegistrationStatus.APPROVED);
    const current = await harness.prisma.eventRegistration.findUniqueOrThrow({
      where: { id: placed.id },
      include: registrationInclude,
    });

    const outcome = await race([
      () =>
        harness.events.applyStatus(current, RegistrationStatus.CANCELLED, "a"),
      () =>
        harness.events.applyStatus(current, RegistrationStatus.REJECTED, "b"),
      () =>
        harness.events.applyStatus(current, RegistrationStatus.CANCELLED, "c"),
      () =>
        harness.events.applyStatus(current, RegistrationStatus.REJECTED, "d"),
    ]);

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.event.findUniqueOrThrow({
      where: { id: event.id },
    });
    // Both losing branches would have released the same two seats a second time.
    expect(after.available_seats).toBe(6);
  });
});
