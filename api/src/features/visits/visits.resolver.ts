import { Args, Int, Mutation, Query, Resolver } from "@nestjs/graphql";

import { AuthRequired } from "@/common/decorators/auth.decorators";
import { CurrentUser } from "@/common/decorators/current-user.decorator";
import { StrictThrottle } from "@/common/decorators/throttle.decorators";
import type { AuthUser } from "@/common/clerk/clerk.type";

import { VisitsService } from "./visits.service";
import { StudioVisit, StudioVisitInput, VisitDay } from "./visits.type";

@Resolver(() => StudioVisit)
export class VisitsResolver {
  constructor(private readonly visits: VisitsService) {}

  @Query(() => [VisitDay])
  studioVisitAvailability(
    @Args("from", { type: () => String, nullable: true }) from: string | null,
    @Args("days", { type: () => Int, nullable: true }) days: number | null,
  ): Promise<VisitDay[]> {
    return this.visits.availability(from, days);
  }

  // A signed-in visitor asks for a window; it is held only once the studio approves it.
  @AuthRequired()
  @StrictThrottle()
  @Mutation(() => StudioVisit)
  bookStudioVisit(
    @Args("input") input: StudioVisitInput,
    @CurrentUser() user: AuthUser,
  ): Promise<StudioVisit> {
    return this.visits.book(input, user.db_user_id);
  }
}
