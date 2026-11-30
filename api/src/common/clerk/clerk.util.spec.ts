import { clerkMiddleware } from "@clerk/express";
import { describe, expect, it, vi } from "vitest";

import { env } from "@/config/env";
import { clerkAuthMiddleware } from "./clerk.util";

vi.mock("@clerk/express", () => ({
  getAuth: vi.fn(),
  clerkMiddleware: vi.fn(() => vi.fn()),
}));

describe("clerkAuthMiddleware", () => {
  it("accepts only session tokens minted for the storefront's own origins", () => {
    clerkAuthMiddleware();

    expect(clerkMiddleware).toHaveBeenCalledWith({
      authorizedParties: env.CORS_ORIGINS,
    });
  });
});
