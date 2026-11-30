import { Module } from "@nestjs/common";

import { VisitsResolver } from "./visits.resolver";
import { VisitsService } from "./visits.service";

@Module({
  providers: [VisitsService, VisitsResolver],
  exports: [VisitsService],
})
export class VisitsModule {}
