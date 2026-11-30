import { Test } from "@nestjs/testing";
import { Prisma, RegistrationStatus } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailService } from "@/mail/mail.service";
import { LockNamespace } from "@/prisma/lock";
import { PrismaService } from "@/prisma/prisma.service";
import { addDays, fromWallClock } from "./schedule";
import {
  aheadBookingWhere,
  MAX_PENDING_BOOKINGS,
  PAID_SESSION_FINAL,
  WorkshopsService,
} from "./workshops.service";

const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const prismaMock = {
  withTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  afterCommit: vi.fn((fn: () => Promise<void> | void) => Promise.resolve(fn())),
  lock: vi.fn(),
  $executeRaw: vi.fn(),
  workshopConfig: { findMany: vi.fn(), findFirst: vi.fn() },
  workshopBlackout: { findMany: vi.fn() },
  workshopBookingSlot: { findMany: vi.fn(), deleteMany: vi.fn() },
  workshopBooking: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
  },
  user: { findUnique: vi.fn() },
};
const mailMock = { enqueue: vi.fn() };

const config = {
  id: 1,
  slug: "open-studio",
  name: "Open Studio",
  description: null,
  image_url: null,
  is_active: true,
  timezone: "Asia/Kolkata",
  opening_minutes: 780,
  closing_minutes: 1140,
  slot_minutes: 60,
  capacity_per_slot: 6,
  booking_window_days: 60,
  slot_span_days: 7,
  closed_weekdays: [1],
  created_at: new Date(),
  updated_at: new Date(),
  tiers: [
    {
      id: 1,
      config_id: 1,
      hours: 1,
      price_per_person: 950,
      pieces_per_person: 1,
    },
    {
      id: 2,
      config_id: 1,
      hours: 2,
      price_per_person: 1700,
      pieces_per_person: 2,
    },
  ],
};

function nextSunday(): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + ((7 - date.getUTCDay()) % 7 || 7) + 7);
  return date.toISOString().slice(0, 10);
}

function bookingRow(overrides: Record<string, unknown> = {}) {
  const starts_at = fromWallClock(nextSunday(), 14 * 60, config.timezone);
  const second = fromWallClock(nextSunday(), 17 * 60, config.timezone);
  return {
    id: "WS-1",
    config_id: 1,
    user_id: 1,
    starts_at,
    ends_at: new Date(second.getTime() + 3_600_000),
    slots: [
      { starts_at, ends_at: new Date(starts_at.getTime() + 3_600_000) },
      { starts_at: second, ends_at: new Date(second.getTime() + 3_600_000) },
    ],
    hours: 2,
    participants: 2,
    price_per_person: 1700,
    pieces_per_person: 2,
    subtotal: 3400,
    discount: 0,
    total: 3400,
    status: RegistrationStatus.PENDING,
    note: null,
    cancel_reason: null,
    cancelled_by: null,
    approved_at: null,
    confirmed_at: null,
    rejected_at: null,
    cancelled_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    config,
    ...overrides,
  };
}

describe("aheadBookingWhere", () => {
  const now = new Date("2026-09-12T12:00:00Z");
  const where = aheadBookingWhere(now) as {
    status: { in: RegistrationStatus[] };
    ends_at: { gt: Date };
  };

  // The shop's toBookingGroup in features/workshops/types.ts: closed is past, else the last hour decides.
  function shopGroup(status: RegistrationStatus, endsAt: Date) {
    const isClosed =
      status === RegistrationStatus.CANCELLED ||
      status === RegistrationStatus.REJECTED;
    if (isClosed) return "past";
    return endsAt > now ? "upcoming" : "past";
  }

  const endings = {
    ended: new Date("2026-09-12T11:00:00Z"),
    endingNow: now,
    ahead: new Date("2026-09-12T13:00:00Z"),
  };
  const rows = Object.values(RegistrationStatus).flatMap((status) =>
    Object.entries(endings).map(([label, endsAt]) => ({
      label: `${status} · ${label}`,
      status,
      endsAt,
    })),
  );

  it.each(rows)("sorts $label the way the shop groups it", (row) => {
    const isAhead =
      where.status.in.includes(row.status) && row.endsAt > where.ends_at.gt;
    expect(isAhead).toBe(shopGroup(row.status, row.endsAt) === "upcoming");
  });
});

