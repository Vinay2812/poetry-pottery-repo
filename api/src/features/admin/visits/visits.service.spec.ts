import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaService } from "@/prisma/prisma.service";
import { VisitsService } from "@/features/visits/visits.service";
import { AdminVisitsService } from "./visits.service";

const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);

const row = {
  id: "VIS123",
  starts_at: new Date("2026-09-20T06:30:00.000Z"),
  ends_at: new Date("2026-09-20T07:00:00.000Z"),
  name: "Maya",
  phone: "9123456789",
  note: null,
  approved_at: null,
  cancelled_at: null,
  user_id: 7,
  created_at: new Date("2026-09-17T00:00:00.000Z"),
  user: {
    id: 7,
    name: "Maya",
    email: "maya@example.com",
    image: null,
  },
};

const prismaMock = {
  studioVisit: { findMany: vi.fn(), count: vi.fn() },
};
const visitsMock = { approve: vi.fn(), cancel: vi.fn() };

describe("AdminVisitsService", () => {
  let service: AdminVisitsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    prismaMock.studioVisit.findMany.mockResolvedValue([row]);
    prismaMock.studioVisit.count.mockResolvedValue(1);
    const moduleRef = await Test.createTestingModule({
      providers: [
        AdminVisitsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: VisitsService, useValue: visitsMock },
      ],
    }).compile();
    service = moduleRef.get(AdminVisitsService);
  });

  it("reads as a day sheet, earliest window first", async () => {
    const result = await service.list({});

    expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
      containing({ orderBy: [{ starts_at: "asc" }, { id: "asc" }] }),
    );
    expect(result.page_info).toEqual({
      total: 1,
      page: 1,
      limit: 20,
      has_more: false,
    });
  });

  it("keeps cancelled windows out of the way unless they are asked for", async () => {
    await service.list({});
    expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
      containing({ where: { cancelled_at: null } }),
    );

    await service.list({ include_cancelled: true });
    expect(prismaMock.studioVisit.findMany).toHaveBeenLastCalledWith(
      containing({ where: {} }),
    );
  });

  it("narrows to requests waiting on the studio, the rule the dashboard tile counts", async () => {
    await service.list({ awaiting: true });

    expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
      containing({
        where: {
          AND: [
            {
              starts_at: { gte: expect.any(Date) as Date },
              cancelled_at: null,
              approved_at: null,
            },
          ],
          cancelled_at: null,
        },
      }),
    );
  });

  it("narrows to a date range", async () => {
    const from = new Date("2026-09-20T00:00:00.000Z");
    const to = new Date("2026-09-21T00:00:00.000Z");

    await service.list({ from, to });

    expect(prismaMock.studioVisit.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({ starts_at: { gte: from, lte: to } }),
      }),
    );
  });

  it("separates the visit from the account that booked it", async () => {
    const result = await service.list({});

    expect(result.items[0]?.visit).not.toHaveProperty("user");
    expect(result.items[0]?.visit.name).toBe("Maya");
    // Every visit is booked signed in, so the customer is always there.
    expect(result.items[0]?.customer).toEqual({
      id: 7,
      name: "Maya",
      email: "maya@example.com",
      image: null,
    });
  });

  it("hands approval to the visit service, which owns the window race", async () => {
    const approved = { ...row, approved_at: new Date() };
    visitsMock.approve.mockResolvedValue(approved);

    await expect(service.approve("VIS123")).resolves.toBe(approved);
    expect(visitsMock.approve).toHaveBeenCalledWith("VIS123");
  });

  it("shows a pending request as unapproved in the day sheet", async () => {
    const result = await service.list({});

    expect(result.items[0]?.visit.approved_at).toBeNull();
  });
});
