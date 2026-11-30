import { CouponKind, OrderStatus, UploadPurpose } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CART_CHANGED,
  MAX_PENDING_ORDERS,
  orderInclude,
} from "@/features/orders/orders.service";
import {
  createHarness,
  type Harness,
  MailRecorder,
  makeProduct,
  makeUsers,
  openWriter,
  race,
  resetData,
  STUDIO_CDN,
  type TestUser,
  placeAtQuote,
} from "./harness";

const settle = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const RACERS = 20;

describe("order placement under concurrency", () => {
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

  function fillCarts(
    users: TestUser[],
    productId: number,
    quantity: number,
  ): Promise<unknown> {
    return harness.prisma.cartItem.createMany({
      data: users.map((user) => ({
        user_id: user.id,
        product_id: productId,
        quantity,
      })),
    });
  }

  function placeAll(users: TestUser[], couponCode?: string) {
    return race(
      users.map(
        (user) => () =>
          placeAtQuote(harness, user.id, {
            address_id: user.address_id,
            coupon_code: couponCode ?? null,
          }),
      ),
    );
  }

  // Every pending order as the console reads it, ready to hand to applyStatus.
  async function pendingRows() {
    return harness.prisma.order.findMany({
      where: { status: OrderStatus.PENDING },
      include: orderInclude,
    });
  }

  it("takes no stock while twenty buyers ask for the last piece", async () => {
    const product = await makeProduct(harness.prisma, { stock: 1 });
    const users = await makeUsers(harness.prisma, RACERS);
    await fillCarts(users, product.id, 1);

    const outcome = await placeAll(users);

    expect(outcome.wins).toHaveLength(RACERS);
    expect(outcome.wins.every((order) => order.status === "PENDING")).toBe(
      true,
    );
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(1);
    expect(after.sales_count).toBe(0);
  });

  it("accepts the last piece for exactly one of twenty pending orders", async () => {
    const product = await makeProduct(harness.prisma, { stock: 1 });
    const users = await makeUsers(harness.prisma, RACERS);
    await fillCarts(users, product.id, 1);
    await placeAll(users);
    const rows = await pendingRows();
    expect(rows).toHaveLength(RACERS);

    const outcome = await race(
      rows.map(
        (row, index) => () =>
          harness.orders.applyStatus(
            row,
            index % 2 === 0 ? OrderStatus.CONFIRMED : OrderStatus.PAID,
          ),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(outcome.errors).toHaveLength(RACERS - 1);
    // The studio is told which piece ran out and how many are left.
    expect(
      outcome.errors.filter(
        (message) =>
          !message.startsWith("Not enough stock to accept this order") ||
          !message.includes("has 0 left, the order needs 1"),
      ),
    ).toEqual([]);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(0);
    expect(after.sales_count).toBe(1);
    // A refused approval rolls back with its status change, so the rest stay pending.
    expect(
      await harness.prisma.order.count({
        where: { status: OrderStatus.PENDING },
      }),
    ).toBe(RACERS - 1);
  });

  it("never splits three in stock across two-piece approvals", async () => {
    const product = await makeProduct(harness.prisma, { stock: 3 });
    const users = await makeUsers(harness.prisma, RACERS);
    await fillCarts(users, product.id, 2);
    await placeAll(users);
    const rows = await pendingRows();

    const outcome = await race(
      rows.map(
        (row) => () => harness.orders.applyStatus(row, OrderStatus.CONFIRMED),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(1);
    expect(after.sales_count).toBe(2);
  });

  it("refuses a buyer's next order once the pending cap is reached", async () => {
    const product = await makeProduct(harness.prisma, { stock: 10 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");

    for (let index = 0; index < MAX_PENDING_ORDERS; index += 1) {
      await harness.cart.add(user.id, { product_id: product.id, quantity: 1 });
      await placeAtQuote(harness, user.id, { address_id: user.address_id });
    }
    await harness.cart.add(user.id, { product_id: product.id, quantity: 1 });

    await expect(
      placeAtQuote(harness, user.id, { address_id: user.address_id }),
    ).rejects.toThrow(
      `You already have ${MAX_PENDING_ORDERS} orders waiting for the studio`,
    );
    expect(await harness.prisma.order.count()).toBe(MAX_PENDING_ORDERS);
    // The refused cart stays put for when a slot opens up.
    expect(
      await harness.prisma.cartItem.count({ where: { user_id: user.id } }),
    ).toBe(1);

    // Once the studio accepts one, the queue has room again.
    const [first] = await pendingRows();
    if (!first) throw new Error("no pending order");
    await harness.orders.applyStatus(first, OrderStatus.CONFIRMED);
    await expect(
      placeAtQuote(harness, user.id, { address_id: user.address_id }),
    ).resolves.toMatchObject({ status: OrderStatus.PENDING });
  });

  it("gives back the coupon but no stock when a pending order is cancelled", async () => {
    const product = await makeProduct(harness.prisma, { stock: 5 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await fillCarts([user], product.id, 2);
    await harness.prisma.coupon.create({
      data: { code: "KILN", kind: CouponKind.FIXED, value: 100, max_uses: 1 },
    });
    const order = await placeAtQuote(harness, user.id, {
      address_id: user.address_id,
      coupon_code: "KILN",
    });
    expect(
      (
        await harness.prisma.coupon.findUniqueOrThrow({
          where: { code: "KILN" },
        })
      ).uses_count,
    ).toBe(1);

    await harness.orders.cancel(user.id, order.id, null);

    const coupon = await harness.prisma.coupon.findUniqueOrThrow({
      where: { code: "KILN" },
    });
    expect(coupon.uses_count).toBe(0);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(5);
    expect(after.sales_count).toBe(0);
  });

  it("redeems a single-use coupon once", async () => {
    const product = await makeProduct(harness.prisma, { stock: RACERS });
    const users = await makeUsers(harness.prisma, RACERS);
    await fillCarts(users, product.id, 1);
    await harness.prisma.coupon.create({
      data: {
        code: "LASTONE",
        kind: CouponKind.FIXED,
        value: 200,
        max_uses: 1,
      },
    });

    const outcome = await placeAll(users, "LASTONE");

    expect(outcome.wins).toHaveLength(1);
    const coupon = await harness.prisma.coupon.findUniqueOrThrow({
      where: { code: "LASTONE" },
    });
    expect(coupon.uses_count).toBe(1);
    expect(
      await harness.prisma.order.count({ where: { coupon_id: coupon.id } }),
    ).toBe(1);
    expect(outcome.wins[0]?.discount).toBe(200);
  });

  it("cancels an order once and returns the stock exactly once", async () => {
    const product = await makeProduct(harness.prisma, { stock: 5 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await fillCarts([user], product.id, 2);
    const order = await placeAtQuote(harness, user.id, {
      address_id: user.address_id,
    });
    const [placed] = await pendingRows();
    if (!placed) throw new Error("no pending order");
    await harness.orders.applyStatus(placed, OrderStatus.CONFIRMED);
    expect(
      (
        await harness.prisma.product.findUniqueOrThrow({
          where: { id: product.id },
        })
      ).stock,
    ).toBe(3);

    const outcome = await race(
      Array.from(
        { length: RACERS },
        () => () => harness.orders.cancel(user.id, order.id, "changed my mind"),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(5);
    expect(after.sales_count).toBe(0);
    const row = await harness.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(row.status).toBe(OrderStatus.CANCELLED);
  });

  it("lets only one of two admin transitions land on the same order", async () => {
    const product = await makeProduct(harness.prisma, { stock: 5 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await fillCarts([user], product.id, 1);
    const placed = await placeAtQuote(harness, user.id, {
      address_id: user.address_id,
    });
    const current = await harness.prisma.order.findUniqueOrThrow({
      where: { id: placed.id },
      include: orderInclude,
    });

    const outcome = await race([
      () => harness.orders.applyStatus(current, OrderStatus.CONFIRMED),
      () => harness.orders.applyStatus(current, OrderStatus.CANCELLED),
      () => harness.orders.applyStatus(current, OrderStatus.CONFIRMED),
      () => harness.orders.applyStatus(current, OrderStatus.CANCELLED),
    ]);

    expect(outcome.wins).toHaveLength(1);
    const winner = outcome.wins[0];
    const row = await harness.prisma.order.findUniqueOrThrow({
      where: { id: placed.id },
    });
    expect(row.status).toBe(winner?.status);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    // Stock comes back only when the cancellation is the transition that landed.
    expect(after.stock).toBe(row.status === OrderStatus.CANCELLED ? 5 : 4);
    expect(after.sales_count).toBe(
      row.status === OrderStatus.CANCELLED ? 0 : 1,
    );
  });

  it("refuses an order whose price moved while checkout was in flight", async () => {
    const product = await makeProduct(harness.prisma, {
      stock: 5,
      price: 1000,
    });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await fillCarts([user], product.id, 1);

    // The writer holds the row while checkout runs, so the order prices from the committed
    // shelf and the total the shopper was shown no longer matches it.
    const writer = await openWriter();
    await writer.query("BEGIN");
    await writer.query("UPDATE products SET price = $1 WHERE id = $2", [
      4000,
      product.id,
    ]);
    const placing = placeAtQuote(harness, user.id, {
      address_id: user.address_id,
    });
    void placing.catch(() => undefined);
    await settle(300);
    await writer.query("COMMIT");
    await writer.end();

    await expect(placing).rejects.toThrow(CART_CHANGED);
    expect(await harness.prisma.order.count()).toBe(0);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: product.id },
    });
    expect(after.stock).toBe(5);
  });

  it("refuses an order when a piece is retired while checkout is in flight", async () => {
    const staying = await makeProduct(harness.prisma, { stock: 5 });
    const retiring = await makeProduct(harness.prisma, { stock: 5 });
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    await harness.prisma.cartItem.createMany({
      data: [
        { user_id: user.id, product_id: staying.id, quantity: 1 },
        { user_id: user.id, product_id: retiring.id, quantity: 1 },
      ],
    });

    const writer = await openWriter();
    await writer.query("BEGIN");
    await writer.query("UPDATE products SET is_active = false WHERE id = $1", [
      retiring.id,
    ]);
    const placing = placeAtQuote(harness, user.id, {
      address_id: user.address_id,
    });
    void placing.catch(() => undefined);
    await settle(300);
    await writer.query("COMMIT");
    await writer.end();

    await expect(placing).rejects.toThrow("no longer available");
    expect(await harness.prisma.order.count()).toBe(0);
    const after = await harness.prisma.product.findUniqueOrThrow({
      where: { id: staying.id },
    });
    expect(after.stock).toBe(5);
  });
});

describe("studio notes on an order", () => {
  let harness: Harness;
  const mail = new MailRecorder();

  beforeAll(async () => {
    harness = await createHarness({ mail });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetData(harness.prisma);
    mail.reset();
  });

  async function placeOrder(): Promise<{ id: string; email: string }> {
    const [buyer] = await makeUsers(harness.prisma, 1);
    if (!buyer) throw new Error("no user");
    const piece = await makeProduct(harness.prisma, { stock: 2 });
    await harness.cart.add(buyer.id, { product_id: piece.id, quantity: 1 });
    const order = await placeAtQuote(harness, buyer.id, {
      address_id: buyer.address_id,
    });
    const row = await harness.prisma.user.findUniqueOrThrow({
      where: { id: buyer.id },
      select: { email: true },
    });
    mail.reset();
    return { id: order.id, email: row.email };
  }

  it("files the note on the order and writes to the buyer once", async () => {
    const order = await placeOrder();
    // A photo the console already confirmed against the order-note spec.
    await harness.prisma.upload.create({
      data: {
        key: "orders/kiln.jpg",
        purpose: UploadPurpose.ORDER_NOTE,
        confirmed_at: new Date(),
      },
    });

    const result = await harness.orders.addNote({
      order_id: order.id,
      body: "  Glazed this morning  ",
      image_url: `${STUDIO_CDN}/orders/kiln.jpg`,
    });

    expect(result.studio_notes).toHaveLength(1);
    expect(result.studio_notes[0]?.body).toBe("Glazed this morning");
    expect(mail.to(order.email)).toHaveLength(1);
  });

  it("refuses a photo that is not in the studio bucket", async () => {
    const order = await placeOrder();

    await expect(
      harness.orders.addNote({
        order_id: order.id,
        body: "Glazed this morning",
        image_url: "https://evil.test/a.jpg",
      }),
    ).rejects.toThrow("Attach a photo uploaded to the studio");
    expect(await harness.prisma.orderNote.count()).toBe(0);
    expect(mail.sent).toEqual([]);
  });

  it("refuses a note with nothing in it", async () => {
    const order = await placeOrder();

    await expect(
      harness.orders.addNote({ order_id: order.id, body: "   " }),
    ).rejects.toThrow("Write something for the customer");
    expect(await harness.prisma.orderNote.count()).toBe(0);
  });

  it("refuses a note on an order that is not there", async () => {
    await expect(
      harness.orders.addNote({ order_id: "missing", body: "Glazed today" }),
    ).rejects.toThrow("Order not found");
  });
});
