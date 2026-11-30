import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "@/config/env";
import { MailService } from "@/mail/mail.service";
import { LockNamespace } from "@/prisma/lock";
import { PrismaService } from "@/prisma/prisma.service";
import {
  addDays,
  fromWallClock,
  toWallClock,
} from "@/features/workshops/schedule";
import { VISIT_SLOT_MINUTES, VisitsService } from "./visits.service";
import type { StudioVisitInput } from "./visits.type";

// Vitest matchers are typed `any`; narrowing keeps the lint rule honest.
const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);

const prismaMock = {
  withTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  lock: vi.fn(),
  workshopConfig: { findFirst: vi.fn() },
  workshopBlackout: { findMany: vi.fn() },
  studioVisit: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    updateManyAndReturn: vi.fn(),
  },
};
const mailMock = { enqueue: vi.fn<MailService["enqueue"]>() };

const NOW = new Date("2026-09-17T03:30:00.000Z");
const STUDIO = {
  timezone: "Asia/Kolkata",
  opening_minutes: 720,
  closing_minutes: 1140,
  closed_weekdays: [],
};

// A window two days out, on the opening grid, well clear of the lead time.
function window(offsetDays = 2, index = 0): Date {
  const today = toWallClock(NOW, STUDIO.timezone).date;
  return fromWallClock(
    addDays(today, offsetDays),
    STUDIO.opening_minutes + index * VISIT_SLOT_MINUTES,
    STUDIO.timezone,
  );
}

function input(overrides: Partial<StudioVisitInput> = {}): StudioVisitInput {
  return {
    starts_at: window(),
    name: "Maya",
    phone: "+91 91234-56789",
    ...overrides,
  };
}

