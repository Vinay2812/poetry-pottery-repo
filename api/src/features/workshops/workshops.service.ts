import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, RegistrationStatus } from "@prisma/client";

import { assertAcceptedTerms } from "@/common/terms/terms";
import { newPublicId } from "@/common/ids/public-id";
import {
  canReturnRows,
  clampPage,
  splitPage,
  toPageInfo,
} from "@/common/pagination/pagination";
import { env } from "@/config/env";
import { MailService } from "@/mail/mail.service";
import type { ClosingContext } from "@/mail/templates/layout";
import {
  bookingPlacedCustomerMail,
  bookingPlacedStudioMail,
  bookingStatusMail,
} from "@/mail/templates/workshops";
import { LockNamespace } from "@/prisma/lock";
import { PrismaService } from "@/prisma/prisma.service";
import {
  canTransition,
  customerCanCancel,
  isPaidPlace,
  LIVE_STATUSES,
  SEAT_HOLDING,
  STATUS_TIMESTAMP,
  takesSeats,
} from "@/features/events/registration-status";
import {
  addDays,
  buildAvailability,
  checkCapacity,
  checkSlots,
  type Occupant,
  slotBounds,
  type SlotRequest,
} from "./schedule";
import type {
  BookWorkshopInput,
  WorkshopAvailabilityInput,
  WorkshopBooking,
  WorkshopBookingsResult,
  WorkshopConfig,
  WorkshopDay,
} from "./workshops.type";

const MAX_AVAILABILITY_DAYS = 31;

export const PAID_SESSION_FINAL =
  "Paid sessions can't be cancelled. If you can't come, someone else can take your place. Message us on WhatsApp.";
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export const configInclude = {
  tiers: { orderBy: { hours: "asc" } },
} satisfies Prisma.WorkshopConfigInclude;
type ConfigRow = Prisma.WorkshopConfigGetPayload<{
  include: typeof configInclude;
}>;

export const bookingInclude = {
  config: { include: configInclude },
  slots: { orderBy: { starts_at: "asc" } },
} satisfies Prisma.WorkshopBookingInclude;
type BookingRow = Prisma.WorkshopBookingGetPayload<{
  include: typeof bookingInclude;
}>;

// Sessions waiting on the studio per guest; each one mails the studio, so the queue stays short.
export const MAX_PENDING_BOOKINGS = 3;

// Waiting on the studio means a request whose session has not begun; the dashboard, the studio's
// queue and the per-guest cap all count the same.
export function waitingBookingWhere(
  now: Date,
): Prisma.WorkshopBookingWhereInput {
  return { status: RegistrationStatus.PENDING, starts_at: { gte: now } };
}

// Ahead means the booking is still live and the last hour has not ended. The shop's Upcoming
// group (toBookingGroup) mirrors this rule, and each side's tests check its own copy row by row.
// It reads the booking's ends_at as its last slot's end, which slotBounds guarantees.
export function aheadBookingWhere(now: Date): Prisma.WorkshopBookingWhereInput {
  return { status: { in: [...LIVE_STATUSES] }, ends_at: { gt: now } };
}

export function toConfig(row: ConfigRow): WorkshopConfig {
  return row;
}

export function toBooking(row: BookingRow, now = new Date()): WorkshopBooking {
  return {
    id: row.id,
    config: toConfig(row.config),
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    slots: row.slots.map((slot) => ({
      starts_at: slot.starts_at,
      ends_at: slot.ends_at,
    })),
    hours: row.hours,
    participants: row.participants,
    price_per_person: row.price_per_person,
    pieces_per_person: row.pieces_per_person,
    subtotal: row.subtotal,
    discount: row.discount,
    total: row.total,
    status: row.status,
    note: row.note,
    cancel_reason: row.cancel_reason,
    can_cancel: customerCanCancel(row.status, row.total, row.starts_at, now),
    created_at: row.created_at,
    approved_at: row.approved_at,
    confirmed_at: row.confirmed_at,
    rejected_at: row.rejected_at,
    cancelled_at: row.cancelled_at,
  };
}

