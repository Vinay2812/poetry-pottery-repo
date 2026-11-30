import { ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { EventStatus, Prisma, RegistrationStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailService } from "@/mail/mail.service";
import { PrismaService } from "@/prisma/prisma.service";
import { SearchService } from "@/features/search/search.service";
import {
  aheadRegistrationWhere,
  EventsService,
  eventWhenWhere,
  isPastEvent,
  PAID_SEAT_FINAL,
} from "./events.service";
import { LIVE_STATUSES } from "./registration-status";
import { EventWhen } from "./events.type";

const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);

const prismaMock = {
  withTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  $executeRaw: vi.fn().mockResolvedValue(1),
  afterCommit: vi.fn((fn: () => Promise<void> | void) => Promise.resolve(fn())),
  event: {
    findMany: vi.fn(),
    count: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  eventRegistration: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  user: { findUnique: vi.fn() },
};
const searchMock = { rankEvents: vi.fn() };
const mailMock = { enqueue: vi.fn() };

const future = new Date(Date.now() + 7 * 86_400_000);
const later = new Date(future.getTime() + 3 * 3_600_000);

function eventRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    slug: "wheel",
    title: "Wheel Throwing",
    description: "d",
    event_type: "POTTERY_WORKSHOP",
    status: EventStatus.PUBLISHED,
    level: null,
    starts_at: future,
    ends_at: later,
    location: "Studio",
    address: "Sangli",
    price: 1800,
    total_seats: 8,
    available_seats: 3,
    instructor: null,
    image_url: "img",
    gallery: [],
    includes: [],
    highlights: [],
    performers: [],
    rating_avg: 0,
    rating_count: 0,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

function registrationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "EV-1",
    event_id: 1,
    user_id: 1,
    seats: 2,
    unit_price: 1800,
    discount: 0,
    total: 3600,
    status: RegistrationStatus.PENDING,
    note: null,
    cancel_reason: null,
    approved_at: null,
    confirmed_at: null,
    rejected_at: null,
    cancelled_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    event: eventRow(),
    ...overrides,
  };
}

