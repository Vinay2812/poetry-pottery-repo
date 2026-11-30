import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { env } from "@/config/env";
import { MailService } from "@/mail/mail.service";
import {
  studioVisitApprovedMail,
  studioVisitCancelledMail,
  studioVisitMail,
  studioVisitRequestedMail,
} from "@/mail/templates/visits";
import { LockNamespace } from "@/prisma/lock";
import { PrismaService } from "@/prisma/prisma.service";
import { normalisePhone } from "@/features/addresses/address-validation";
import {
  addDays,
  buildAvailability,
  checkSlots,
  type Occupant,
  type ScheduleConfig,
  toWallClock,
} from "@/features/workshops/schedule";
import type { StudioVisit, StudioVisitInput, VisitDay } from "./visits.type";

// Half an hour is long enough to see the studio and short enough to give away for free.
export const VISIT_SLOT_MINUTES = 30;
const VISIT_WINDOW_DAYS = 14;
const MAX_DAYS = 21;
const MINUTE = 60_000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

// A calendar day the rest of the schedule can work from: shaped right and a real date.
function isDateKey(value: string): boolean {
  if (!DATE_KEY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime());
}

// Used when the studio has no wheel-session config to take its hours from.
const FALLBACK_HOURS = {
  timezone: "Asia/Kolkata",
  opening_minutes: 720,
  closing_minutes: 1140,
  closed_weekdays: [] as number[],
};

const visitSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters")
    .max(80, "Name must be 80 characters or fewer"),
  phone: z
    .string()
    .trim()
    .transform((value, ctx) => {
      const phone = normalisePhone(value);
      if (phone === null) {
        ctx.addIssue({
          code: "custom",
          message: "Enter a valid 10-digit phone number",
        });
        return z.NEVER;
      }
      return phone;
    }),
  note: z
    .string()
    .trim()
    .max(500, "Note must be 500 characters or fewer")
    .nullish()
    .transform((value) => value || null),
});

export type VisitFields = z.infer<typeof visitSchema>;

// Waiting on the studio: a request nobody has approved or turned down whose window is still ahead.
export function waitingVisitWhere(now: Date): Prisma.StudioVisitWhereInput {
  return { starts_at: { gte: now }, cancelled_at: null, approved_at: null };
}

export function parseVisitInput(input: StudioVisitInput): VisitFields {
  const result = visitSchema.safeParse(input);
  if (!result.success) {
    throw new BadRequestException(
      result.error.issues[0]?.message ?? "Check the visit details",
    );
  }
  return result.data;
}

