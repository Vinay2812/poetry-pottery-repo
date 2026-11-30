import type { AdminStudioVisitsFilterInput } from "@/graphql/generated/graphql";

import type { AdminStatusTone } from "@/features/admin/ui";
import type { QueryValues } from "@/features/admin/shell";

export const VISITS_PAGE_SIZE = 20;

// The studio reads dates in Indian time, so a day in the URL means a day in the studio.
const IST_OFFSET = "+05:30";
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function toDayIso(day: string | undefined, time: string): string | null {
  if (!day || !DAY_PATTERN.test(day)) return null;
  const iso = `${day}T${time}${IST_OFFSET}`;
  return Number.isNaN(new Date(iso).getTime()) ? null : iso;
}

export function toDayStartIso(day: string | undefined): string | null {
  return toDayIso(day, "00:00:00.000");
}

/** The "to" day is inclusive, so it has to reach the last millisecond of it. */
export function toDayEndIso(day: string | undefined): string | null {
  return toDayIso(day, "23:59:59.999");
}

export interface VisitRow {
  id: string;
  startsAt: string;
  endsAt: string;
  name: string;
  phone: string;
  note: string | null;
  approvedAt: string | null;
  cancelledAt: string | null;
  customerEmail: string;
  customerId: number;
}

export function toVisitRow(row: {
  visit: {
    id: string;
    starts_at: string;
    ends_at: string;
    name: string;
    phone: string;
    note: string | null;
    approved_at: string | null;
    cancelled_at: string | null;
  };
  customer: { id: number; email: string };
}): VisitRow {
  return {
    id: row.visit.id,
    startsAt: row.visit.starts_at,
    endsAt: row.visit.ends_at,
    name: row.visit.name,
    phone: row.visit.phone,
    note: row.visit.note,
    approvedAt: row.visit.approved_at,
    cancelledAt: row.visit.cancelled_at,
    customerEmail: row.customer.email,
    customerId: row.customer.id,
  };
}

export function toVisitsFilter(
  values: QueryValues,
  page: number,
): AdminStudioVisitsFilterInput {
  return {
    page,
    limit: VISITS_PAGE_SIZE,
    search: values.search ?? null,
    from: toDayStartIso(values.from),
    to: toDayEndIso(values.to),
    include_cancelled: values.cancelled === "1" ? true : null,
    awaiting: values.awaiting === "1" ? true : null,
  };
}

export type VisitState = "requested" | "approved" | "past" | "cancelled";

/** A request holds nothing until approved; a window that has closed is past either way. */
export function toVisitState(
  approvedAt: string | null,
  cancelledAt: string | null,
  endsAt: string,
  now: Date,
): VisitState {
  if (cancelledAt !== null) return "cancelled";
  if (Date.parse(endsAt) <= now.getTime()) return "past";
  return approvedAt === null ? "requested" : "approved";
}

const VISIT_LABEL: Record<VisitState, string> = {
  requested: "Requested",
  approved: "Approved",
  past: "Past",
  cancelled: "Cancelled",
};

const VISIT_TONE: Record<VisitState, AdminStatusTone> = {
  requested: "warn",
  approved: "live",
  past: "neutral",
  cancelled: "quiet",
};

export function visitStatusLabel(state: VisitState): string {
  return VISIT_LABEL[state];
}

export function visitStatusTone(state: VisitState): AdminStatusTone {
  return VISIT_TONE[state];
}

/** Only a visit still to come can be called off or turned down. */
export function canCancelVisit(state: VisitState): boolean {
  return state === "approved" || state === "requested";
}

/** Approving a request is what holds its window, and only before the window begins. */
export function canApproveVisit(
  state: VisitState,
  startsAt: string,
  now: Date,
): boolean {
  return state === "requested" && Date.parse(startsAt) > now.getTime();
}

/** A visit as the table shows it: the state is read once, against one moment, by the container. */
export interface VisitTableRow extends VisitRow {
  statusLabel: string;
  statusTone: AdminStatusTone;
  canCancel: boolean;
  canApprove: boolean;
}

export function toVisitTableRow(row: VisitRow, now: Date): VisitTableRow {
  const state = toVisitState(row.approvedAt, row.cancelledAt, row.endsAt, now);
  return {
    ...row,
    statusLabel: visitStatusLabel(state),
    statusTone: visitStatusTone(state),
    canCancel: canCancelVisit(state),
    canApprove: canApproveVisit(state, row.startsAt, now),
  };
}

/** Half an hour reads better as one range than as two timestamps. */
export function describeWindow(startLabel: string, endLabel: string): string {
  return `${startLabel} – ${endLabel}`;
}

export type VisitPatch = {
  kind: "cancel" | "approve";
  id: string;
  at: string;
};

export function applyVisitPatch(
  rows: VisitRow[],
  patch: VisitPatch,
): VisitRow[] {
  return rows.map((row) => {
    if (row.id !== patch.id) return row;
    return patch.kind === "cancel"
      ? { ...row, cancelledAt: patch.at }
      : { ...row, approvedAt: patch.at };
  });
}
