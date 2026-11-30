-- Visits are filed against an account now; rows left from signed-out testing go.
DELETE FROM "studio_visits" WHERE "user_id" IS NULL;

-- AlterTable
ALTER TABLE "studio_visits" ADD COLUMN "approved_at" TIMESTAMP(3),
ALTER COLUMN "user_id" SET NOT NULL;

-- DropForeignKey
ALTER TABLE "studio_visits" DROP CONSTRAINT "studio_visits_user_id_fkey";

-- AddForeignKey
ALTER TABLE "studio_visits" ADD CONSTRAINT "studio_visits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Requests no longer hold a window: only an approved, live visit does, and two approvals
-- for one window race on this index instead.
DROP INDEX "studio_visits_live_starts_at_key";

CREATE UNIQUE INDEX "studio_visits_approved_starts_at_key" ON "studio_visits"("starts_at") WHERE "cancelled_at" IS NULL AND "approved_at" IS NOT NULL;

-- The once-a-day acknowledgement check looks up recent rows by address.
CREATE INDEX "contact_messages_email_created_at_idx" ON "contact_messages"("email", "created_at");

CREATE INDEX "commission_requests_email_created_at_idx" ON "commission_requests"("email", "created_at");
