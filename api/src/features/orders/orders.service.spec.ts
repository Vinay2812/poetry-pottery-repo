import { BadRequestException, ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { OrderStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MailService } from "@/mail/mail.service";
import { PrismaService } from "@/prisma/prisma.service";
import { StorageService } from "@/storage/storage.service";
import { ShelfService } from "@/features/products/shelf.service";
import { UploadsService } from "@/uploads/uploads.service";
import { UploadPurpose } from "@/uploads/uploads.type";
import { CartService } from "@/features/cart/cart.service";
import { SettingsService } from "@/features/settings/settings.service";
import { MAX_PENDING_ORDERS, OrdersService } from "./orders.service";

const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);

const prismaMock = {
  withTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  afterCommit: vi.fn((fn: () => Promise<void> | void) => Promise.resolve(fn())),
  $executeRaw: vi.fn().mockResolvedValue(1),
  address: { findFirst: vi.fn() },
  coupon: { findUnique: vi.fn(), updateMany: vi.fn() },
  product: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  order: {
    create: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    count: vi.fn(),
    updateMany: vi.fn(),
  },
  orderNote: { create: vi.fn() },
  user: { findUnique: vi.fn() },
};
const cartMock = { get: vi.fn(), add: vi.fn(), removeLines: vi.fn() };
const settingsMock = { get: vi.fn() };
const mailMock = { enqueue: vi.fn() };
const shelfMock = { take: vi.fn(), release: vi.fn() };
const uploadsMock = { claimConfirmed: vi.fn() };
const storageMock = {
  isOwnUrl: vi.fn((url: string) => url.startsWith("https://cdn.test/")),
};

const address = {
  id: 5,
  user_id: 1,
  name: "Maya",
  phone: "9123456789",
  line1: "12 Kala Nagar",
  line2: null,
  landmark: null,
  city: "Sangli",
  state: "Maharashtra",
  pincode: "416416",
};

function cartItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    quantity: 2,
    unit_price: 850,
    line_total: 1700,
    selections: [],
    is_available: true,
    unavailable_reason: null,
    product: {
      id: 10,
      name: "Slate Morning Mug",
      image_urls: ["img"],
      is_customizable: false,
      is_active: true,
    },
    ...overrides,
  };
}

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "ORD123",
    user_id: 1,
    status: OrderStatus.PENDING,
    subtotal: 1700,
    discount: 0,
    shipping_fee: 150,
    total: 1850,
    coupon_id: null,
    coupon: null,
    shipping_address: address,
    customer_note: null,
    gift_note: null,
    hide_prices: false,
    admin_note: null,
    tracking_note: null,
    cancel_reason: null,
    confirmed_at: null,
    paid_at: null,
    shipped_at: null,
    delivered_at: null,
    cancelled_at: null,
    refunded_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    items: [
      {
        id: 1,
        product_id: 10,
        product_name: "Slate Morning Mug",
        product_image: "img",
        unit_price: 850,
        quantity: 2,
        line_total: 1700,
        selections: null,
        product: {
          id: 10,
          care_notes: [],
          is_active: true,
          is_customizable: false,
          categories: [],
          collection: null,
          height_cm: null,
          diameter_cm: null,
        },
      },
    ],
    notes: [],
    ...overrides,
  };
}