describe("event helpers", () => {
  it("decides past by completion or end time", () => {
    const now = new Date("2026-09-12T00:00:00Z");
    expect(
      isPastEvent(
        {
          status: EventStatus.PUBLISHED,
          ends_at: new Date("2026-09-11T00:00:00Z"),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isPastEvent(
        {
          status: EventStatus.COMPLETED,
          ends_at: new Date("2026-12-01T00:00:00Z"),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isPastEvent(
        {
          status: EventStatus.PUBLISHED,
          ends_at: new Date("2026-12-01T00:00:00Z"),
        },
        now,
      ),
    ).toBe(false);
  });

  it("never lists drafts", () => {
    const now = new Date();
    expect(eventWhenWhere(EventWhen.UPCOMING, now)).toEqual({
      status: EventStatus.PUBLISHED,
      ends_at: { gte: now },
    });
    expect(eventWhenWhere(EventWhen.PAST, now).status).toEqual({
      in: [EventStatus.PUBLISHED, EventStatus.COMPLETED],
    });
  });

  it("keeps an evening that is running right now on the upcoming tab", () => {
    const now = new Date("2026-06-01T18:00:00Z");
    const running = {
      status: EventStatus.PUBLISHED,
      starts_at: new Date("2026-06-01T17:00:00Z"),
      ends_at: new Date("2026-06-01T20:00:00Z"),
    };
    expect(isPastEvent(running, now)).toBe(false);
    const upcoming = eventWhenWhere(EventWhen.UPCOMING, now);
    expect(upcoming).toEqual({
      status: EventStatus.PUBLISHED,
      ends_at: { gte: now },
    });
    expect(running.ends_at >= now).toBe(true);
  });
});

describe("aheadRegistrationWhere", () => {
  const now = new Date("2026-09-12T12:00:00Z");
  const where = aheadRegistrationWhere(now);

  // Reads the where clause the way Postgres would, for the fields it filters on.
  function matchesWhere(row: {
    status: RegistrationStatus;
    eventStatus: EventStatus;
    endsAt: Date;
  }): boolean {
    const clause = where as {
      status: { in: RegistrationStatus[] };
      event: { status: { not: EventStatus }; ends_at: { gte: Date } };
    };
    return (
      clause.status.in.includes(row.status) &&
      row.eventStatus !== clause.event.status.not &&
      row.endsAt >= clause.event.ends_at.gte
    );
  }

  const endings = {
    ended: new Date("2026-09-12T11:00:00Z"),
    endingNow: now,
    ahead: new Date("2026-09-12T13:00:00Z"),
  };
  const rows = Object.values(RegistrationStatus).flatMap((status) =>
    [EventStatus.PUBLISHED, EventStatus.COMPLETED].flatMap((eventStatus) =>
      Object.entries(endings).map(([label, endsAt]) => ({
        label: `${status} · ${eventStatus} · ${label}`,
        status,
        eventStatus,
        endsAt,
      })),
    ),
  );

  it.each(rows)(
    "agrees with isPastEvent and LIVE_STATUSES for $label",
    (row) => {
      const expected =
        LIVE_STATUSES.includes(row.status) &&
        !isPastEvent({ status: row.eventStatus, ends_at: row.endsAt }, now);
      expect(matchesWhere(row)).toBe(expected);
    },
  );
});

describe("EventsService", () => {
  let service: EventsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    prismaMock.event.findUnique.mockResolvedValue(eventRow());
    prismaMock.eventRegistration.findUnique.mockResolvedValue(null);
    prismaMock.event.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventRegistration.create.mockResolvedValue(registrationRow());
    prismaMock.eventRegistration.update.mockResolvedValue(registrationRow());
    prismaMock.eventRegistration.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValue({
      email: "maya@example.com",
      name: "Maya",
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        EventsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: SearchService, useValue: searchMock },
        { provide: MailService, useValue: mailMock },
      ],
    }).compile();
    service = moduleRef.get(EventsService);
  });

  describe("myRegistrations", () => {
    const ahead = Array.from({ length: 3 }, (_, index) =>
      registrationRow({ id: `EV-A${index + 1}` }),
    );
    const behind = Array.from({ length: 14 }, (_, index) =>
      registrationRow({
        id: `EV-P${index + 1}`,
        status: RegistrationStatus.CONFIRMED,
        event: eventRow({ status: EventStatus.COMPLETED }),
      }),
    );
    type Query = {
      where: Record<string, unknown>;
      skip: number;
      take: number;
    };
    const isBehind = (query: { where: Record<string, unknown> }) =>
      "NOT" in query.where;

    beforeEach(() => {
      prismaMock.eventRegistration.count.mockImplementation(
        (query: { where: Record<string, unknown> }) =>
          Promise.resolve(isBehind(query) ? behind.length : ahead.length),
      );
      prismaMock.eventRegistration.findMany.mockImplementation((query: Query) =>
        Promise.resolve(
          (isBehind(query) ? behind : ahead).slice(
            query.skip,
            query.skip + query.take,
          ),
        ),
      );
    });

    // clearAllMocks keeps implementations, so these would leak into later tests.
    afterEach(() => {
      prismaMock.eventRegistration.count.mockReset();
      prismaMock.eventRegistration.findMany.mockReset();
    });

    it("reads both counts and both slices from one repeatable-read snapshot", async () => {
      let isInSnapshot = false;
      const readsInSnapshot: boolean[] = [];
      prismaMock.withTransaction.mockImplementationOnce(
        async (fn: () => Promise<unknown>) => {
          isInSnapshot = true;
          try {
            return await fn();
          } finally {
            isInSnapshot = false;
          }
        },
      );
      prismaMock.eventRegistration.count.mockImplementation(
        (query: { where: Record<string, unknown> }) => {
          readsInSnapshot.push(isInSnapshot);
          return Promise.resolve(
            isBehind(query) ? behind.length : ahead.length,
          );
        },
      );
      prismaMock.eventRegistration.findMany.mockImplementation(
        (query: Query) => {
          readsInSnapshot.push(isInSnapshot);
          return Promise.resolve(
            (isBehind(query) ? behind : ahead).slice(
              query.skip,
              query.skip + query.take,
            ),
          );
        },
      );

      await service.myRegistrations(7, 1, 12);

      expect(prismaMock.withTransaction).toHaveBeenCalledWith(
        expect.any(Function),
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      expect(readsInSnapshot).toEqual([true, true, true, true]);
    });

    it("puts every booking still ahead on page one, then the record", async () => {
      const first = await service.myRegistrations(7, 1, 12);

      expect(first.items.map((item) => item.id)).toEqual([
        "EV-A1",
        "EV-A2",
        "EV-A3",
        ...behind.slice(0, 9).map((row) => row.id),
      ]);
      expect(first.page_info).toEqual({
        total: 17,
        page: 1,
        limit: 12,
        has_more: true,
      });
      expect(prismaMock.eventRegistration.findMany).toHaveBeenCalledWith(
        containing({
          orderBy: [{ event: { starts_at: "asc" } }, { id: "asc" }],
        }),
      );
    });

    it("sends no reads for a shopper with no bookings", async () => {
      prismaMock.eventRegistration.count.mockResolvedValue(0);

      const result = await service.myRegistrations(7, 1, 12);

      expect(result.items).toEqual([]);
      expect(result.page_info).toEqual({
        total: 0,
        page: 1,
        limit: 12,
        has_more: false,
      });
      expect(prismaMock.eventRegistration.findMany).not.toHaveBeenCalled();
    });

    it("sends no reads for a page past both lists", async () => {
      const beyond = await service.myRegistrations(7, 5, 12);

      expect(beyond.items).toEqual([]);
      expect(beyond.page_info.has_more).toBe(false);
      expect(prismaMock.eventRegistration.findMany).not.toHaveBeenCalled();
    });

    it("carries on through the record across the page boundary", async () => {
      const second = await service.myRegistrations(7, 2, 12);

      expect(second.items.map((item) => item.id)).toEqual(
        behind.slice(9).map((row) => row.id),
      );
      expect(second.page_info.has_more).toBe(false);
      // Page two never reads the ahead list, which page one already used up.
      expect(prismaMock.eventRegistration.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.eventRegistration.findMany).toHaveBeenCalledWith(
        containing({
          orderBy: [{ event: { starts_at: "desc" } }, { id: "asc" }],
          skip: 9,
          take: 12,
        }),
      );
    });
  });

  it("reads a visitor's bookings for many events in one query, null where there is none", async () => {
    prismaMock.eventRegistration.findMany.mockResolvedValue([
      registrationRow({ id: "EV-2", event_id: 2, event: eventRow({ id: 2 }) }),
    ]);

    const found = await service.registrationsFor(7, [1, 2]);

    expect(found.get(1)).toBeNull();
    expect(found.get(2)?.id).toBe("EV-2");
    expect(prismaMock.eventRegistration.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.eventRegistration.findMany).toHaveBeenCalledWith(
      containing({ where: { user_id: 7, event_id: { in: [1, 2] } } }),
    );
  });

  it("answers a signed-out visitor with no bookings and no query", async () => {
    const found = await service.registrationsFor(null, [1, 2]);

    expect([...found]).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(prismaMock.eventRegistration.findMany).not.toHaveBeenCalled();
  });

  it("refuses a seat request without the terms ticked, before touching the event", async () => {
    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: false }),
    ).rejects.toThrow("Please agree to the terms to continue.");
    expect(prismaMock.event.findUnique).not.toHaveBeenCalled();
  });

  it("answers a double-submitted first request as a conflict, not a server error", async () => {
    prismaMock.eventRegistration.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );

    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("takes no seats for a request and emails both sides", async () => {
    const registration = await service.register(1, {
      event_id: 1,
      seats: 2,
      accepted_terms: true,
    });

    // The studio's approval takes the seats; a request only waits for it.
    expect(prismaMock.event.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.event.update).not.toHaveBeenCalled();
    expect(prismaMock.eventRegistration.create).toHaveBeenCalledWith(
      containing({
        data: containing({
          id: expect.stringMatching(/^EV-/),
          seats: 2,
          total: 3600,
          status: RegistrationStatus.PENDING,
        }),
      }),
    );
    expect(mailMock.enqueue).toHaveBeenCalledTimes(2);
    expect(registration.can_cancel).toBe(true);
  });

  it("reuses a cancelled row, predicated on the status it read", async () => {
    prismaMock.eventRegistration.findUnique.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CANCELLED }),
    );
    prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
      registrationRow(),
    );

    await service.register(1, { event_id: 1, seats: 1, accepted_terms: true });

    expect(prismaMock.eventRegistration.create).not.toHaveBeenCalled();
    expect(prismaMock.eventRegistration.updateMany).toHaveBeenCalledWith(
      containing({
        where: { id: "EV-1", status: RegistrationStatus.CANCELLED },
        data: containing({
          status: RegistrationStatus.PENDING,
          seats: 1,
          cancelled_at: null,
          created_at: expect.any(Date) as Date,
        }),
      }),
    );
  });

  it("refuses the rebooking that loses the race for a cancelled row", async () => {
    prismaMock.eventRegistration.findUnique.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CANCELLED }),
    );
    prismaMock.eventRegistration.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("blocks duplicate, full, closed and oversized requests", async () => {
    prismaMock.eventRegistration.findUnique.mockResolvedValue(
      registrationRow(),
    );
    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toThrow("already have a seat request");

    prismaMock.eventRegistration.findUnique.mockResolvedValue(null);
    await expect(
      service.register(1, { event_id: 1, seats: 4, accepted_terms: true }),
    ).rejects.toThrow("Only 3 seats left");

    prismaMock.event.findUnique.mockResolvedValue(
      eventRow({ available_seats: 0 }),
    );
    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toThrow("This event is full");
    expect(prismaMock.event.updateMany).not.toHaveBeenCalled();

    prismaMock.event.findUnique.mockResolvedValue(
      eventRow({ starts_at: new Date(Date.now() - 1000) }),
    );
    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toThrow("closed");

    await expect(
      service.register(1, { event_id: 1, seats: 9, accepted_terms: true }),
    ).rejects.toThrow("between 1 and 4");
  });

  it("says registrations have closed for an evening that was called off", async () => {
    prismaMock.event.findUnique.mockResolvedValue(
      eventRow({ status: EventStatus.CANCELLED }),
    );

    await expect(
      service.register(1, { event_id: 1, seats: 1, accepted_terms: true }),
    ).rejects.toThrow("Registrations for this event have closed");
    expect(prismaMock.eventRegistration.create).not.toHaveBeenCalled();
  });

  it("asks for exactly the free seats, since pending requests hold none", async () => {
    prismaMock.event.findUnique.mockResolvedValue(
      eventRow({ available_seats: 2 }),
    );

    await expect(
      service.register(1, { event_id: 1, seats: 2, accepted_terms: true }),
    ).resolves.toMatchObject({ status: RegistrationStatus.PENDING });
  });

  describe("applyStatus", () => {
    beforeEach(() => {
      prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
        registrationRow({ status: RegistrationStatus.CONFIRMED }),
      );
    });

    it.each([RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED])(
      "takes the seats with a conditional decrement when a request moves to %s",
      async (next) => {
        await service.applyStatus(registrationRow() as never, next);

        expect(prismaMock.event.updateMany).toHaveBeenCalledWith({
          where: {
            id: 1,
            status: EventStatus.PUBLISHED,
            available_seats: { gte: 2 },
          },
          data: { available_seats: { decrement: 2 } },
        });
        expect(prismaMock.event.update).not.toHaveBeenCalled();
      },
    );

    it("refuses an approval that would overbook and names the free seats", async () => {
      prismaMock.event.updateMany.mockResolvedValue({ count: 0 });
      prismaMock.event.findUnique.mockResolvedValue({
        status: EventStatus.PUBLISHED,
        available_seats: 1,
      });

      await expect(
        service.applyStatus(
          registrationRow() as never,
          RegistrationStatus.APPROVED,
        ),
      ).rejects.toThrow("Not enough seats left: 2 asked, 1 free");
      expect(
        prismaMock.eventRegistration.findUniqueOrThrow,
      ).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("refuses an approval once the evening is no longer published", async () => {
      prismaMock.event.updateMany.mockResolvedValue({ count: 0 });
      prismaMock.event.findUnique.mockResolvedValue({
        status: EventStatus.CANCELLED,
        available_seats: 8,
      });

      await expect(
        service.applyStatus(
          registrationRow() as never,
          RegistrationStatus.CONFIRMED,
        ),
      ).rejects.toThrow("This event is no longer open");
    });

    it("gives no seats back when a pending request is turned down", async () => {
      prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
        registrationRow({ status: RegistrationStatus.REJECTED }),
      );

      await service.applyStatus(
        registrationRow() as never,
        RegistrationStatus.REJECTED,
        "Full",
      );

      expect(prismaMock.event.update).not.toHaveBeenCalled();
      expect(prismaMock.event.updateMany).not.toHaveBeenCalled();
    });

    it("neither takes nor gives seats when an approved place is confirmed", async () => {
      await service.applyStatus(
        registrationRow({ status: RegistrationStatus.APPROVED }) as never,
        RegistrationStatus.CONFIRMED,
      );

      expect(prismaMock.event.update).not.toHaveBeenCalled();
      expect(prismaMock.event.updateMany).not.toHaveBeenCalled();
    });
  });

  it("gives back no seats when a guest withdraws a pending request", async () => {
    prismaMock.eventRegistration.findFirst.mockResolvedValue(registrationRow());
    prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CANCELLED }),
    );

    await service.cancel(1, "EV-1", null);

    expect(prismaMock.event.update).not.toHaveBeenCalled();
    expect(prismaMock.eventRegistration.updateMany).toHaveBeenCalledWith(
      containing({
        where: { id: "EV-1", status: RegistrationStatus.PENDING },
      }),
    );
  });

  it("returns seats on customer cancellation before confirmation", async () => {
    prismaMock.eventRegistration.findFirst.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.APPROVED }),
    );
    prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CANCELLED }),
    );

    await service.cancel(1, "EV-1", "Can't make it");

    expect(prismaMock.event.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { available_seats: { increment: 2 } },
    });
    expect(prismaMock.eventRegistration.updateMany).toHaveBeenCalledWith(
      containing({
        where: { id: "EV-1", status: RegistrationStatus.APPROVED },
        data: containing({
          status: RegistrationStatus.CANCELLED,
          cancel_reason: "Can't make it",
        }),
      }),
    );
  });

  it("keeps a paid seat final and refuses any seat once the event has started", async () => {
    prismaMock.eventRegistration.findFirst.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CONFIRMED }),
    );
    await expect(service.cancel(1, "EV-1", null)).rejects.toThrow(
      PAID_SEAT_FINAL,
    );

    prismaMock.eventRegistration.findFirst.mockResolvedValue(
      registrationRow({
        event: eventRow({ starts_at: new Date(Date.now() - 1000) }),
      }),
    );
    await expect(service.cancel(1, "EV-1", null)).rejects.toThrow(
      "no longer be cancelled",
    );
    expect(prismaMock.eventRegistration.updateMany).not.toHaveBeenCalled();
  });

  it("lets a confirmed free seat go before the event", async () => {
    prismaMock.eventRegistration.findFirst.mockResolvedValue(
      registrationRow({
        status: RegistrationStatus.CONFIRMED,
        unit_price: 0,
        total: 0,
      }),
    );
    prismaMock.eventRegistration.findUniqueOrThrow.mockResolvedValue(
      registrationRow({ status: RegistrationStatus.CANCELLED, total: 0 }),
    );

    await service.cancel(1, "EV-1", null);
    expect(prismaMock.eventRegistration.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "EV-1", status: RegistrationStatus.CONFIRMED },
      }),
    );
  });

  it("keeps relevance order for searches and filters by type", async () => {
    searchMock.rankEvents.mockResolvedValue([2, 1]);
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.event.count.mockResolvedValue(0);

    await service.list({ search: "poetry", event_type: "OPEN_MIC" });

    expect(prismaMock.event.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({
          id: { in: [2, 1] },
          event_type: "OPEN_MIC",
          status: EventStatus.PUBLISHED,
        }),
      }),
    );
  });
});