@Injectable()
export class VisitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  // Visits run on the studio's own opening hours, one person per window.
  async config(): Promise<ScheduleConfig> {
    const studio = await this.prisma.workshopConfig.findFirst({
      where: { is_active: true },
      orderBy: { id: "asc" },
      select: {
        timezone: true,
        opening_minutes: true,
        closing_minutes: true,
        closed_weekdays: true,
      },
    });
    const hours = studio ?? FALLBACK_HOURS;
    return {
      timezone: hours.timezone,
      opening_minutes: hours.opening_minutes,
      closing_minutes: hours.closing_minutes,
      slot_minutes: VISIT_SLOT_MINUTES,
      capacity_per_slot: 1,
      booking_window_days: VISIT_WINDOW_DAYS,
      slot_span_days: 1,
      closed_weekdays: hours.closed_weekdays,
    };
  }

  async availability(
    from: string | null | undefined,
    days: number | null | undefined,
  ): Promise<VisitDay[]> {
    // The calendar is a public query, so a hand-written date has to be turned away, not parsed.
    // An omitted argument arrives as undefined, which means "from today" like null does.
    if (from != null && !isDateKey(from)) {
      throw new BadRequestException("from must be a YYYY-MM-DD date");
    }
    const config = await this.config();
    const now = new Date();
    const start = from ?? toWallClock(now, config.timezone).date;
    const span = Math.min(MAX_DAYS, Math.max(1, days ?? 7));
    const rangeStart = new Date(now.getTime() - MINUTE);
    const rangeEnd = new Date(
      Date.parse(`${addDays(start, span)}T00:00:00Z`) + 86_400_000,
    );
    const [blackouts, taken] = await Promise.all([
      this.prisma.workshopBlackout.findMany({
        where: { starts_at: { lt: rangeEnd }, ends_at: { gt: rangeStart } },
        select: { starts_at: true, ends_at: true, reason: true },
      }),
      this.occupants(rangeStart, rangeEnd),
    ]);

    return buildAvailability({
      config,
      from: start,
      days: span,
      now,
      blackouts,
      occupants: taken,
    }).map((day) => ({
      date: day.date,
      weekday: day.weekday,
      is_closed: day.is_closed,
      reason: day.reason,
      windows: day.slots.map((slot) => ({
        starts_at: slot.starts_at,
        ends_at: slot.ends_at,
        is_available: slot.is_available,
        reason: slot.reason,
      })),
    }));
  }

  // A signed-in visitor asks for a window; the studio's approval is what takes it.
  async book(input: StudioVisitInput, userId: number): Promise<StudioVisit> {
    const fields = parseVisitInput(input);
    const startsAt = new Date(input.starts_at);
    if (Number.isNaN(startsAt.getTime())) {
      throw new BadRequestException("Pick a window from the calendar");
    }
    const config = await this.config();
    const endsAt = new Date(startsAt.getTime() + VISIT_SLOT_MINUTES * MINUTE);
    const [blackouts, taken] = await Promise.all([
      this.prisma.workshopBlackout.findMany({
        where: { starts_at: { lt: endsAt }, ends_at: { gt: startsAt } },
        select: { starts_at: true, ends_at: true, reason: true },
      }),
      this.occupants(startsAt, endsAt),
    ]);
    // Hours, grid, lead time, blackouts and approved visits are checked here; the approval
    // itself races on the unique start of approved visits.
    const check = checkSlots(
      { slot_starts: [startsAt], participants: 1, hours: 0.5 },
      config,
      new Date(),
      blackouts,
      [],
    );
    if (!check.ok) throw new BadRequestException(check.reason);
    if (taken.length > 0) {
      throw new BadRequestException("That window is taken, pick another");
    }

    const visit = await this.prisma.withTransaction(async () => {
      // One live request per person, so a single account cannot queue up the calendar.
      await this.prisma.lock(LockNamespace.VISIT_REQUEST, userId);
      const live = await this.prisma.studioVisit.findFirst({
        where: {
          user_id: userId,
          cancelled_at: null,
          ends_at: { gt: new Date() },
        },
        select: { id: true },
      });
      if (live) {
        throw new BadRequestException(
          "You already have a studio visit requested. Message us on WhatsApp to change it.",
        );
      }
      return this.prisma.studioVisit.create({
        data: {
          starts_at: startsAt,
          ends_at: endsAt,
          user_id: userId,
          ...fields,
        },
        include: { user: { select: { email: true } } },
      });
    });
    const { user, ...row } = visit;
    await this.mail.enqueue({
      to: user.email,
      ...studioVisitRequestedMail(row, config.timezone),
    });
    if (env.BUSINESS_EMAIL) {
      await this.mail.enqueue({
        to: env.BUSINESS_EMAIL,
        ...studioVisitMail(row, config.timezone),
      });
    }
    return row;
  }

  // Admin only: accepting a request is when the window is taken.
  async approve(id: string): Promise<StudioVisit> {
    const visit = await this.prisma.studioVisit.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });
    if (!visit) {
      throw new NotFoundException("Visit not found");
    }
    if (visit.cancelled_at) {
      throw new BadRequestException("This visit was cancelled");
    }
    const { user, ...current } = visit;
    if (current.approved_at) return current;
    if (current.starts_at <= new Date()) {
      throw new BadRequestException(
        "This window has already begun, so the request can only be cancelled",
      );
    }
    // Read first, so a failed lookup leaves the request unapproved and the retry still mails.
    const config = await this.config();
    // Predicated on the state we read, so two admins approving at once land one change.
    const moved = await this.prisma.studioVisit
      .updateManyAndReturn({
        where: { id, approved_at: null, cancelled_at: null },
        data: { approved_at: new Date() },
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          throw new BadRequestException(
            "Another visit is already approved for that window",
          );
        }
        throw error;
      });
    const approved = moved[0];
    if (!approved) {
      throw new ConflictException(
        "This visit was just updated, refresh and try again",
      );
    }
    await this.mail.enqueue({
      to: user.email,
      ...studioVisitApprovedMail(approved, config.timezone),
    });
    return approved;
  }

  // A cancelled window is free again, so it is neither an occupant nor a duplicate.
  async cancel(id: string, reason: string | null): Promise<StudioVisit> {
    const visit = await this.prisma.studioVisit.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });
    if (!visit) {
      throw new NotFoundException("Visit not found");
    }
    const { user, ...current } = visit;
    if (current.cancelled_at) return current;

    // Predicated on the visit still being live, so two cancels mail the visitor once.
    const moved = await this.prisma.studioVisit.updateManyAndReturn({
      where: { id, cancelled_at: null },
      data: { cancelled_at: new Date() },
    });
    const cancelled = moved[0];
    if (!cancelled) {
      return this.prisma.studioVisit.findUniqueOrThrow({ where: { id } });
    }
    const note = reason?.trim().slice(0, 300) || null;
    const config = await this.config();
    const cancelledMail = studioVisitCancelledMail(
      cancelled,
      config.timezone,
      note,
    );
    await this.mail.enqueue({ to: user.email, ...cancelledMail });
    if (env.BUSINESS_EMAIL) {
      await this.mail.enqueue({ to: env.BUSINESS_EMAIL, ...cancelledMail });
    }
    return cancelled;
  }

  private async occupants(from: Date, to: Date): Promise<Occupant[]> {
    const rows = await this.prisma.studioVisit.findMany({
      where: {
        starts_at: { lt: to },
        ends_at: { gt: from },
        cancelled_at: null,
        // A request waiting on the studio leaves the window open to others.
        approved_at: { not: null },
      },
      select: { starts_at: true, ends_at: true },
    });
    return rows.map((row) => ({ ...row, participants: 1 }));
  }
}
