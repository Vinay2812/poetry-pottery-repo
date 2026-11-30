import { Field, InputType, Int, ObjectType } from "@nestjs/graphql";

import { PageInfo } from "@/common/pagination/pagination";
import { StudioVisit } from "@/features/visits/visits.type";
import { AdminUserRef } from "../admin.type";

@ObjectType()
export class AdminStudioVisit {
  @Field(() => StudioVisit)
  visit!: StudioVisit;

  @Field(() => AdminUserRef)
  customer!: AdminUserRef;

  @Field()
  created_at!: Date;
}

@ObjectType()
export class AdminStudioVisitsResult {
  @Field(() => [AdminStudioVisit])
  items!: AdminStudioVisit[];

  @Field(() => PageInfo)
  page_info!: PageInfo;
}

@InputType()
export class AdminStudioVisitsFilterInput {
  @Field(() => Date, { nullable: true })
  from?: Date | null;

  @Field(() => Date, { nullable: true })
  to?: Date | null;

  // Cancelled windows are out of the way by default.
  @Field(() => Boolean, { nullable: true })
  include_cancelled?: boolean | null;

  // Only requests waiting on the studio, the same rule the dashboard tile counts.
  @Field(() => Boolean, { nullable: true })
  awaiting?: boolean | null;

  @Field(() => String, { nullable: true })
  search?: string | null;

  @Field(() => Int, { nullable: true })
  page?: number | null;

  @Field(() => Int, { nullable: true })
  limit?: number | null;
}
