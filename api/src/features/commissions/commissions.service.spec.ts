import { BadRequestException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { CommissionStatus, UploadPurpose } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "@/config/env";
import { MailService } from "@/mail/mail.service";
import { PrismaService } from "@/prisma/prisma.service";
import { UploadsService } from "@/uploads/uploads.service";
import { ACKNOWLEDGE_WINDOW_MS } from "@/mail/mail.service";
import { CommissionsService } from "./commissions.service";
import type { CommissionRequestInput } from "./commissions.type";

const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);

const prismaMock = {
  withTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  lock: vi.fn().mockResolvedValue(undefined),
  commissionRequest: {
    create: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
  },
  category: { findMany: vi.fn() },
  productOption: { findMany: vi.fn() },
  product: { findMany: vi.fn() },
  glaze: { findMany: vi.fn() },
};

const mailMock = { enqueue: vi.fn() };
const uploadsMock = { claim: vi.fn() };

const row = {
  id: "abc123def456",
  piece_type: "Mug",
  size: "Short (150 ml)",
  glaze: "Ocean Blue",
  carved_words: "for Aai",
  notes: null,
  name: "Maya",
  email: "maya@example.com",
  phone: "9123456789",
  reference_image_urls: [],
  is_read: false,
  user_id: null,
  created_at: new Date("2026-09-17T00:00:00.000Z"),
};

function input(
  overrides: Partial<CommissionRequestInput> = {},
): CommissionRequestInput {
  return {
    piece_type: "Mug",
    size: "Short (150 ml)",
    glaze: "Ocean Blue",
    carved_words: "for Aai",
    name: "Maya",
    email: "Maya@Example.com",
    phone: "+91 91234-56789",
    accepted_terms: true,
    ...overrides,
  };
}

