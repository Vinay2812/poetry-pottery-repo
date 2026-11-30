import { Field, Int, ObjectType, registerEnumType } from "@nestjs/graphql";
import { EventType, OrderStatus, RegistrationStatus } from "@prisma/client";

import { AdminUserRef } from "../admin.type";

@ObjectType()
export class AdminOrderStatusCount {
  @Field(() => OrderStatus)
  status!: OrderStatus;

  @Field(() => Int)
  count!: number;
}

@ObjectType()
export class AdminLowStockPiece {
  @Field(() => Int)
  id!: number;

  @Field()
  slug!: string;

  @Field()
  name!: string;

  @Field(() => Int)
  stock!: number;
}

@ObjectType()
export class AdminRecentOrder {
  @Field()
  id!: string;

  @Field(() => OrderStatus)
  status!: OrderStatus;

  @Field(() => Int)
  total!: number;

  @Field(() => Int)
  item_count!: number;

  @Field()
  created_at!: Date;

  @Field(() => AdminUserRef)
  customer!: AdminUserRef;
}

@ObjectType()
export class AdminRecentBooking {
  @Field()
  id!: string;

  @Field(() => RegistrationStatus)
  status!: RegistrationStatus;

  @Field()
  starts_at!: Date;

  @Field(() => Int)
  hours!: number;

  @Field(() => Int)
  participants!: number;

  @Field(() => Int)
  total!: number;

  @Field()
  created_at!: Date;

  @Field(() => AdminUserRef)
  customer!: AdminUserRef;
}

export enum AdminAgendaKind {
  BOOKING = "BOOKING",
  VISIT = "VISIT",
  EVENT = "EVENT",
}

registerEnumType(AdminAgendaKind, { name: "AdminAgendaKind" });

// One thing happening at the studio today: a wheel session, a visit or an evening.
@ObjectType()
export class AdminAgendaItem {
  @Field(() => AdminAgendaKind)
  kind!: AdminAgendaKind;

  // The row to open: booking id, visit id or event id as a string.
  @Field()
  id!: string;

  @Field()
  starts_at!: Date;

  @Field()
  ends_at!: Date;

  @Field()
  title!: string;

  @Field()
  detail!: string;

  // Set for wheel sessions only, so the console can word it the way the guest reads it.
  @Field(() => RegistrationStatus, { nullable: true })
  booking_status!: RegistrationStatus | null;

  // A free session has no payment step, so an approved one reads plain "Approved".
  @Field(() => Int, { nullable: true })
  booking_total!: number | null;

  // Set for events only, so the console can name the kind of evening, e.g. "Open mic".
  @Field(() => EventType, { nullable: true })
  event_type!: EventType | null;
}

@ObjectType()
export class AdminDashboard {
  @Field(() => [AdminOrderStatusCount])
  orders_by_status!: AdminOrderStatusCount[];

  @Field(() => Int)
  orders_last_30_days!: number;

  // Sum of totals for orders that have been paid for in the last 30 days.
  @Field(() => Int)
  revenue_last_30_days!: number;

  @Field(() => Int)
  pending_bookings!: number;

  @Field(() => Int)
  pending_registrations!: number;

  @Field(() => Int)
  unread_messages!: number;

  // Briefs nobody has looked at yet.
  @Field(() => Int)
  new_commission_requests!: number;

  // Visit requests still ahead of now that nobody has approved or turned down.
  @Field(() => Int)
  waiting_visits!: number;

  @Field(() => [AdminLowStockPiece])
  low_stock!: AdminLowStockPiece[];

  // Today's sessions, visits and evenings in studio time, soonest first.
  @Field(() => [AdminAgendaItem])
  today!: AdminAgendaItem[];

  @Field(() => [AdminRecentOrder])
  recent_orders!: AdminRecentOrder[];

  @Field(() => [AdminRecentBooking])
  recent_bookings!: AdminRecentBooking[];
}