@Injectable()
export class WorkshopsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  async configs(): Promise<WorkshopConfig[]> {
    const rows = await this.prisma.workshopConfig.findMany({
      where: { is_active: true },
      include: configInclude,
      orderBy: { id: "asc" },
    });
    return rows.map(toConfig);
  }

  async configBySlug(slug: string): Promise<ConfigRow> {
    const row = await this.prisma.workshopConfig.findFirst({
      where: { slug, is_active: true },
      include: configInclude,
    });
    if (!row) {
      throw new NotFoundException("Workshop not found");
    }
    return row;
  }

  // A foreign or unknown booking id is ignored, so the answer is never more than the public view.
  async availability(input: WorkshopAvailabilityInput): Promise<WorkshopDay[]> {
    if (!DATE_KEY.test(input.from)) {
      throw new BadRequestException("from must be a YYYY-MM-DD date");
    }
    const config = await this.configBySlug(input.config_slug);
    const days = Math.min(
      MAX_AVAILABILITY_DAYS,
      Math.max(1, Math.trunc(input.days)),
    );
    const now = new Date();
    const rangeStart = new Date(`${input.from}T00:00:00.000Z`);
    rangeStart.setUTCDate(rangeStart.getUTCDate() - 1);
    const rangeEnd = new Date(`${addDays(input.from, days + 1)}T00:00:00.000Z`);
    const [blackouts, occupants] = await Promise.all([
      this.prisma.workshopBlackout.findMany({
        where: {
          config_id: config.id,
          starts_at: { lt: rangeEnd },
          ends_at: { gt: rangeStart },
        },
      }),
      this.activeBookings(config.id, rangeStart, rangeEnd),
    ]);
    return buildAvailability({
      config,
      from: input.from,
      days,
      now,
      blackouts,
      occupants,
    });
  }

  async book(
    userId: number,
    input: BookWorkshopInput,
  ): Promise<WorkshopBooking> {
    assertAcceptedTerms(input.accepted_terms);
    const note = input.note?.trim().slice(0, 500) || null;
    const row = await this.prisma.withTransaction(async () => {
      const config = await this.configBySlug(input.config_slug);
      await this.lock(config.id);
      const tier = config.tiers.find(
        (candidate) => candidate.hours === input.hours,
      );
      if (!tier) {
        throw new BadRequestException(
          `Choose ${config.tiers.map((t) => t.hours).join(", ")} hour sessions`,
        );
      }
      const request = {
        slot_starts: [...input.slot_starts].sort(
          (a, b) => a.getTime() - b.getTime(),
        ),
        hours: input.hours,
        participants: Math.trunc(input.participants),
      };
      await this.assertSlots(config, request);
      const pending = await this.prisma.workshopBooking.count({
        where: { user_id: userId, ...waitingBookingWhere(new Date()) },
      });
      if (pending >= MAX_PENDING_BOOKINGS) {
        throw new BadRequestException(
          `You already have ${pending} sessions waiting for the studio. Wait for one to be accepted or cancel one first.`,
        );
      }
      const bounds = slotBounds(request.slot_starts, config.slot_minutes);
      const subtotal = tier.price_per_person * request.participants;
      return this.prisma.workshopBooking.create({
        data: {
          id: newPublicId("WS"),
          config_id: config.id,
          user_id: userId,
          starts_at: bounds.starts_at,
          ends_at: bounds.ends_at,
          hours: input.hours,
          participants: request.participants,
          price_per_person: tier.price_per_person,
          pieces_per_person: tier.pieces_per_person,
          subtotal,
          discount: 0,
          total: subtotal,
          note,
          slots: { create: this.toSlotRows(request.slot_starts, config) },
        },
        include: bookingInclude,
      });
    });
    const booking = toBooking(row);
    await this.notifyPlaced(userId, booking);
    return booking;
  }

  async myBookings(
    userId: number,
    page: number | null,
    limit: number | null,
  ): Promise<WorkshopBookingsResult> {
    const bounds = clampPage(page, limit, 20);
    const now = new Date();
    // Sessions still ahead come first, soonest first; the record follows, latest first.
    // Two reads keep that order whole across pages, so page one always holds what is next.
    const ahead = { user_id: userId, ...aheadBookingWhere(now) };
    const behind = { user_id: userId, NOT: aheadBookingWhere(now) };
    // One snapshot for the counts and both reads, so a booking that moves in between
    // cannot shift the page boundary inside a single answer.
    return this.prisma.withTransaction(
      async () => {
        const [aheadTotal, behindTotal] = await Promise.all([
          this.prisma.workshopBooking.count({ where: ahead }),
          this.prisma.workshopBooking.count({ where: behind }),
        ]);
        const slices = splitPage(bounds, aheadTotal);
        const [aheadRows, behindRows] = await Promise.all([
          canReturnRows(slices.first, aheadTotal)
            ? this.prisma.workshopBooking.findMany({
                where: ahead,
                include: bookingInclude,
                orderBy: [{ starts_at: "asc" }, { id: "asc" }],
                skip: slices.first.skip,
                take: slices.first.take,
              })
            : [],
          canReturnRows(slices.second, behindTotal)
            ? this.prisma.workshopBooking.findMany({
                where: behind,
                include: bookingInclude,
                orderBy: [{ starts_at: "desc" }, { id: "asc" }],
                skip: slices.second.skip,
                take: slices.second.take,
              })
            : [],
        ]);
        return {
          items: [...aheadRows, ...behindRows].map((row) =>
            toBooking(row, now),
          ),
          page_info: toPageInfo(bounds, aheadTotal + behindTotal),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async bookingById(userId: number, id: string): Promise<WorkshopBooking> {
    const row = await this.prisma.workshopBooking.findFirst({
      where: { id, user_id: userId },
      include: bookingInclude,
    });
    if (!row) {
      throw new NotFoundException("Booking not found");
    }
    return toBooking(row);
  }

  async cancel(
    userId: number,
    id: string,
    reason: string | null | undefined,
  ): Promise<WorkshopBooking> {
    const row = await this.prisma.withTransaction(async () => {
      const current = await this.prisma.workshopBooking.findFirst({
        where: { id, user_id: userId },
        include: bookingInclude,
      });
      if (!current) {
        throw new NotFoundException("Booking not found");
      }
      if (isPaidPlace(current.status, current.total)) {
        throw new BadRequestException(PAID_SESSION_FINAL);
      }
      if (!toBooking(current).can_cancel) {
        throw new BadRequestException(
          "This booking can no longer be cancelled online. If you've already sent a payment and it still shows as unpaid, message us on WhatsApp.",
        );
      }
      return this.applyStatus(
        current,
        RegistrationStatus.CANCELLED,
        // The admin console reads this exact text as who cancelled (frontend admin/ui/types.ts).
        reason?.trim().slice(0, 300) || "Cancelled by the guest",
        "USER",
      );
    });
    return toBooking(row);
  }

  // Shared with the admin console; occupancy is derived from status, so no counters to adjust.
  async applyStatus(
    current: BookingRow,
    next: RegistrationStatus,
    cancelReason: string | null,
    cancelledBy: "USER" | "ADMIN" | "SYSTEM" | null = null,
  ): Promise<BookingRow> {
    if (!canTransition(current.status, next)) {
      throw new BadRequestException(
        `A booking cannot move from ${current.status.toLowerCase()} to ${next.toLowerCase()}`,
      );
    }
    return this.prisma.withTransaction(async () => {
      if (takesSeats(current.status, next)) {
        // Approval is when the wheels are taken, so it is checked against every booking already
        // accepted, under the same lock that serialises the studio's other approvals.
        await this.lock(current.config_id);
        await this.assertCapacity(current);
      }
      const stamp = STATUS_TIMESTAMP[next];
      const closing =
        next === RegistrationStatus.CANCELLED ||
        next === RegistrationStatus.REJECTED;
      // Predicated on the status we read, so concurrent transitions cannot both apply.
      const moved = await this.prisma.workshopBooking.updateMany({
        where: { id: current.id, status: current.status },
        data: {
          status: next,
          ...(stamp ? { [stamp]: new Date() } : {}),
          ...(closing
            ? {
                cancel_reason: cancelReason,
                cancelled_by: cancelledBy ?? "ADMIN",
              }
            : {}),
        },
      });
      if (moved.count === 0) {
        throw new ConflictException(
          "This booking was just updated, refresh and try again",
        );
      }
      const row = await this.prisma.workshopBooking.findUniqueOrThrow({
        where: { id: current.id },
        include: bookingInclude,
      });
      // Queued on the transaction, so the guest hears only about a move that committed.
      await this.notifyStatus(current.user_id, toBooking(row), {
        byStudio: cancelledBy !== "USER",
        wasPaid: isPaidPlace(current.status, current.total),
      });
      return row;
    });
  }

  private async notifyStatus(
    userId: number,
    booking: WorkshopBooking,
    closing: ClosingContext,
  ): Promise<void> {
    const mail = bookingStatusMail(booking, closing);
    if (!mail) return;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (user) await this.mail.enqueue({ to: user.email, ...mail });
  }

  private async notifyPlaced(
    userId: number,
    booking: WorkshopBooking,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, name: true },
    });
    if (!user) return;
    await this.mail.enqueue({
      to: user.email,
      ...bookingPlacedCustomerMail(booking),
    });
    if (env.BUSINESS_EMAIL) {
      await this.mail.enqueue({
        to: env.BUSINESS_EMAIL,
        ...bookingPlacedStudioMail(
          booking,
          user.name ?? user.email,
          user.email,
        ),
      });
    }
  }

  // Serialises bookings per studio so two people cannot take the last wheel at once.
  private lock(configId: number): Promise<void> {
    return this.prisma.lock(LockNamespace.WORKSHOP_CONFIG, configId);
  }

  private toSlotRows(
    starts: Date[],
    config: Pick<ConfigRow, "slot_minutes">,
  ): { starts_at: Date; ends_at: Date }[] {
    return starts.map((starts_at) => ({
      starts_at,
      ends_at: new Date(starts_at.getTime() + config.slot_minutes * 60_000),
    }));
  }

  private async assertSlots(
    config: ConfigRow,
    request: SlotRequest,
  ): Promise<void> {
    if (request.slot_starts.length === 0) {
      throw new BadRequestException("Pick at least one hour");
    }
    const times = request.slot_starts.map((start) => start.getTime());
    const rangeStart = new Date(Math.min(...times) - 86_400_000);
    const rangeEnd = new Date(
      Math.max(...times) + config.slot_minutes * 60_000 + 86_400_000,
    );
    const [blackouts, occupants] = await Promise.all([
      this.prisma.workshopBlackout.findMany({
        where: {
          config_id: config.id,
          starts_at: { lt: rangeEnd },
          ends_at: { gt: rangeStart },
        },
      }),
      this.activeBookings(config.id, rangeStart, rangeEnd),
    ]);
    const check = checkSlots(request, config, new Date(), blackouts, occupants);
    if (!check.ok) {
      throw new BadRequestException(check.reason);
    }
  }

  private async assertCapacity(current: BookingRow): Promise<void> {
    // Slots come ordered by start, and the request itself is pending so it is no occupant.
    const occupants = await this.activeBookings(
      current.config_id,
      current.starts_at,
      current.ends_at,
    );
    const check = checkCapacity(
      {
        slot_starts: current.slots.map((slot) => slot.starts_at),
        participants: current.participants,
      },
      current.config,
      occupants,
    );
    if (!check.ok) {
      throw new BadRequestException(
        `Can't accept this booking: ${check.reason.toLowerCase()}`,
      );
    }
  }

  // Seats are held hour by hour, so occupancy comes from the slot rows of live bookings.
  private async activeBookings(
    configId: number,
    from: Date,
    to: Date,
  ): Promise<Occupant[]> {
    const rows = await this.prisma.workshopBookingSlot.findMany({
      where: {
        starts_at: { lt: to },
        ends_at: { gt: from },
        booking: {
          config_id: configId,
          status: { in: [...SEAT_HOLDING] },
        },
      },
      select: {
        starts_at: true,
        ends_at: true,
        booking: { select: { participants: true } },
      },
    });
    return rows.map((row) => ({
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      participants: row.booking.participants,
    }));
  }
}