describe("VisitsService", () => {
  let service: VisitsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    prismaMock.workshopConfig.findFirst.mockResolvedValue(STUDIO);
    prismaMock.workshopBlackout.findMany.mockResolvedValue([]);
    prismaMock.studioVisit.findMany.mockResolvedValue([]);
    prismaMock.studioVisit.findFirst.mockResolvedValue(null);
    const moduleRef = await Test.createTestingModule({
      providers: [
        VisitsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MailService, useValue: mailMock },
      ],
    }).compile();
    service = moduleRef.get(VisitsService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes the studio's own hours, in half-hour windows, one visitor each", async () => {
    await expect(service.config()).resolves.toMatchObject({
      timezone: "Asia/Kolkata",
      opening_minutes: 720,
      closing_minutes: 1140,
      slot_minutes: VISIT_SLOT_MINUTES,
      capacity_per_slot: 1,
    });
  });

  it("falls back to sensible hours when no wheel session is configured", async () => {
    prismaMock.workshopConfig.findFirst.mockResolvedValue(null);

    await expect(service.config()).resolves.toMatchObject({
      timezone: "Asia/Kolkata",
      capacity_per_slot: 1,
    });
  });

  it("lays the day out in half hours between opening and closing", async () => {
    const days = await service.availability(null, 1);

    expect(days).toHaveLength(1);
    // 12:00 to 19:00 in half hours.
    expect(days[0]?.windows).toHaveLength(14);
  });

  it("turns away a date it cannot read instead of failing on it", async () => {
    // An omitted argument arrives as undefined and means today, like null.
    await expect(service.availability(undefined, 1)).resolves.toHaveLength(1);
    await expect(service.availability("today", 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.availability("2026-13-40", 1)).rejects.toThrow(
      "from must be a YYYY-MM-DD date",
    );
  });

  it("leaves a window open while the request on it waits for the studio", async () => {
    await service.availability(null, 1);

    expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({ cancelled_at: null, approved_at: { not: null } }),
      }),
    );
  });

  it("closes a window someone has already taken", async () => {
    const taken = window(1, 0);
    prismaMock.studioVisit.findMany.mockResolvedValue([
      {
        starts_at: taken,
        ends_at: new Date(taken.getTime() + VISIT_SLOT_MINUTES * 60_000),
      },
    ]);

    const days = await service.availability(
      toWallClock(taken, STUDIO.timezone).date,
      1,
    );
    const match = days[0]?.windows.find(
      (slot) => slot.starts_at.getTime() === taken.getTime(),
    );

    expect(match?.is_available).toBe(false);
    expect(match?.reason).toBe("Fully booked");
  });

  describe("book", () => {
    function created(email = "maya@example.com") {
      const starts = window();
      return {
        id: "visit1",
        starts_at: starts,
        ends_at: new Date(starts.getTime() + VISIT_SLOT_MINUTES * 60_000),
        name: "Maya",
        phone: "9123456789",
        note: null,
        approved_at: null,
        cancelled_at: null,
        user_id: 7,
        created_at: NOW,
        user: { email },
      };
    }

    it("files an unapproved request and tells both the visitor and the studio", async () => {
      const withUser = created();
      prismaMock.studioVisit.create.mockResolvedValue(withUser);
      const row: Record<string, unknown> = { ...withUser };
      delete row.user;
      env.BUSINESS_EMAIL = "studio@example.com";

      try {
        await expect(service.book(input(), 7)).resolves.toEqual(row);
      } finally {
        env.BUSINESS_EMAIL = undefined;
      }

      const call = prismaMock.studioVisit.create.mock.calls[0]?.[0] as {
        data: Record<string, unknown>;
      };
      expect(call.data).toMatchObject({ phone: "9123456789", user_id: 7 });
      expect(call.data).not.toHaveProperty("approved_at");
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({
          to: "maya@example.com",
          subject: expect.stringContaining("Studio visit requested") as string,
        }),
      );
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({
          to: "studio@example.com",
          subject: expect.stringContaining("Studio visit request ·") as string,
        }),
      );
    });

    it("refuses a window an approved visit already holds", async () => {
      const starts = window();
      prismaMock.studioVisit.findMany.mockResolvedValue([
        {
          starts_at: starts,
          ends_at: new Date(starts.getTime() + VISIT_SLOT_MINUTES * 60_000),
        },
      ]);

      await expect(service.book(input(), 7)).rejects.toThrow(
        "That window is taken, pick another",
      );
      expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
        containing({
          where: containing({
            cancelled_at: null,
            approved_at: { not: null },
          }),
        }),
      );
      expect(prismaMock.studioVisit.create).not.toHaveBeenCalled();
    });

    it("lets a request in beside someone else's pending one", async () => {
      // Pending requests are filtered out by the occupant query, so nothing comes back.
      prismaMock.studioVisit.create.mockResolvedValue(created());

      await expect(service.book(input(), 7)).resolves.toMatchObject({
        id: "visit1",
      });
      expect(prismaMock.studioVisit.create).toHaveBeenCalled();
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({ to: "maya@example.com" }),
      );
    });

    it("refuses a second live request from the same account under its lock", async () => {
      prismaMock.studioVisit.findFirst.mockResolvedValue({ id: "visit0" });

      await expect(service.book(input(), 7)).rejects.toThrow(
        "You already have a studio visit requested",
      );
      expect(prismaMock.lock).toHaveBeenCalledWith(
        LockNamespace.VISIT_REQUEST,
        7,
      );
      expect(prismaMock.lock.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.studioVisit.findFirst.mock.invocationCallOrder[0] ?? 0,
      );
      expect(prismaMock.studioVisit.findFirst).toHaveBeenCalledWith(
        containing({
          where: {
            user_id: 7,
            cancelled_at: null,
            ends_at: { gt: NOW },
          },
        }),
      );
      expect(prismaMock.studioVisit.create).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("refuses a time that is not on the half-hour grid", async () => {
      await expect(
        service.book(
          input({ starts_at: new Date(window().getTime() + 7 * 60_000) }),
          7,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prismaMock.studioVisit.create).not.toHaveBeenCalled();
    });

    it("refuses a time outside the studio's hours", async () => {
      const today = toWallClock(NOW, STUDIO.timezone).date;
      await expect(
        service.book(
          input({
            starts_at: fromWallClock(addDays(today, 2), 1140, STUDIO.timezone),
          }),
          7,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("refuses a phone number that is not ten Indian digits", async () => {
      await expect(
        service.book(input({ phone: "12345" }), 7),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe("approve", () => {
    const pending = {
      id: "VIS123",
      starts_at: window(),
      ends_at: new Date(window().getTime() + VISIT_SLOT_MINUTES * 60_000),
      name: "Maya",
      phone: "9123456789",
      note: null,
      approved_at: null,
      cancelled_at: null,
      user_id: 7,
      created_at: NOW,
    };

    beforeEach(() => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...pending,
        user: { email: "maya@example.com" },
      });
    });

    it("takes the window with a conditional update and mails the visitor", async () => {
      const approved = { ...pending, approved_at: NOW };
      prismaMock.studioVisit.updateManyAndReturn.mockResolvedValue([approved]);

      await expect(service.approve("VIS123")).resolves.toBe(approved);

      const call = prismaMock.studioVisit.updateManyAndReturn.mock
        .calls[0]?.[0] as { where: unknown; data: { approved_at: Date } };
      expect(call.where).toEqual({
        id: "VIS123",
        approved_at: null,
        cancelled_at: null,
      });
      expect(call.data.approved_at).toBeInstanceOf(Date);
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({
          to: "maya@example.com",
          subject: expect.stringContaining("Studio visit confirmed") as string,
        }),
      );
    });

    it("says another visit holds the window when the approved index refuses", async () => {
      prismaMock.studioVisit.updateManyAndReturn.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("unique", {
          code: "P2002",
          clientVersion: "7",
        }),
      );

      await expect(service.approve("VIS123")).rejects.toThrow(
        "Another visit is already approved for that window",
      );
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("passes other database failures through", async () => {
      prismaMock.studioVisit.updateManyAndReturn.mockRejectedValue(
        new Error("connection lost"),
      );

      await expect(service.approve("VIS123")).rejects.toThrow(
        "connection lost",
      );
    });

    it("asks for a refresh when the row moved between the read and the write", async () => {
      prismaMock.studioVisit.updateManyAndReturn.mockResolvedValue([]);

      await expect(service.approve("VIS123")).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("answers an approved visit as it stands without writing again", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...pending,
        approved_at: NOW,
        user: { email: "maya@example.com" },
      });

      const visit = await service.approve("VIS123");

      expect(visit).not.toHaveProperty("user");
      expect(prismaMock.studioVisit.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("refuses a cancelled visit", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...pending,
        cancelled_at: NOW,
        user: { email: "maya@example.com" },
      });

      await expect(service.approve("VIS123")).rejects.toThrow(
        "This visit was cancelled",
      );
      expect(prismaMock.studioVisit.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("refuses a window that has already begun", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...pending,
        starts_at: new Date(NOW.getTime() - 60_000),
        user: { email: "maya@example.com" },
      });

      await expect(service.approve("VIS123")).rejects.toThrow(
        "This window has already begun",
      );
      expect(prismaMock.studioVisit.updateManyAndReturn).not.toHaveBeenCalled();
    });

    it("answers not found for an unknown id", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue(null);

      await expect(service.approve("NOPE")).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe("cancel", () => {
    const visit = {
      id: "VIS123",
      starts_at: window(),
      ends_at: window(),
      name: "Maya",
      phone: "9123456789",
      note: null,
      approved_at: NOW,
      cancelled_at: null,
      user_id: 7,
      created_at: NOW,
    };

    it("stamps the cancellation and mails the visitor and the studio", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...visit,
        user: { email: "maya@example.com" },
      });
      const cancelled = { ...visit, cancelled_at: NOW };
      prismaMock.studioVisit.updateManyAndReturn.mockResolvedValue([cancelled]);
      env.BUSINESS_EMAIL = "studio@example.com";

      try {
        await expect(
          service.cancel("VIS123", "  The kiln is running  "),
        ).resolves.toBe(cancelled);
      } finally {
        env.BUSINESS_EMAIL = undefined;
      }

      // Predicated on the visit still being live.
      const call = prismaMock.studioVisit.updateManyAndReturn.mock
        .calls[0]?.[0] as {
        where: unknown;
        data: { cancelled_at: Date };
      };
      expect(call.where).toEqual({ id: "VIS123", cancelled_at: null });
      expect(call.data.cancelled_at).toBeInstanceOf(Date);
      expect(mailMock.enqueue).toHaveBeenCalledTimes(2);
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({
          to: "maya@example.com",
          html: expect.stringContaining("The kiln is running") as string,
        }),
      );
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({ to: "studio@example.com" }),
      );
    });

    it("stays quiet when a concurrent cancel got there first", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...visit,
        user: { email: "maya@example.com" },
      });
      // The other cancel stamped the row between this read and this write.
      prismaMock.studioVisit.updateManyAndReturn.mockResolvedValue([]);
      const settled = { ...visit, cancelled_at: NOW };
      prismaMock.studioVisit.findUniqueOrThrow.mockResolvedValue(settled);
      env.BUSINESS_EMAIL = "studio@example.com";

      try {
        await expect(service.cancel("VIS123", null)).resolves.toBe(settled);
      } finally {
        env.BUSINESS_EMAIL = undefined;
      }

      expect(prismaMock.studioVisit.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: "VIS123" },
      });
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("leaves an already cancelled window alone", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...visit,
        cancelled_at: NOW,
        user: { email: "maya@example.com" },
      });

      await service.cancel("VIS123", null);

      expect(prismaMock.studioVisit.updateManyAndReturn).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("stops counting a cancelled window as taken", async () => {
      prismaMock.studioVisit.findMany.mockResolvedValue([]);

      await service.availability(null, 1);

      expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
        containing({ where: containing({ cancelled_at: null }) }),
      );
    });

    it("hands back the visit without the joined account", async () => {
      prismaMock.studioVisit.findUnique.mockResolvedValue({
        ...visit,
        cancelled_at: NOW,
        user: { email: "maya@example.com" },
      });

      await expect(service.cancel("VIS123", null)).resolves.not.toHaveProperty(
        "user",
      );
    });
  });
});
