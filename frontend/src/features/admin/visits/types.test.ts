import { describe, expect, it } from "vitest";

import {
  applyVisitPatch,
  canApproveVisit,
  canCancelVisit,
  describeWindow,
  toDayEndIso,
  toDayStartIso,
  toVisitRow,
  toVisitState,
  toVisitTableRow,
  toVisitsFilter,
  type VisitRow,
  VISITS_PAGE_SIZE,
  visitStatusLabel,
  visitStatusTone,
} from "./types";

function row(overrides: Partial<VisitRow> = {}): VisitRow {
  return {
    id: "VIS1",
    startsAt: "2026-09-20T06:30:00.000Z",
    endsAt: "2026-09-20T07:00:00.000Z",
    name: "Anjali Rao",
    phone: "9123456789",
    note: null,
    approvedAt: "2026-09-18T04:00:00.000Z",
    cancelledAt: null,
    customerEmail: "anjali@example.com",
    customerId: 7,
    ...overrides,
  };
}

describe("toVisitRow", () => {
  it("flattens the visit and the account that booked it", () => {
    expect(
      toVisitRow({
        visit: {
          id: "VIS1",
          starts_at: "2026-09-20T06:30:00.000Z",
          ends_at: "2026-09-20T07:00:00.000Z",
          name: "Anjali Rao",
          phone: "9123456789",
          note: "Coming with a friend.",
          approved_at: "2026-09-18T04:00:00.000Z",
          cancelled_at: null,
        },
        customer: { id: 7, email: "anjali@example.com" },
      }),
    ).toMatchObject({
      id: "VIS1",
      note: "Coming with a friend.",
      approvedAt: "2026-09-18T04:00:00.000Z",
      cancelledAt: null,
      customerEmail: "anjali@example.com",
      customerId: 7,
    });
  });
});

describe("toDayStartIso and toDayEndIso", () => {
  it("reads a day as a day in the studio", () => {
    expect(toDayStartIso("2026-09-20")).toBe("2026-09-20T00:00:00.000+05:30");
    expect(toDayEndIso("2026-09-20")).toBe("2026-09-20T23:59:59.999+05:30");
  });

  it("ignores anything that is not a day", () => {
    expect(toDayStartIso("soon")).toBeNull();
    expect(toDayEndIso(undefined)).toBeNull();
  });
});

describe("toVisitsFilter", () => {
  it("carries the search, the range and the cancelled toggle", () => {
    expect(
      toVisitsFilter(
        {
          search: "Anjali",
          from: "2026-09-20",
          to: "2026-09-21",
          cancelled: "1",
          awaiting: "1",
        },
        2,
      ),
    ).toEqual({
      page: 2,
      limit: VISITS_PAGE_SIZE,
      search: "Anjali",
      from: "2026-09-20T00:00:00.000+05:30",
      to: "2026-09-21T23:59:59.999+05:30",
      include_cancelled: true,
      awaiting: true,
    });
  });

  it("leaves cancelled windows out by default", () => {
    expect(toVisitsFilter({}, 1).include_cancelled).toBeNull();
  });
});

describe("visit state", () => {
  const endsAt = "2026-09-20T07:00:00.000Z";
  const before = new Date("2026-09-20T06:00:00.000Z");
  const after = new Date("2026-09-20T08:00:00.000Z");

  const approved = "2026-09-18T04:00:00.000Z";

  it("separates a request, an approved visit, a past one and a cancelled one", () => {
    expect(toVisitState(null, null, endsAt, before)).toBe("requested");
    expect(toVisitState(approved, null, endsAt, before)).toBe("approved");
    expect(toVisitState(approved, null, endsAt, after)).toBe("past");
    expect(toVisitState(null, null, endsAt, after)).toBe("past");
    expect(
      toVisitState(approved, "2026-09-18T05:00:00.000Z", endsAt, before),
    ).toBe("cancelled");
  });

  it("lets only a request that has not begun be approved", () => {
    const startsAt = "2026-09-20T06:30:00.000Z";
    expect(canApproveVisit("requested", startsAt, before)).toBe(true);
    expect(
      canApproveVisit(
        "requested",
        startsAt,
        new Date("2026-09-20T06:45:00.000Z"),
      ),
    ).toBe(false);
    expect(canApproveVisit("approved", startsAt, before)).toBe(false);
    expect(canApproveVisit("past", startsAt, before)).toBe(false);
    expect(canApproveVisit("cancelled", startsAt, before)).toBe(false);
    expect(visitStatusLabel("requested")).toBe("Requested");
    expect(visitStatusTone("requested")).toBe("warn");
  });

  it("labels each state and lets only a visit to come be cancelled", () => {
    expect(canCancelVisit("requested")).toBe(true);
    expect(visitStatusLabel("approved")).toBe("Approved");
    expect(visitStatusLabel("past")).toBe("Past");
    expect(visitStatusLabel("cancelled")).toBe("Cancelled");
    expect(visitStatusTone("approved")).toBe("live");
    expect(visitStatusTone("past")).toBe("neutral");
    expect(canCancelVisit("approved")).toBe(true);
    expect(canCancelVisit("past")).toBe(false);
    expect(canCancelVisit("cancelled")).toBe(false);
  });
});

describe("describeWindow", () => {
  it("reads half an hour as one range", () => {
    expect(describeWindow("20 Sep, 12:00 pm", "12:30 pm")).toBe(
      "20 Sep, 12:00 pm – 12:30 pm",
    );
  });
});

describe("applyVisitPatch", () => {
  it("stamps only the cancelled row", () => {
    const rows = [row({ id: "a" }), row({ id: "b" })];
    const next = applyVisitPatch(rows, {
      kind: "cancel",
      id: "a",
      at: "2026-09-18T04:00:00.000Z",
    });
    expect(next[0]?.cancelledAt).toBe("2026-09-18T04:00:00.000Z");
    expect(next[1]?.cancelledAt).toBeNull();
  });

  it("stamps only the approved row", () => {
    const rows = [
      row({ id: "a", approvedAt: null }),
      row({ id: "b", approvedAt: null }),
    ];
    const next = applyVisitPatch(rows, {
      kind: "approve",
      id: "b",
      at: "2026-09-18T06:00:00.000Z",
    });
    expect(next[0]?.approvedAt).toBeNull();
    expect(next[1]?.approvedAt).toBe("2026-09-18T06:00:00.000Z");
  });
});

describe("toVisitTableRow", () => {
  it("reads the state once and hands the table words, a tone and a yes or no", () => {
    const now = new Date("2026-09-20T12:00:00.000Z");
    expect(toVisitTableRow(row(), now)).toMatchObject({
      statusLabel: "Past",
      statusTone: "neutral",
      canCancel: false,
      canApprove: false,
    });
    expect(
      toVisitTableRow(row(), new Date("2026-09-19T00:00:00.000Z")),
    ).toMatchObject({
      statusLabel: "Approved",
      canCancel: true,
      canApprove: false,
    });
    expect(
      toVisitTableRow(
        row({ approvedAt: null }),
        new Date("2026-09-19T00:00:00.000Z"),
      ),
    ).toMatchObject({
      statusLabel: "Requested",
      canCancel: true,
      canApprove: true,
    });
  });
});
