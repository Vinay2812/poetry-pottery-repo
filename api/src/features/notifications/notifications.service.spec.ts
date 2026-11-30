import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MailService } from "@/mail/mail.service";
import { PrismaService } from "@/prisma/prisma.service";
import { NotificationsService } from "./notifications.service";

const prismaMock = {
  product: { findUnique: vi.fn(), findFirst: vi.fn() },
  batchNotification: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
  },
};
const mailMock = { enqueue: vi.fn() };

// The released-piece filter, with its clock left open.
const ANY_DATE: unknown = expect.any(Date);
const RELEASED: unknown = {
  OR: [
    { collection_id: null },
    {
      collection: {
        OR: [{ starts_at: null }, { starts_at: { lte: ANY_DATE } }],
      },
    },
  ],
};

const PIECE = {
  id: 4,
  name: "Slate mug",
  slug: "slate-mug",
  is_active: true,
  is_customizable: false,
};

describe("NotificationsService", () => {
  let service: NotificationsService;

  beforeEach(async () => {
    vi.clearAllMocks();
    prismaMock.product.findUnique.mockResolvedValue(PIECE);
    prismaMock.product.findFirst.mockResolvedValue(PIECE);
    prismaMock.batchNotification.findUnique.mockResolvedValue(null);
    prismaMock.batchNotification.upsert.mockResolvedValue({ id: 1 });
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MailService, useValue: mailMock },
      ],
    }).compile();
    service = moduleRef.get(NotificationsService);
  });

  describe("watch", () => {
    it("lowercases the address and keeps one row per piece", async () => {
      await expect(service.watch(4, "  MAYA@Example.com ", 7)).resolves.toEqual(
        { email: "maya@example.com", was_already_waiting: false },
      );
      expect(prismaMock.batchNotification.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { email: "maya@example.com", product_id: 4, user_id: 7 },
        }),
      );
    });

    it("says so when the same address is already waiting", async () => {
      prismaMock.batchNotification.findUnique.mockResolvedValue({
        notified_at: null,
      });

      await expect(service.watch(4, "maya@example.com", null)).resolves.toEqual(
        {
          email: "maya@example.com",
          was_already_waiting: true,
        },
      );
    });

    it("puts a row that was already mailed back in the queue for the next batch", async () => {
      prismaMock.batchNotification.findUnique.mockResolvedValue({
        notified_at: new Date(),
      });

      const result = await service.watch(4, "maya@example.com", null);

      expect(result.was_already_waiting).toBe(false);
      expect(prismaMock.batchNotification.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { notified_at: null } }),
      );
    });

    it("refuses an unlisted piece and a bad address", async () => {
      await expect(service.watch(4, "not-an-email", null)).rejects.toThrow(
        "valid email",
      );

      prismaMock.product.findFirst.mockResolvedValue(null);
      await expect(service.watch(4, "maya@example.com", null)).rejects.toThrow(
        "no longer listed",
      );
    });

    it("treats a piece whose collection has not opened as missing", async () => {
      prismaMock.product.findFirst.mockResolvedValue(null);

      await expect(service.watch(4, "maya@example.com", 7)).rejects.toThrow(
        "no longer listed",
      );
      expect(prismaMock.product.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 4, ...(RELEASED as object) } }),
      );
      expect(prismaMock.batchNotification.upsert).not.toHaveBeenCalled();
    });

    it("links a signed-in account to an unclaimed row for its address", async () => {
      prismaMock.batchNotification.findUnique.mockResolvedValue({
        notified_at: null,
      });
      // The row the upsert landed on decides, so a guest's row created a moment ago still links.
      prismaMock.batchNotification.upsert.mockResolvedValue({ user_id: null });

      await service.watch(4, "maya@example.com", 7);

      expect(prismaMock.batchNotification.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { notified_at: null } }),
      );
      // The link is its own write, re-checking the row is still unowned.
      expect(prismaMock.batchNotification.updateMany).toHaveBeenCalledWith({
        where: { email: "maya@example.com", product_id: 4, user_id: null },
        data: { user_id: 7 },
      });
    });

    it("never moves a row another account owns onto the caller", async () => {
      // Typing someone else's address must not hand their alert to you.
      prismaMock.batchNotification.findUnique.mockResolvedValue({
        notified_at: null,
      });
      prismaMock.batchNotification.upsert.mockResolvedValue({ user_id: 3 });

      await service.watch(4, "maya@example.com", 7);

      expect(prismaMock.batchNotification.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { notified_at: null } }),
      );
      expect(prismaMock.batchNotification.updateMany).not.toHaveBeenCalled();
    });

    it("leaves a guest's watch unowned", async () => {
      prismaMock.batchNotification.findUnique.mockResolvedValue({
        notified_at: null,
        user_id: null,
      });

      await service.watch(4, "maya@example.com", null);

      expect(prismaMock.batchNotification.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("sendBackInStock", () => {
    it("claims the waiting rows before mailing, so a replay is silent", async () => {
      prismaMock.product.findUnique.mockResolvedValue({ ...PIECE, stock: 3 });
      prismaMock.batchNotification.updateManyAndReturn.mockResolvedValue([
        { email: "maya@example.com", token: "tok_1" },
        { email: "ravi@example.com", token: "tok_2" },
      ]);

      await expect(service.sendBackInStock(4)).resolves.toBe(2);
      expect(
        prismaMock.batchNotification.updateManyAndReturn,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { product_id: 4, notified_at: null },
        }),
      );
      expect(mailMock.enqueue).toHaveBeenCalledTimes(2);
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ to: "maya@example.com" }),
      );
    });

    it("mails nobody when the piece is still sold out or delisted", async () => {
      prismaMock.product.findUnique.mockResolvedValue({ ...PIECE, stock: 0 });
      await expect(service.sendBackInStock(4)).resolves.toBe(0);

      prismaMock.product.findUnique.mockResolvedValue({
        ...PIECE,
        stock: 3,
        is_active: false,
      });
      await expect(service.sendBackInStock(4)).resolves.toBe(0);

      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });
  });

  it("agrees with the shelf that a made-to-order piece is buyable with nothing in stock", async () => {
    prismaMock.product.findUnique.mockResolvedValue({
      ...PIECE,
      stock: 0,
      is_customizable: true,
    });
    prismaMock.batchNotification.updateManyAndReturn.mockResolvedValue([
      { email: "maya@example.com", token: "tok_1" },
    ]);

    await expect(service.sendBackInStock(4)).resolves.toBe(1);
    expect(mailMock.enqueue).toHaveBeenCalledTimes(1);
  });

  it("spends the stop link once", async () => {
    prismaMock.batchNotification.deleteMany.mockResolvedValue({ count: 1 });
    await expect(service.stopWatching("tok_1")).resolves.toBe(true);

    prismaMock.batchNotification.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.stopWatching("tok_1")).rejects.toThrow(
      "already been used",
    );
  });
});
