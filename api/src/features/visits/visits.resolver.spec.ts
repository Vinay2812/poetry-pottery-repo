import { GUARDS_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { UserRole } from "@prisma/client";

import type { AuthUser } from "@/common/clerk/clerk.type";
import { AuthGuard } from "@/common/guards/auth.guard";
import {
  FORM_THROTTLE_KEY,
  STRICT_THROTTLE_KEY,
} from "@/common/guards/gql-throttler.guard";
import { VisitsResolver } from "./visits.resolver";
import { VisitsService } from "./visits.service";
import type { StudioVisit, StudioVisitInput } from "./visits.type";

const visitsMock = {
  availability: vi.fn<VisitsService["availability"]>(),
  book: vi.fn<VisitsService["book"]>(),
};

function makeVisit(): StudioVisit {
  return {
    id: "visit1",
    starts_at: new Date("2026-09-19T06:30:00.000Z"),
    ends_at: new Date("2026-09-19T07:00:00.000Z"),
    name: "Maya",
    phone: "9123456789",
    note: null,
    approved_at: null,
    cancelled_at: null,
  };
}

function makeInput(): StudioVisitInput {
  return {
    starts_at: new Date("2026-09-19T06:30:00.000Z"),
    name: "Maya",
    phone: "9123456789",
  };
}

function handlerOf(field: string): (...args: never[]) => unknown {
  return Object.getOwnPropertyDescriptor(VisitsResolver.prototype, field)
    ?.value as (...args: never[]) => unknown;
}

describe("VisitsResolver", () => {
  let resolver: VisitsResolver;

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        VisitsResolver,
        { provide: VisitsService, useValue: visitsMock },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    resolver = moduleRef.get(VisitsResolver);
  });

  it("passes the calendar bounds through untouched", async () => {
    visitsMock.availability.mockResolvedValue([]);

    await resolver.studioVisitAvailability("2026-09-19", 7);

    expect(visitsMock.availability).toHaveBeenCalledWith("2026-09-19", 7);
  });

  it("files the request against the signed-in visitor's account", async () => {
    visitsMock.book.mockResolvedValue(makeVisit());

    const input = makeInput();
    const user: AuthUser = {
      db_user_id: 7,
      role: UserRole.USER,
      auth_id: "user_visitor",
    };
    await resolver.bookStudioVisit(input, user);

    expect(visitsMock.book).toHaveBeenCalledWith(input, 7);
  });

  it("keeps the calendar public", () => {
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        handlerOf("studioVisitAvailability"),
      ),
    ).toBeUndefined();
  });

  it("turns away a signed-out booking at the guard", () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      handlerOf("bookStudioVisit"),
    ) as unknown[];

    expect(guards).toContain(AuthGuard);
  });

  it("throttles booking strictly, not as a signed-out form", () => {
    const handler = handlerOf("bookStudioVisit");

    expect(Reflect.getMetadata(STRICT_THROTTLE_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(FORM_THROTTLE_KEY, handler)).toBeUndefined();
  });
});
