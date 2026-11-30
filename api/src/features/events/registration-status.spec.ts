import { RegistrationStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { BadRequestException } from "@nestjs/common";

import {
  assertNotLateAdmission,
  assertNotPaymentStepForFreeSeat,
  canTransition,
  customerCanCancel,
  isPaidPlace,
  LIVE_STATUSES,
  nextAdminStatuses,
  releasesSeats,
  SEAT_HOLDING,
  takesSeats,
} from "./registration-status";

const NOW = new Date("2026-11-22T10:00:00Z");
const AHEAD = new Date("2026-11-29T10:00:00Z");
const BEGUN = new Date("2026-06-27T10:00:00Z");

describe("registration status rules", () => {
  it("allows the studio flow and blocks reopening closed registrations", () => {
    expect(
      canTransition(RegistrationStatus.PENDING, RegistrationStatus.APPROVED),
    ).toBe(true);
    expect(
      canTransition(RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED),
    ).toBe(true);
    expect(
      canTransition(RegistrationStatus.CONFIRMED, RegistrationStatus.PENDING),
    ).toBe(false);
    expect(
      canTransition(RegistrationStatus.REJECTED, RegistrationStatus.APPROVED),
    ).toBe(false);
  });

  it("offers the studio the shared moves, less Approved for a free seat", () => {
    expect(
      nextAdminStatuses(RegistrationStatus.PENDING, 1200, AHEAD, NOW),
    ).toEqual([
      RegistrationStatus.APPROVED,
      RegistrationStatus.CONFIRMED,
      RegistrationStatus.REJECTED,
      RegistrationStatus.CANCELLED,
    ]);
    expect(
      nextAdminStatuses(RegistrationStatus.PENDING, 0, AHEAD, NOW),
    ).toEqual([
      RegistrationStatus.CONFIRMED,
      RegistrationStatus.REJECTED,
      RegistrationStatus.CANCELLED,
    ]);
    // A free seat approved before the rule can still be confirmed.
    expect(
      nextAdminStatuses(RegistrationStatus.APPROVED, 0, AHEAD, NOW),
    ).toEqual([
      RegistrationStatus.CONFIRMED,
      RegistrationStatus.REJECTED,
      RegistrationStatus.CANCELLED,
    ]);
    expect(
      nextAdminStatuses(RegistrationStatus.CONFIRMED, 0, AHEAD, NOW),
    ).toEqual([RegistrationStatus.CANCELLED]);
  });

  it("offers only the ways to close an unanswered request once its date has begun", () => {
    expect(
      nextAdminStatuses(RegistrationStatus.PENDING, 1200, BEGUN, NOW),
    ).toEqual([RegistrationStatus.REJECTED, RegistrationStatus.CANCELLED]);
  });

  it("still lets an approved booking be confirmed as paid after its date", () => {
    expect(
      nextAdminStatuses(RegistrationStatus.APPROVED, 1200, BEGUN, NOW),
    ).toEqual([
      RegistrationStatus.CONFIRMED,
      RegistrationStatus.REJECTED,
      RegistrationStatus.CANCELLED,
    ]);
    expect(
      nextAdminStatuses(RegistrationStatus.CONFIRMED, 1200, BEGUN, NOW),
    ).toEqual([RegistrationStatus.CANCELLED]);
  });

  it("refuses letting an unanswered request in once its date has begun", () => {
    const pending = RegistrationStatus.PENDING;
    expect(() =>
      assertNotLateAdmission(pending, RegistrationStatus.APPROVED, BEGUN, NOW),
    ).toThrow(BadRequestException);
    expect(() =>
      assertNotLateAdmission(pending, RegistrationStatus.CONFIRMED, BEGUN, NOW),
    ).toThrow(BadRequestException);
    expect(() =>
      assertNotLateAdmission(pending, RegistrationStatus.REJECTED, BEGUN, NOW),
    ).not.toThrow();
    expect(() =>
      assertNotLateAdmission(pending, RegistrationStatus.CONFIRMED, AHEAD, NOW),
    ).not.toThrow();
    expect(() =>
      assertNotLateAdmission(
        RegistrationStatus.APPROVED,
        RegistrationStatus.CONFIRMED,
        BEGUN,
        NOW,
      ),
    ).not.toThrow();
  });

  it("refuses Approved only for a free seat", () => {
    expect(() =>
      assertNotPaymentStepForFreeSeat(RegistrationStatus.APPROVED, 0),
    ).toThrow(BadRequestException);
    expect(() =>
      assertNotPaymentStepForFreeSeat(RegistrationStatus.APPROVED, 600),
    ).not.toThrow();
    expect(() =>
      assertNotPaymentStepForFreeSeat(RegistrationStatus.CONFIRMED, 0),
    ).not.toThrow();
  });

  it("holds seats only once the studio accepts, while a pending request stays live", () => {
    expect(SEAT_HOLDING).toEqual([
      RegistrationStatus.APPROVED,
      RegistrationStatus.CONFIRMED,
    ]);
    expect(LIVE_STATUSES).toEqual([
      RegistrationStatus.PENDING,
      RegistrationStatus.APPROVED,
      RegistrationStatus.CONFIRMED,
    ]);
  });

  it("takes seats when a pending request is approved or confirmed", () => {
    expect(
      takesSeats(RegistrationStatus.PENDING, RegistrationStatus.APPROVED),
    ).toBe(true);
    expect(
      takesSeats(RegistrationStatus.PENDING, RegistrationStatus.CONFIRMED),
    ).toBe(true);
    expect(
      takesSeats(RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED),
    ).toBe(false);
    // A rebooked row starts pending again and holds nothing.
    expect(
      takesSeats(RegistrationStatus.CANCELLED, RegistrationStatus.PENDING),
    ).toBe(false);
  });

  it("releases seats only when an accepted place closes", () => {
    expect(
      releasesSeats(RegistrationStatus.PENDING, RegistrationStatus.REJECTED),
    ).toBe(false);
    expect(
      releasesSeats(RegistrationStatus.PENDING, RegistrationStatus.CANCELLED),
    ).toBe(false);
    expect(
      releasesSeats(RegistrationStatus.APPROVED, RegistrationStatus.REJECTED),
    ).toBe(true);
    expect(
      releasesSeats(RegistrationStatus.CONFIRMED, RegistrationStatus.CANCELLED),
    ).toBe(true);
    expect(
      releasesSeats(RegistrationStatus.APPROVED, RegistrationStatus.CONFIRMED),
    ).toBe(false);
  });
});

describe("customer cancellation", () => {
  it("treats only a confirmed place with money taken as paid", () => {
    expect(isPaidPlace(RegistrationStatus.CONFIRMED, 1800)).toBe(true);
    expect(isPaidPlace(RegistrationStatus.CONFIRMED, 0)).toBe(false);
    expect(isPaidPlace(RegistrationStatus.APPROVED, 1800)).toBe(false);
  });

  it("lets a guest withdraw before the date while nothing is paid", () => {
    const cases: [RegistrationStatus, number, Date, boolean][] = [
      [RegistrationStatus.PENDING, 1800, AHEAD, true],
      [RegistrationStatus.APPROVED, 1800, AHEAD, true],
      [RegistrationStatus.CONFIRMED, 1800, AHEAD, false],
      [RegistrationStatus.CONFIRMED, 0, AHEAD, true],
      [RegistrationStatus.CONFIRMED, 0, BEGUN, false],
      [RegistrationStatus.APPROVED, 1800, BEGUN, false],
      [RegistrationStatus.CANCELLED, 0, AHEAD, false],
      [RegistrationStatus.REJECTED, 1800, AHEAD, false],
    ];
    for (const [status, total, startsAt, expected] of cases) {
      expect(customerCanCancel(status, total, startsAt, NOW)).toBe(expected);
    }
  });
});