describe("WorkshopsService", () => {
  let service: WorkshopsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    prismaMock.workshopConfig.findFirst.mockResolvedValue(config);
    prismaMock.workshopBlackout.findMany.mockResolvedValue([]);
    prismaMock.workshopBooking.findMany.mockResolvedValue([]);
    prismaMock.workshopBookingSlot.findMany.mockResolvedValue([]);
    prismaMock.workshopBookingSlot.deleteMany.mockResolvedValue({ count: 2 });
    prismaMock.workshopBooking.create.mockResolvedValue(bookingRow());
    prismaMock.workshopBooking.update.mockResolvedValue(bookingRow());
    prismaMock.workshopBooking.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.workshopBooking.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue({
      email: "maya@example.com",
      name: "Maya",
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        WorkshopsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MailService, useValue: mailMock },
      ],
    }).compile();
    service = moduleRef.get(WorkshopsService);
  });

  it("books the chosen hours under an advisory lock and emails both sides", async () => {
    const day = nextSunday();
    const first = fromWallClock(day, 14 * 60, config.timezone);
    const second = fromWallClock(addDays(day, 2), 17 * 60, config.timezone);

    const booking = await service.book(1, {
      accepted_terms: true,
      config_slug: "open-studio",
      slot_starts: [second, first],
      hours: 2,
      participants: 2,
    });

    expect(prismaMock.lock).toHaveBeenCalledWith(
      LockNamespace.WORKSHOP_CONFIG,
      1,
    );
    expect(prismaMock.workshopBooking.create).toHaveBeenCalledWith(
      containing({
        data: containing({
          id: matching(/^WS-/),
          hours: 2,
          participants: 2,
          price_per_person: 1700,
          subtotal: 3400,
          total: 3400,
          starts_at: first,
          ends_at: new Date(second.getTime() + 3_600_000),
          slots: {
            create: [
              {
                starts_at: first,
                ends_at: new Date(first.getTime() + 3_600_000),
              },
              {
                starts_at: second,
                ends_at: new Date(second.getTime() + 3_600_000),
              },
            ],
          },
        }),
      }),
    );
    expect(mailMock.enqueue).toHaveBeenCalledTimes(2);
    expect(booking.slots).toHaveLength(2);
    expect(booking.can_cancel).toBe(true);
  });

  it("counts only accepted bookings toward the wheels, so pending requests hold none", async () => {
    const first = fromWallClock(nextSunday(), 14 * 60, config.timezone);

    await service.book(1, {
      accepted_terms: true,
      config_slug: "open-studio",
      slot_starts: [first],
      hours: 1,
      participants: 6,
    });

    expect(prismaMock.workshopBookingSlot.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({
          booking: containing({
            status: {
              in: [RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED],
            },
          }),
        }),
      }),
    );
    expect(prismaMock.workshopBooking.create).toHaveBeenCalledTimes(1);
  });

  it("refuses a request once the guest has the most sessions waiting on the studio", async () => {
    prismaMock.workshopBooking.count.mockResolvedValue(MAX_PENDING_BOOKINGS);

    await expect(
      service.book(1, {
        accepted_terms: true,
        config_slug: "open-studio",
        slot_starts: [fromWallClock(nextSunday(), 14 * 60, config.timezone)],
        hours: 1,
        participants: 1,
      }),
    ).rejects.toThrow(
      `You already have ${MAX_PENDING_BOOKINGS} sessions waiting for the studio`,
    );
    // Only requests still ahead count, so last month's unanswered ones never lock a guest out.
    expect(prismaMock.workshopBooking.count).toHaveBeenCalledWith({
      where: {
        user_id: 1,
        status: RegistrationStatus.PENDING,
        starts_at: { gte: expect.any(Date) as Date },
      },
    });
    expect(prismaMock.workshopBooking.create).not.toHaveBeenCalled();
    expect(mailMock.enqueue).not.toHaveBeenCalled();
  });

  it("still takes a request one below the pending cap", async () => {
    prismaMock.workshopBooking.count.mockResolvedValue(
      MAX_PENDING_BOOKINGS - 1,
    );

    await service.book(1, {
      accepted_terms: true,
      config_slug: "open-studio",
      slot_starts: [fromWallClock(nextSunday(), 14 * 60, config.timezone)],
      hours: 1,
      participants: 1,
    });

    expect(prismaMock.workshopBooking.create).toHaveBeenCalledTimes(1);
  });

  describe("applyStatus", () => {
    beforeEach(() => {
      prismaMock.workshopBooking.findUniqueOrThrow.mockResolvedValue(
        bookingRow({ status: RegistrationStatus.APPROVED }),
      );
    });

    it.each([RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED])(
      "checks the wheels under the studio lock when a request moves to %s",
      async (next) => {
        await service.applyStatus(bookingRow() as never, next, null, "ADMIN");

        expect(prismaMock.lock).toHaveBeenCalledWith(
          LockNamespace.WORKSHOP_CONFIG,
          1,
        );
        // Measured against accepted bookings only; the pending request itself is not one.
        expect(prismaMock.workshopBookingSlot.findMany).toHaveBeenCalledWith(
          containing({
            where: containing({
              booking: {
                config_id: 1,
                status: {
                  in: [
                    RegistrationStatus.APPROVED,
                    RegistrationStatus.CONFIRMED,
                  ],
                },
              },
            }),
          }),
        );
        expect(
          prismaMock.lock.mock.invocationCallOrder[0] ?? Infinity,
        ).toBeLessThan(
          prismaMock.workshopBooking.updateMany.mock.invocationCallOrder[0] ??
            0,
        );
        expect(prismaMock.workshopBooking.updateMany).toHaveBeenCalledWith(
          containing({
            where: { id: "WS-1", status: RegistrationStatus.PENDING },
            data: containing({ status: next }),
          }),
        );
      },
    );

    it("refuses an approval when another accepted booking fills one of its hours", async () => {
      const row = bookingRow();
      const second = row.slots[1]!;
      prismaMock.workshopBookingSlot.findMany.mockResolvedValue([
        {
          starts_at: second.starts_at,
          ends_at: second.ends_at,
          booking: { participants: 5 },
        },
      ]);

      await expect(
        service.applyStatus(
          row as never,
          RegistrationStatus.APPROVED,
          null,
          "ADMIN",
        ),
      ).rejects.toThrow(
        "Can't accept this booking: not enough wheels free for one of those hours",
      );
      expect(prismaMock.workshopBooking.updateMany).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("accepts a request whose hours are already inside the lead time or on a closed day", async () => {
      // An hour from now is inside the booking lead time, and a Monday is a closed weekday.
      const soon = new Date(Date.now() + 3_600_000);
      soon.setUTCMinutes(0, 0, 0);
      const row = bookingRow({
        starts_at: soon,
        ends_at: new Date(soon.getTime() + 3_600_000),
        hours: 1,
        slots: [
          { starts_at: soon, ends_at: new Date(soon.getTime() + 3_600_000) },
        ],
      });

      await expect(
        service.applyStatus(
          row as never,
          RegistrationStatus.CONFIRMED,
          null,
          "ADMIN",
        ),
      ).resolves.toBeDefined();
      // Capacity is the only rule re-checked; the calendar was checked when the request came in.
      expect(prismaMock.workshopBlackout.findMany).not.toHaveBeenCalled();
      expect(prismaMock.workshopBooking.updateMany).toHaveBeenCalledTimes(1);
    });

    it("takes no lock and checks no wheels when an accepted booking is confirmed", async () => {
      await service.applyStatus(
        bookingRow({ status: RegistrationStatus.APPROVED }) as never,
        RegistrationStatus.CONFIRMED,
        null,
        "ADMIN",
      );

      expect(prismaMock.lock).not.toHaveBeenCalled();
      expect(prismaMock.workshopBookingSlot.findMany).not.toHaveBeenCalled();
    });

    it("turns a request down without checking the wheels", async () => {
      prismaMock.workshopBooking.findUniqueOrThrow.mockResolvedValue(
        bookingRow({ status: RegistrationStatus.REJECTED }),
      );
      prismaMock.workshopBookingSlot.findMany.mockResolvedValue([
        {
          starts_at: bookingRow().slots[0]!.starts_at,
          ends_at: bookingRow().slots[0]!.ends_at,
          booking: { participants: 6 },
        },
      ]);

      await service.applyStatus(
        bookingRow() as never,
        RegistrationStatus.REJECTED,
        "Full",
        "ADMIN",
      );

      expect(prismaMock.lock).not.toHaveBeenCalled();
      expect(prismaMock.workshopBooking.updateMany).toHaveBeenCalledWith(
        containing({
          data: containing({
            status: RegistrationStatus.REJECTED,
            cancel_reason: "Full",
          }),
        }),
      );
    });
  });

  it("refuses a booking without the terms ticked", async () => {
    await expect(
      service.book(1, {
        accepted_terms: false,
        config_slug: "open-studio",
        slot_starts: [fromWallClock(nextSunday(), 14 * 60, config.timezone)],
        hours: 1,
        participants: 1,
      }),
    ).rejects.toThrow("Please agree to the terms to continue.");
    expect(prismaMock.workshopBooking.create).not.toHaveBeenCalled();
  });

  it("rejects durations without a tier, wrong hour counts, wide spans and full hours", async () => {
    const day = nextSunday();
    const first = fromWallClock(day, 14 * 60, config.timezone);
    await expect(
      service.book(1, {
        accepted_terms: true,
        config_slug: "open-studio",
        slot_starts: [first],
        hours: 3,
        participants: 1,
      }),
    ).rejects.toThrow("Choose 1, 2 hour sessions");

    await expect(
      service.book(1, {
        accepted_terms: true,
        config_slug: "open-studio",
        slot_starts: [first],
        hours: 2,
        participants: 1,
      }),
    ).rejects.toThrow("Pick 2 hours");

    await expect(
      service.book(1, {
        accepted_terms: true,
        config_slug: "open-studio",
        slot_starts: [
          first,
          fromWallClock(addDays(day, 10), 14 * 60, config.timezone),
        ],
        hours: 2,
        participants: 1,
      }),
    ).rejects.toThrow("within 7 days");

    prismaMock.workshopBookingSlot.findMany.mockResolvedValue([
      {
        starts_at: first,
        ends_at: new Date(first.getTime() + 3_600_000),
        booking: { participants: 5 },
      },
    ]);
    await expect(
      service.book(1, {
        accepted_terms: true,
        config_slug: "open-studio",
        slot_starts: [first],
        hours: 1,
        participants: 2,
      }),
    ).rejects.toThrow("wheels");
    expect(prismaMock.workshopBooking.create).not.toHaveBeenCalled();
  });

  it("validates a YYYY-MM-DD window for availability", async () => {
    await expect(
      service.availability({
        config_slug: "open-studio",
        from: "tomorrow",
        days: 7,
      }),
    ).rejects.toThrow("YYYY-MM-DD");
    const days = await service.availability({
      config_slug: "open-studio",
      from: nextSunday(),
      days: 2,
    });
    expect(days).toHaveLength(2);
    expect(days[0]?.slots.length).toBe(6);
  });

  it("cancels before the session and refuses afterwards", async () => {
    prismaMock.workshopBooking.findFirst.mockResolvedValue(bookingRow());
    prismaMock.workshopBooking.findUniqueOrThrow.mockResolvedValue(
      bookingRow({ status: RegistrationStatus.CANCELLED }),
    );
    await service.cancel(1, "WS-1", "Sick");
    expect(prismaMock.workshopBooking.updateMany).toHaveBeenCalledWith(
      containing({
        where: { id: "WS-1", status: RegistrationStatus.PENDING },
        data: containing({
          status: RegistrationStatus.CANCELLED,
          cancel_reason: "Sick",
          cancelled_by: "USER",
        }),
      }),
    );

    prismaMock.workshopBooking.findFirst.mockResolvedValue(
      bookingRow({ starts_at: new Date(Date.now() - 3_600_000) }),
    );
    await expect(service.cancel(1, "WS-1", null)).rejects.toThrow(
      "no longer be cancelled",
    );
  });

  it("keeps a paid session final, and lets an unpaid or free one go before it starts", async () => {
    prismaMock.workshopBooking.findFirst.mockResolvedValue(
      bookingRow({ status: RegistrationStatus.CONFIRMED }),
    );
    await expect(service.cancel(1, "WS-1", null)).rejects.toThrow(
      PAID_SESSION_FINAL,
    );
    expect(prismaMock.workshopBooking.updateMany).not.toHaveBeenCalled();

    prismaMock.workshopBooking.findUniqueOrThrow.mockResolvedValue(
      bookingRow({ status: RegistrationStatus.CANCELLED }),
    );
    for (const row of [
      bookingRow({ status: RegistrationStatus.APPROVED }),
      bookingRow({ status: RegistrationStatus.CONFIRMED, total: 0 }),
    ]) {
      prismaMock.workshopBooking.findFirst.mockResolvedValue(row);
      await service.cancel(1, "WS-1", null);
    }
    expect(prismaMock.workshopBooking.updateMany).toHaveBeenCalledTimes(2);
  });

  it("offers cancelling only while nothing is paid and the session is ahead", async () => {
    const past = new Date(Date.now() - 3_600_000);
    const cases: [Parameters<typeof bookingRow>[0], boolean][] = [
      [{ status: RegistrationStatus.PENDING }, true],
      [{ status: RegistrationStatus.APPROVED }, true],
      [{ status: RegistrationStatus.CONFIRMED }, false],
      [{ status: RegistrationStatus.CONFIRMED, total: 0 }, true],
      [
        { status: RegistrationStatus.CONFIRMED, total: 0, starts_at: past },
        false,
      ],
      [{ status: RegistrationStatus.APPROVED, starts_at: past }, false],
      [{ status: RegistrationStatus.CANCELLED }, false],
    ];
    for (const [overrides, expected] of cases) {
      prismaMock.workshopBooking.findFirst.mockResolvedValueOnce(
        bookingRow(overrides),
      );
      const booking = await service.bookingById(1, "WS-1");
      expect(booking.can_cancel).toBe(expected);
    }
  });
  describe("myBookings", () => {
    const ahead = Array.from({ length: 3 }, (_, index) =>
      bookingRow({ id: `WS-A${index + 1}` }),
    );
    const behind = Array.from({ length: 14 }, (_, index) =>
      bookingRow({
        id: `WS-P${index + 1}`,
        status: RegistrationStatus.CANCELLED,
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
      prismaMock.workshopBooking.count.mockImplementation(
        (query: { where: Record<string, unknown> }) =>
          Promise.resolve(isBehind(query) ? behind.length : ahead.length),
      );
      prismaMock.workshopBooking.findMany.mockImplementation((query: Query) =>
        Promise.resolve(
          (isBehind(query) ? behind : ahead).slice(
            query.skip,
            query.skip + query.take,
          ),
        ),
      );
    });

    // clearAllMocks keeps implementations, so restore the shared default afterwards.
    afterEach(() => {
      prismaMock.workshopBooking.count.mockReset();
      prismaMock.workshopBooking.findMany.mockReset();
      prismaMock.workshopBooking.findMany.mockResolvedValue([]);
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
      prismaMock.workshopBooking.count.mockImplementation(
        (query: { where: Record<string, unknown> }) => {
          readsInSnapshot.push(isInSnapshot);
          return Promise.resolve(
            isBehind(query) ? behind.length : ahead.length,
          );
        },
      );
      prismaMock.workshopBooking.findMany.mockImplementation((query: Query) => {
        readsInSnapshot.push(isInSnapshot);
        return Promise.resolve(
          (isBehind(query) ? behind : ahead).slice(
            query.skip,
            query.skip + query.take,
          ),
        );
      });

      await service.myBookings(7, 1, 12);

      expect(prismaMock.withTransaction).toHaveBeenCalledWith(
        expect.any(Function),
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      expect(readsInSnapshot).toEqual([true, true, true, true]);
    });

    it("puts every session still ahead on page one, then the record", async () => {
      const first = await service.myBookings(7, 1, 12);

      expect(first.items.map((item) => item.id)).toEqual([
        "WS-A1",
        "WS-A2",
        "WS-A3",
        ...behind.slice(0, 9).map((row) => row.id),
      ]);
      expect(first.page_info).toEqual({
        total: 17,
        page: 1,
        limit: 12,
        has_more: true,
      });
      expect(prismaMock.workshopBooking.findMany).toHaveBeenCalledWith(
        containing({ orderBy: [{ starts_at: "asc" }, { id: "asc" }] }),
      );
    });

    it("carries on through the record across the page boundary", async () => {
      const second = await service.myBookings(7, 2, 12);

      expect(second.items.map((item) => item.id)).toEqual(
        behind.slice(9).map((row) => row.id),
      );
      expect(second.page_info.has_more).toBe(false);
      expect(prismaMock.workshopBooking.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.workshopBooking.findMany).toHaveBeenCalledWith(
        containing({
          orderBy: [{ starts_at: "desc" }, { id: "asc" }],
          skip: 9,
          take: 12,
        }),
      );
    });

    it("sends no reads for a shopper with no sessions", async () => {
      prismaMock.workshopBooking.count.mockResolvedValue(0);

      const result = await service.myBookings(7, 1, 12);

      expect(result.items).toEqual([]);
      expect(result.page_info).toEqual({
        total: 0,
        page: 1,
        limit: 12,
        has_more: false,
      });
      expect(prismaMock.workshopBooking.findMany).not.toHaveBeenCalled();
    });

    it("sends no reads for a page past both lists", async () => {
      const beyond = await service.myBookings(7, 5, 12);

      expect(beyond.items).toEqual([]);
      expect(beyond.page_info.has_more).toBe(false);
      expect(prismaMock.workshopBooking.findMany).not.toHaveBeenCalled();
    });
  });
});