describe("OrdersService", () => {
  let service: OrdersService;

  beforeEach(async () => {
    vi.clearAllMocks();
    settingsMock.get.mockResolvedValue({
      shipping_flat_fee: 150,
      free_shipping_above: 2500,
    });
    cartMock.get.mockResolvedValue({ items: [cartItem()] });
    prismaMock.address.findFirst.mockResolvedValue(address);
    shelfMock.take.mockResolvedValue(true);
    shelfMock.release.mockResolvedValue(undefined);
    prismaMock.order.create.mockResolvedValue(orderRow());
    prismaMock.user.findUnique.mockResolvedValue({ email: "maya@example.com" });
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.order.count.mockResolvedValue(0);
    prismaMock.coupon.updateMany.mockResolvedValue({ count: 1 });
    const moduleRef = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: CartService, useValue: cartMock },
        { provide: SettingsService, useValue: settingsMock },
        { provide: MailService, useValue: mailMock },
        { provide: StorageService, useValue: storageMock },
        { provide: ShelfService, useValue: shelfMock },
        { provide: UploadsService, useValue: uploadsMock },
      ],
    }).compile();
    service = moduleRef.get(OrdersService);
  });

  describe("quote", () => {
    it("applies a valid coupon and free shipping on the discounted subtotal", async () => {
      cartMock.get.mockResolvedValue({
        items: [cartItem({ line_total: 3000, quantity: 1 })],
      });
      prismaMock.coupon.findUnique.mockResolvedValue({
        id: 2,
        code: "STUDIO500",
        kind: "FIXED",
        value: 500,
        min_order: 0,
        max_uses: null,
        uses_count: 0,
        starts_at: null,
        expires_at: null,
        is_active: true,
      });

      const quote = await service.quote(1, " studio500 ");

      expect(quote).toMatchObject({
        subtotal: 3000,
        discount: 500,
        shipping_fee: 0,
        total: 2500,
        coupon_code: "STUDIO500",
        coupon_message: "STUDIO500 applied",
      });
    });

    it("reports unavailable pieces and a rejected code without failing", async () => {
      cartMock.get.mockResolvedValue({
        items: [
          cartItem(),
          cartItem({
            id: 2,
            is_available: false,
            unavailable_reason: "Sold out",
            product: { ...cartItem().product, name: "Vase" },
          }),
        ],
      });
      prismaMock.coupon.findUnique.mockResolvedValue(null);

      const quote = await service.quote(1, "NOPE");

      expect(quote.problems).toEqual(["Vase: Sold out"]);
      expect(quote.discount).toBe(0);
      expect(quote.coupon_code).toBeNull();
      expect(quote.coupon_message).toBe("That code is not valid");
      expect(quote.subtotal).toBe(1700);
    });

    it("keeps a valid code that rounds down to nothing applied", async () => {
      cartMock.get.mockResolvedValue({
        items: [cartItem({ line_total: 90, quantity: 1 })],
      });
      prismaMock.coupon.findUnique.mockResolvedValue({
        id: 3,
        code: "TINY",
        kind: "PERCENT",
        value: 1,
        min_order: 0,
        max_uses: null,
        uses_count: 0,
        starts_at: null,
        expires_at: null,
        is_active: true,
      });

      const quote = await service.quote(1, "tiny");

      expect(quote.discount).toBe(0);
      expect(quote.coupon_code).toBe("TINY");
      expect(quote.coupon_message).toBe("TINY applied");
    });
  });

  describe("place", () => {
    it("takes no stock, snapshots the address, clears the cart and emails both sides", async () => {
      const order = await service.place(1, {
        accepted_terms: true,
        address_id: 5,
        expected_total: 1850,
      });

      // A pending order is a request; the studio's acceptance is what takes the pieces.
      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.order.count).toHaveBeenCalledWith({
        where: { user_id: 1, status: OrderStatus.PENDING },
      });
      expect(prismaMock.order.create).toHaveBeenCalledWith(
        containing({
          data: containing({
            total: 1850,
            shipping_address: containing({ pincode: "416416" }),
            items: {
              create: [
                containing({ product_id: 10, quantity: 2, line_total: 1700 }),
              ],
            },
          }),
        }),
      );
      // The lines leave through the cart, which releases their photos; the order items still hold them.
      expect(cartMock.removeLines).toHaveBeenCalledWith(1, [1]);
      expect(mailMock.enqueue).toHaveBeenCalledTimes(2);
      expect(order.can_cancel).toBe(true);
    });

    it("refuses an order without the terms ticked, before reading the cart", async () => {
      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: false,
        }),
      ).rejects.toThrow("Please agree to the terms to continue.");
      expect(prismaMock.order.create).not.toHaveBeenCalled();
    });

    it("refuses to bill a total the shopper was not shown", async () => {
      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1250,
          accepted_terms: true,
        }),
      ).rejects.toThrow("Your cart changed since you opened checkout");
      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(prismaMock.order.create).not.toHaveBeenCalled();

      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: true,
        }),
      ).resolves.toMatchObject({ total: 1850 });
    });

    it("refuses an order with no total, as an old storefront tab sends, with the cart-changed conflict", async () => {
      for (const expected_total of [null, undefined]) {
        await expect(
          service.place(1, {
            address_id: 5,
            expected_total,
            accepted_terms: true,
          }),
        ).rejects.toBeInstanceOf(ConflictException);
      }
      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(prismaMock.order.create).not.toHaveBeenCalled();
    });

    it("places while the shelf would refuse, since pending orders hold nothing", async () => {
      shelfMock.take.mockResolvedValue(false);

      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: true,
        }),
      ).resolves.toMatchObject({ status: OrderStatus.PENDING });
      expect(shelfMock.take).not.toHaveBeenCalled();
    });

    it("refuses at the pending cap before redeeming a coupon or creating the order", async () => {
      prismaMock.order.count.mockResolvedValue(MAX_PENDING_ORDERS);

      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: true,
        }),
      ).rejects.toThrow(
        `You already have ${MAX_PENDING_ORDERS} orders waiting for the studio`,
      );
      expect(prismaMock.coupon.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.order.create).not.toHaveBeenCalled();
      expect(cartMock.removeLines).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("still places one below the pending cap", async () => {
      prismaMock.order.count.mockResolvedValue(MAX_PENDING_ORDERS - 1);

      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: true,
        }),
      ).resolves.toMatchObject({ total: 1850 });
    });

    it("refuses an invalid coupon instead of silently dropping it", async () => {
      prismaMock.coupon.findUnique.mockResolvedValue(null);

      await expect(
        service.place(1, {
          accepted_terms: true,
          address_id: 5,
          coupon_code: "BOGUS",
          expected_total: 1850,
        }),
      ).rejects.toThrow("not valid");
    });

    it("refuses when a cart line is unavailable", async () => {
      cartMock.get.mockResolvedValue({
        items: [
          cartItem({ is_available: false, unavailable_reason: "Sold out" }),
        ],
      });

      await expect(
        service.place(1, {
          address_id: 5,
          expected_total: 1850,
          accepted_terms: true,
        }),
      ).rejects.toThrow("no longer available");
    });
  });

  describe("coupons", () => {
    const coupon = {
      id: 2,
      code: "STUDIO500",
      kind: "FIXED",
      value: 500,
      min_order: 0,
      max_uses: 1,
      uses_count: 0,
      starts_at: null,
      expires_at: null,
      is_active: true,
    };

    it("redeems once and refuses when it sells out between quote and place", async () => {
      cartMock.get.mockResolvedValue({
        items: [cartItem({ line_total: 3000, quantity: 1 })],
      });
      prismaMock.coupon.findUnique.mockResolvedValue(coupon);
      prismaMock.coupon.updateMany.mockResolvedValueOnce({ count: 1 });

      const { total } = await service.quote(1, "studio500");
      await service.place(1, {
        accepted_terms: true,
        address_id: 5,
        coupon_code: "studio500",
        expected_total: total,
      });

      expect(prismaMock.coupon.updateMany).toHaveBeenCalledWith(
        containing({ where: containing({ id: 2, is_active: true }) }),
      );
      expect(prismaMock.order.create).toHaveBeenCalledWith(
        containing({ data: containing({ coupon_id: 2, discount: 500 }) }),
      );

      prismaMock.coupon.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.place(1, {
          accepted_terms: true,
          address_id: 5,
          coupon_code: "STUDIO500",
          expected_total: total,
        }),
      ).rejects.toThrow("fully redeemed");
    });

    it("gives the use back when a couponed order is cancelled", async () => {
      prismaMock.order.findFirst.mockResolvedValue(orderRow({ coupon_id: 2 }));
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED }),
      );

      await service.cancel(1, "ORD123", null);

      expect(prismaMock.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: 2, uses_count: { gt: 0 } },
        data: { uses_count: { decrement: 1 } },
      });
    });
  });

  describe("cancel", () => {
    it("releases no stock and stamps the cancellation while pending", async () => {
      prismaMock.order.findFirst.mockResolvedValue(orderRow());
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED, cancelled_at: new Date() }),
      );

      const order = await service.cancel(1, "ORD123", "Changed my mind");

      // A pending order never took its pieces, so there is nothing to put back.
      expect(shelfMock.release).not.toHaveBeenCalled();
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
        containing({
          where: { id: "ORD123", status: OrderStatus.PENDING },
          data: containing({
            status: OrderStatus.CANCELLED,
            cancel_reason: "Changed my mind",
            cancelled_at: expect.any(Date),
          }),
        }),
      );
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(mailMock.enqueue).toHaveBeenCalledTimes(1);
    });

    it("says so plainly when the order is already cancelled", async () => {
      prismaMock.order.findFirst.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED }),
      );

      await expect(service.cancel(1, "ORD123", null)).rejects.toThrow(
        "already cancelled",
      );
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled();
    });

    it("gives back the stock of a confirmed order", async () => {
      prismaMock.order.findFirst.mockResolvedValue(
        orderRow({ status: OrderStatus.CONFIRMED, coupon_id: 2 }),
      );
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED }),
      );

      await service.cancel(1, "ORD123", null);

      expect(shelfMock.release).toHaveBeenCalledWith(containing({ id: 10 }), 2);
      expect(prismaMock.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: 2, uses_count: { gt: 0 } },
        data: { uses_count: { decrement: 1 } },
      });
    });

    it("blocks cancellation once paid", async () => {
      prismaMock.order.findFirst.mockResolvedValue(
        orderRow({ status: OrderStatus.PAID }),
      );

      await expect(service.cancel(1, "ORD123", null)).rejects.toThrow(
        "Paid orders can't be cancelled",
      );
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("applyStatus", () => {
    it("rejects illegal transitions", async () => {
      await expect(
        service.applyStatus(
          orderRow({ status: OrderStatus.DELIVERED }) as never,
          OrderStatus.PENDING,
        ),
      ).rejects.toThrow("cannot move");
    });

    it("does not touch stock when moving forward within the holding states", async () => {
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.PAID }),
      );

      await service.applyStatus(
        orderRow({ status: OrderStatus.CONFIRMED }) as never,
        OrderStatus.PAID,
      );

      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(shelfMock.release).not.toHaveBeenCalled();
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
        containing({
          data: containing({
            status: OrderStatus.PAID,
            paid_at: expect.any(Date),
          }),
        }),
      );
    });

    it("releases every line through the shelf and mails the customer itself", async () => {
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED }),
      );

      await service.applyStatus(
        orderRow({ status: OrderStatus.CONFIRMED }) as never,
        OrderStatus.CANCELLED,
      );

      // The pieces are pinned in id order before any stock goes back, as on approval.
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(
        prismaMock.$executeRaw.mock.invocationCallOrder[0] ?? Infinity,
      ).toBeLessThan(shelfMock.release.mock.invocationCallOrder[0] ?? 0);
      expect(shelfMock.release).toHaveBeenCalledWith(containing({ id: 10 }), 2);
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({ to: "maya@example.com" }),
      );
    });

    it.each([OrderStatus.CONFIRMED, OrderStatus.PAID])(
      "takes every line off the shelf when a pending order moves to %s",
      async (next) => {
        prismaMock.order.findUniqueOrThrow.mockResolvedValue(
          orderRow({ status: next }),
        );
        const [line] = orderRow().items;
        if (!line) throw new Error("no line");
        const row = orderRow({
          items: [
            line,
            {
              ...line,
              id: 2,
              product_id: 7,
              product_name: "Moss bowl",
              quantity: 1,
              product: { ...line.product, id: 7 },
            },
          ],
        });

        await service.applyStatus(row as never, next);

        // Products are pinned before the decrement so two approvals cannot deadlock or oversell.
        expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
        expect(shelfMock.take).toHaveBeenCalledTimes(2);
        expect(shelfMock.take).toHaveBeenCalledWith(containing({ id: 10 }), 2);
        expect(shelfMock.take).toHaveBeenCalledWith(containing({ id: 7 }), 1);
        expect(shelfMock.release).not.toHaveBeenCalled();
        expect(prismaMock.coupon.updateMany).not.toHaveBeenCalled();
      },
    );

    it("refuses an approval that would oversell and names what is left", async () => {
      shelfMock.take.mockResolvedValue(false);
      prismaMock.product.findUnique.mockResolvedValue({ stock: 1 });

      await expect(
        service.applyStatus(orderRow() as never, OrderStatus.CONFIRMED),
      ).rejects.toThrow(
        "Not enough stock to accept this order: Slate Morning Mug has 1 left, the order needs 2",
      );
      expect(prismaMock.order.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(mailMock.enqueue).not.toHaveBeenCalled();
    });

    it("refuses an oversell when the piece has gone entirely", async () => {
      shelfMock.take.mockResolvedValue(false);
      prismaMock.product.findUnique.mockResolvedValue(null);

      await expect(
        service.applyStatus(orderRow() as never, OrderStatus.PAID),
      ).rejects.toThrow("Slate Morning Mug has 0 left");
    });

    it("gives back the coupon but takes and releases no stock when a pending order is cancelled", async () => {
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.CANCELLED }),
      );

      await service.applyStatus(
        orderRow({ coupon_id: 2 }) as never,
        OrderStatus.CANCELLED,
      );

      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(shelfMock.release).not.toHaveBeenCalled();
      expect(prismaMock.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: 2, uses_count: { gt: 0 } },
        data: { uses_count: { decrement: 1 } },
      });
    });

    it("gives back stock and the coupon when a paid order is refunded", async () => {
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(
        orderRow({ status: OrderStatus.REFUNDED }),
      );

      await service.applyStatus(
        orderRow({ status: OrderStatus.PAID, coupon_id: 2 }) as never,
        OrderStatus.REFUNDED,
      );

      expect(shelfMock.take).not.toHaveBeenCalled();
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(shelfMock.release).toHaveBeenCalledWith(containing({ id: 10 }), 2);
      expect(prismaMock.coupon.updateMany).toHaveBeenCalledTimes(1);
    });

    it("refuses when another transition won the race", async () => {
      prismaMock.order.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.applyStatus(orderRow() as never, OrderStatus.CANCELLED),
      ).rejects.toThrow("just updated");
      expect(shelfMock.release).not.toHaveBeenCalled();
      expect(shelfMock.take).not.toHaveBeenCalled();
    });
  });

  describe("addNote", () => {
    const PHOTO = "https://cdn.test/orders/ORD123/glaze.jpg";

    beforeEach(() => {
      prismaMock.order.findUnique.mockResolvedValue({
        id: "ORD123",
        user: { email: "maya@example.com" },
      });
      prismaMock.order.findUniqueOrThrow.mockResolvedValue(orderRow());
      prismaMock.orderNote.create.mockResolvedValue({
        id: 1,
        body: "Out of the glaze firing this morning.",
        image_url: PHOTO,
      });
    });

    it("saves the note with its photo and mails the customer once", async () => {
      await service.addNote({
        order_id: "ORD123",
        body: "  Out of the glaze firing this morning.  ",
        image_url: PHOTO,
      });

      expect(prismaMock.orderNote.create).toHaveBeenCalledWith({
        data: {
          order_id: "ORD123",
          body: "Out of the glaze firing this morning.",
          image_url: PHOTO,
        },
      });
      expect(mailMock.enqueue).toHaveBeenCalledTimes(1);
      expect(mailMock.enqueue).toHaveBeenCalledWith(
        containing({ to: "maya@example.com" }),
      );
    });

    it("confirms the photo against the order note spec", async () => {
      await service.addNote({
        order_id: "ORD123",
        body: "Out of the glaze firing this morning.",
        image_url: PHOTO,
      });

      expect(uploadsMock.claimConfirmed).toHaveBeenCalledWith(
        [PHOTO],
        [],
        UploadPurpose.ORDER_NOTE,
      );
    });

    it("refuses a photo that was not uploaded to the studio", async () => {
      await expect(
        service.addNote({
          order_id: "ORD123",
          body: "Look at this",
          image_url: "https://elsewhere.test/mug.jpg",
        }),
      ).rejects.toThrow("uploaded to the studio");
      expect(prismaMock.orderNote.create).not.toHaveBeenCalled();
    });

    it("refuses an empty note and an order that does not exist", async () => {
      await expect(
        service.addNote({ order_id: "ORD123", body: "   " }),
      ).rejects.toThrow("Write something");

      prismaMock.order.findUnique.mockResolvedValue(null);
      await expect(
        service.addNote({ order_id: "nope", body: "Hello" }),
      ).rejects.toThrow("Order not found");
    });
  });

  describe("reorder", () => {
    it("puts what can still be bought back in the cart and names the rest", async () => {
      prismaMock.order.findFirst.mockResolvedValue({
        id: "ORD123",
        user_id: 1,
        items: [
          {
            product_name: "Moss mug",
            quantity: 2,
            selections: [
              {
                group_id: 1,
                group_name: "Size",
                option_id: 2,
                option_name: "Large",
                text: null,
                price_modifier: 150,
              },
            ],
            product: {
              id: 10,
              is_active: true,
              is_customizable: true,
              stock: 0,
            },
          },
          {
            product_name: "Retired bowl",
            quantity: 1,
            selections: null,
            product: {
              id: 11,
              is_active: false,
              is_customizable: false,
              stock: 4,
            },
          },
          {
            product_name: "Last plate",
            quantity: 3,
            selections: null,
            product: {
              id: 12,
              is_active: true,
              is_customizable: false,
              stock: 1,
            },
          },
        ],
      });
      cartMock.add.mockResolvedValue({});
      cartMock.get.mockResolvedValue({ items: [], item_count: 0 });

      const result = await service.reorder(1, "ORD123");

      expect(cartMock.add).toHaveBeenCalledWith(1, {
        product_id: 10,
        quantity: 2,
        selections: [{ group_id: 1, option_id: 2, text: null }],
      });
      // Only one plate is left, so the line shrinks to it rather than failing.
      expect(cartMock.add).toHaveBeenCalledWith(1, {
        product_id: 12,
        quantity: 1,
        selections: [],
      });
      expect(result.skipped).toEqual(["Retired bowl"]);
    });

    it("skips a piece whose options the shelf no longer offers", async () => {
      prismaMock.order.findFirst.mockResolvedValue({
        id: "ORD123",
        user_id: 1,
        items: [
          {
            product_name: "Moss mug",
            quantity: 1,
            selections: null,
            product: {
              id: 10,
              is_active: true,
              is_customizable: true,
              stock: 0,
            },
          },
        ],
      });
      cartMock.add.mockRejectedValue(
        new BadRequestException("That size is no longer available"),
      );
      cartMock.get.mockResolvedValue({ items: [], item_count: 0 });

      await expect(service.reorder(1, "ORD123")).resolves.toMatchObject({
        skipped: ["Moss mug"],
      });
    });
  });
});