describe("CommissionsService", () => {
  let service: CommissionsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    prismaMock.commissionRequest.findFirst.mockResolvedValue(null);
    const moduleRef = await Test.createTestingModule({
      providers: [
        CommissionsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MailService, useValue: mailMock },
        { provide: UploadsService, useValue: uploadsMock },
      ],
    }).compile();
    service = moduleRef.get(CommissionsService);
  });

  it("files a normalised brief and writes back to the customer", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);

    await expect(service.create(input(), 7)).resolves.toBe(row);

    expect(prismaMock.commissionRequest.create).toHaveBeenCalledWith({
      data: containing({
        email: "maya@example.com",
        phone: "9123456789",
        user_id: 7,
        reference_image_urls: [],
      }),
    });
    expect(mailMock.enqueue).toHaveBeenCalledWith(
      containing({ to: "maya@example.com" }),
    );
  });

  it("acknowledges a typed address at most once a day, but files every brief", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);
    prismaMock.commissionRequest.findFirst.mockResolvedValue({ id: 3 });
    env.BUSINESS_EMAIL = "studio@example.com";

    try {
      await service.create(input(), null);
    } finally {
      env.BUSINESS_EMAIL = undefined;
    }

    // Briefs from one address queue on a lock, then look for one earlier row that day.
    expect(prismaMock.lock).toHaveBeenCalledWith(expect.any(Number), [
      "commission",
      "maya@example.com",
    ]);
    const lookup = prismaMock.commissionRequest.findFirst.mock
      .calls[0]?.[0] as {
      where: { email: string; created_at: { gte: Date } };
      select: { id: true };
    };
    expect(lookup.select).toEqual({ id: true });
    const where = lookup.where;
    expect(where.email).toBe("maya@example.com");
    expect(Date.now() - where.created_at.gte.getTime()).toBeCloseTo(
      ACKNOWLEDGE_WINDOW_MS,
      -3,
    );
    expect(mailMock.enqueue).toHaveBeenCalledTimes(1);
    expect(mailMock.enqueue).toHaveBeenCalledWith(
      containing({ to: "studio@example.com" }),
    );
  });

  it("claims the photos a signed-in brief carries, inside the write", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);

    await service.create(
      input({
        reference_image_urls: ["https://cdn.studio/customization/7/1.jpg"],
      }),
      7,
    );

    expect(uploadsMock.claim).toHaveBeenCalledWith(7, UploadPurpose.REFERENCE, [
      "https://cdn.studio/customization/7/1.jpg",
    ]);
    expect(prismaMock.withTransaction).toHaveBeenCalled();
  });

  it("surfaces a photo the sender did not upload, and refuses any photo on a guest brief", async () => {
    const theirs = input({
      reference_image_urls: ["https://cdn.studio/customization/8/1.jpg"],
    });
    prismaMock.commissionRequest.create.mockResolvedValue(row);
    uploadsMock.claim.mockRejectedValueOnce(
      new BadRequestException("That photo was not uploaded through the site"),
    );
    await expect(service.create(theirs, 7)).rejects.toThrow(
      "not uploaded through the site",
    );
    expect(mailMock.enqueue).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await expect(service.create(theirs, null)).rejects.toThrow(
      "uploaded through the studio",
    );
    expect(prismaMock.commissionRequest.create).not.toHaveBeenCalled();
    expect(uploadsMock.claim).not.toHaveBeenCalled();
  });

  it("has nothing to claim for a brief sent by a stranger", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);

    await service.create(input(), null);

    expect(uploadsMock.claim).not.toHaveBeenCalled();
  });

  it("tells the studio about a new brief when an address is configured", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);
    env.BUSINESS_EMAIL = "studio@example.com";

    try {
      await service.create(input(), null);
    } finally {
      env.BUSINESS_EMAIL = undefined;
    }

    expect(mailMock.enqueue).toHaveBeenCalledWith(
      containing({ to: "studio@example.com" }),
    );
  });

  it("refuses a brief without the terms ticked", async () => {
    await expect(
      service.create(input({ accepted_terms: false }), null),
    ).rejects.toThrow("Please agree to the terms to continue.");
    expect(prismaMock.commissionRequest.create).not.toHaveBeenCalled();
  });

  it("refuses reference photos that did not come from the studio's uploader", async () => {
    await expect(
      service.create(
        input({ reference_image_urls: ["https://elsewhere.test/a.jpg"] }),
        null,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prismaMock.commissionRequest.create).not.toHaveBeenCalled();
  });

  it("keeps at most three reference photos", async () => {
    await expect(
      service.create(
        input({
          reference_image_urls: [
            "https://cdn.studio/1.jpg",
            "https://cdn.studio/2.jpg",
            "https://cdn.studio/3.jpg",
            "https://cdn.studio/4.jpg",
          ],
        }),
        null,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects carved words longer than the rim can hold", async () => {
    await expect(
      service.create(input({ carved_words: "x".repeat(41) }), null),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("treats blank words and notes as absent", async () => {
    prismaMock.commissionRequest.create.mockResolvedValue(row);

    await service.create(input({ carved_words: "  ", notes: "" }), null);

    expect(prismaMock.commissionRequest.create).toHaveBeenCalledWith({
      data: containing({ carved_words: null, notes: null }),
    });
  });

  it("offers the pieces the shelf carries, each with its own sizes, and the glazes the studio fires", async () => {
    prismaMock.category.findMany.mockResolvedValue([
      {
        name: "Mugs",
        products: [
          {
            option_groups: [
              {
                options: [
                  { name: "Espresso (30 ml)" },
                  { name: "Short (150 ml)" },
                ],
              },
            ],
          },
          { option_groups: [{ options: [{ name: "Short (150 ml)" }] }] },
        ],
      },
      { name: "Bowls", products: [{ option_groups: [] }] },
    ]);
    prismaMock.glaze.findMany.mockResolvedValue([
      { slug: "ocean-blue", name: "Ocean Blue", color_code: "#2f5d7c" },
      { slug: "wood-fired", name: "Wood Fired", color_code: null },
    ]);

    await expect(service.options()).resolves.toEqual({
      piece_types: [
        { name: "Mugs", sizes: ["Espresso (30 ml)", "Short (150 ml)"] },
        { name: "Bowls", sizes: [] },
      ],
      glazes: [
        { slug: "ocean-blue", name: "Ocean Blue", color_code: "#2f5d7c" },
        { slug: "wood-fired", name: "Wood Fired", color_code: null },
      ],
    });
    // The glaze list is the studio's own table, not a distinct over whatever is on the shelf.
    expect(prismaMock.glaze.findMany).toHaveBeenCalledWith({
      orderBy: { name: "asc" },
      select: { slug: true, name: true, color_code: true },
    });
  });

  it("reads the options straight from the tables, with nothing cached in between", async () => {
    prismaMock.category.findMany.mockResolvedValue([
      { name: "Mugs", products: [] },
    ]);
    prismaMock.glaze.findMany.mockResolvedValue([]);

    await service.options();
    await service.options();

    // Nothing in the API writes glazes, categories or options, so a cache could never be
    // told to drop; both calls have to go to the database.
    expect(prismaMock.category.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.glaze.findMany).toHaveBeenCalledTimes(2);
  });

  it("shows flagged commissions, and the made-to-order shelf until there are any", async () => {
    const flagged = [
      {
        id: 1,
        categories: [],
        collection: null,
        height_cm: null,
        diameter_cm: null,
      },
    ];
    prismaMock.product.findMany.mockResolvedValueOnce(flagged);

    await expect(service.pieces(6)).resolves.toEqual(flagged);
    expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1);

    prismaMock.product.findMany.mockReset();
    const madeToOrder = [
      {
        id: 2,
        categories: [],
        collection: null,
        height_cm: null,
        diameter_cm: null,
      },
    ];
    prismaMock.product.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(madeToOrder);

    await expect(service.pieces(6)).resolves.toEqual(madeToOrder);
    expect(prismaMock.product.findMany).toHaveBeenLastCalledWith(
      containing({ where: containing({ is_customizable: true }) }),
    );
  });

  it("lists newest briefs first with page info", async () => {
    prismaMock.commissionRequest.findMany.mockResolvedValue([row]);
    prismaMock.commissionRequest.count.mockResolvedValue(1);

    const result = await service.list({ page: 1, limit: 20 });

    expect(prismaMock.commissionRequest.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { created_at: "desc" },
      skip: 0,
      take: 20,
    });
    expect(result.page_info).toEqual({
      total: 1,
      page: 1,
      limit: 20,
      has_more: false,
    });
  });

  it("narrows the inbox by status and by the words in a brief", async () => {
    prismaMock.commissionRequest.findMany.mockResolvedValue([]);
    prismaMock.commissionRequest.count.mockResolvedValue(0);

    await service.list({ status: CommissionStatus.SKETCHED, search: " maya " });

    expect(prismaMock.commissionRequest.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({ status: CommissionStatus.SKETCHED }),
      }),
    );
    const call = prismaMock.commissionRequest.findMany.mock.calls.at(
      -1,
    )?.[0] as {
      where: { OR: unknown[] };
    };
    expect(call.where.OR).toHaveLength(4);
  });

  it("finds a brief by the reference the shopper quotes", async () => {
    prismaMock.commissionRequest.findMany.mockResolvedValue([row]);
    prismaMock.commissionRequest.count.mockResolvedValue(1);

    await service.list({ search: ` ${row.id} ` });

    expect(prismaMock.commissionRequest.findMany).toHaveBeenCalledWith(
      containing({
        where: containing({
          OR: expect.arrayContaining([{ id: row.id }]),
        }),
      }),
    );
  });

  it("counts a brief as read once it leaves NEW", async () => {
    prismaMock.commissionRequest.update.mockResolvedValue(row);

    await service.setStatus(row.id, CommissionStatus.ACCEPTED);
    expect(prismaMock.commissionRequest.update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: { status: CommissionStatus.ACCEPTED, is_read: true },
    });

    await service.setStatus(row.id, CommissionStatus.NEW);
    expect(prismaMock.commissionRequest.update).toHaveBeenLastCalledWith({
      where: { id: row.id },
      data: { status: CommissionStatus.NEW },
    });
  });

  it("marks a brief read", async () => {
    prismaMock.commissionRequest.update.mockResolvedValue({
      ...row,
      is_read: true,
    });

    await expect(service.markRead(row.id)).resolves.toMatchObject({
      is_read: true,
    });
  });
});
