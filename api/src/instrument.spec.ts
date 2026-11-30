import * as Sentry from "@sentry/nestjs";
import { describe, expect, it, vi } from "vitest";

import { env } from "@/config/env";

vi.mock("@sentry/nestjs", () => ({ init: vi.fn() }));

describe("Sentry instrumentation", () => {
  it("strips every credential header and the parsed cookies from an error report", async () => {
    env.SENTRY_DSN = "https://key@sentry.test/1";
    await import("./instrument.js");

    const beforeSend = vi.mocked(Sentry.init).mock.calls[0]?.[0]?.beforeSend;
    if (!beforeSend)
      throw new Error("Sentry was initialised without beforeSend");
    const report: Sentry.ErrorEvent = {
      type: undefined,
      request: {
        headers: {
          Authorization: "Bearer token",
          cookie: "__session=abc",
          "X-Schema-Key": "schema-secret",
          "x-visitor-key": "visitor-secret",
          "user-agent": "Mozilla/5.0",
        },
        cookies: { __session: "abc" },
      },
    };

    const scrubbed = await beforeSend(report, {});

    expect(scrubbed?.request?.headers).toEqual({ "user-agent": "Mozilla/5.0" });
    // The SDK keeps parsed cookies apart from the raw header, so those go too.
    expect(scrubbed?.request?.cookies).toBeUndefined();
  });

  it("strips the same credentials from a sampled transaction", async () => {
    env.SENTRY_DSN = "https://key@sentry.test/1";
    await import("./instrument.js");

    const beforeSendTransaction = vi.mocked(Sentry.init).mock.calls[0]?.[0]
      ?.beforeSendTransaction;
    if (!beforeSendTransaction)
      throw new Error("Sentry was initialised without beforeSendTransaction");
    const trace: Parameters<typeof beforeSendTransaction>[0] = {
      type: "transaction",
      request: {
        headers: { authorization: "Bearer token", accept: "*/*" },
        cookies: { __session: "abc" },
      },
    };

    const scrubbed = await beforeSendTransaction(trace, {});

    expect(scrubbed?.request?.headers).toEqual({ accept: "*/*" });
    expect(scrubbed?.request?.cookies).toBeUndefined();
  });
});
