import { describe, expect, it } from "vitest";

import {
  DEAD_LETTER_EXCHANGE,
  DEAD_LETTER_QUEUE,
  DELAYED_JOB_NAMES,
  DELAYS,
  delayQueueNameFor,
  JOB_NAMES,
  jobForDelayQueue,
  type JobName,
  jobSchemas,
  QUEUE_EXCHANGE,
  queueNameFor,
  RETRY,
  retryQueueNameFor,
} from "./jobs";

describe("search indexing job payloads", () => {
  it("accepts an integer id", () => {
    expect(jobSchemas["search.index-product"].parse({ productId: 12 })).toEqual(
      { productId: 12 },
    );
    expect(jobSchemas["search.index-event"].parse({ eventId: 3 })).toEqual({
      eventId: 3,
    });
  });

  it("rejects a float, a string, a missing field and a non-object", () => {
    expect(() =>
      jobSchemas["search.index-product"].parse({ productId: 1.5 }),
    ).toThrow();
    expect(() =>
      jobSchemas["search.index-product"].parse({ productId: "12" }),
    ).toThrow();
    expect(() => jobSchemas["search.index-product"].parse({})).toThrow();
    expect(() => jobSchemas["search.index-product"].parse(null)).toThrow();
    expect(() =>
      jobSchemas["search.index-event"].parse({ productId: 12 }),
    ).toThrow();
  });
});

describe("back in stock job payload", () => {
  it("accepts an integer product id and nothing else", () => {
    expect(jobSchemas["notify.back-in-stock"].parse({ productId: 12 })).toEqual(
      { productId: 12 },
    );
    expect(() =>
      jobSchemas["notify.back-in-stock"].parse({ productId: "12" }),
    ).toThrow();
    expect(() => jobSchemas["notify.back-in-stock"].parse({})).toThrow();
  });
});

describe("mail send job payload", () => {
  const message = {
    to: "potter@example.com",
    subject: "Order received",
    html: "<p>Thanks</p>",
  };

  it("accepts a message with and without a text part", () => {
    expect(jobSchemas["mail.send"].parse(message)).toEqual(message);
    expect(
      jobSchemas["mail.send"].parse({ ...message, text: "Thanks" }),
    ).toEqual({ ...message, text: "Thanks" });
  });

  it("rejects an empty recipient, subject or body", () => {
    expect(() =>
      jobSchemas["mail.send"].parse({ ...message, to: "" }),
    ).toThrow();
    expect(() =>
      jobSchemas["mail.send"].parse({ ...message, subject: "" }),
    ).toThrow();
    expect(() =>
      jobSchemas["mail.send"].parse({ ...message, html: "" }),
    ).toThrow();
  });

  it("takes exactly one well-formed recipient, so a bad producer cannot fan a mail out", () => {
    for (const to of [
      "not-an-address",
      "a@example.com, b@example.com",
      "a@example.com;b@example.com",
      "Potter <potter@example.com>",
      "potter@example.com\r\nBcc: x@example.com",
    ]) {
      expect(() => jobSchemas["mail.send"].parse({ ...message, to })).toThrow();
    }
  });

  it("rejects a missing field, a wrong type and a non-object", () => {
    expect(() =>
      jobSchemas["mail.send"].parse({
        to: message.to,
        subject: message.subject,
      }),
    ).toThrow();
    expect(() =>
      jobSchemas["mail.send"].parse({ ...message, text: 42 }),
    ).toThrow();
    expect(() => jobSchemas["mail.send"].parse("mail.send")).toThrow();
  });
});

describe("delete object job payload", () => {
  it("accepts a non-empty key and nothing else", () => {
    expect(
      jobSchemas["storage.delete-object"].parse({
        key: "customization/7/a.jpg",
      }),
    ).toEqual({ key: "customization/7/a.jpg" });
    expect(() =>
      jobSchemas["storage.delete-object"].parse({ key: "" }),
    ).toThrow();
    expect(() => jobSchemas["storage.delete-object"].parse({})).toThrow();
    expect(() =>
      jobSchemas["storage.delete-object"].parse({ key: 42 }),
    ).toThrow();
  });
});

describe("upload expiry job payload", () => {
  it("accepts a non-empty key and nothing else", () => {
    expect(
      jobSchemas["upload.expire"].parse({ key: "reviews/7/a.jpg" }),
    ).toEqual({ key: "reviews/7/a.jpg" });
    expect(() => jobSchemas["upload.expire"].parse({ key: "" })).toThrow();
    expect(() => jobSchemas["upload.expire"].parse({})).toThrow();
    expect(() => jobSchemas["upload.expire"].parse({ key: 42 })).toThrow();
  });
});

describe("queue topology", () => {
  const jobNames: JobName[] = [
    "search.index-product",
    "search.index-event",
    "notify.back-in-stock",
    "mail.send",
    "storage.delete-object",
    "upload.expire",
  ];

  it("names one durable queue per job under the topic exchange", () => {
    expect(Object.keys(jobSchemas)).toEqual(jobNames);
    expect(JOB_NAMES).toEqual(jobNames);
    expect(jobNames.map(queueNameFor)).toEqual([
      "poetry.search.index-product",
      "poetry.search.index-event",
      "poetry.notify.back-in-stock",
      "poetry.mail.send",
      "poetry.storage.delete-object",
      "poetry.upload.expire",
    ]);
  });

  it("gives every job its own retry queue and a bounded retry budget", () => {
    expect(retryQueueNameFor("mail.send")).toBe("poetry.mail.send.retry");
    expect(RETRY.maxAttempts).toBeGreaterThan(1);
    expect(RETRY.delayMs).toBeGreaterThan(0);
  });

  it("parks an upload expiry for a day on its own delay queue and finds its way back", () => {
    expect(DELAYED_JOB_NAMES).toEqual(["upload.expire"]);
    expect(DELAYS["upload.expire"]).toBe(24 * 60 * 60 * 1000);
    expect(delayQueueNameFor("upload.expire")).toBe(
      "poetry.upload.expire.delay",
    );
    expect(jobForDelayQueue("poetry.upload.expire.delay")).toBe(
      "upload.expire",
    );
    expect(jobForDelayQueue("poetry.mail.send")).toBeNull();
  });

  it("keeps the exchange and dead-letter names the module binds", () => {
    expect(QUEUE_EXCHANGE).toBe("poetry");
    expect(DEAD_LETTER_EXCHANGE).toBe("poetry.dlx");
    expect(DEAD_LETTER_QUEUE).toBe("poetry.dead-letters");
  });
});
