import { clerkClient } from "@clerk/express";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, UserRole } from "@prisma/client";

import { ClerkService } from "@/common/clerk/clerk.service";
import { env } from "@/config/env";

// Promotes a Clerk user to admin, creating the database row if needed: `pnpm make-admin you@example.com`.
async function main(): Promise<void> {
  const requestedEmail = process.argv[2];
  if (!requestedEmail) {
    throw new Error("Usage: pnpm make-admin <email>");
  }
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });
  try {
    // Sign-in alone does not create the database row, so resolve the Clerk user and upsert.
    const { data: matches } = await clerkClient.users.getUserList({
      emailAddress: [requestedEmail],
    });
    const clerkUser = matches[0];
    if (!clerkUser || matches.length !== 1) {
      throw new Error(`Expected exactly one Clerk user for ${requestedEmail}`);
    }
    // Only the verified primary address identifies the person, as it does at sign-in, and the
    // row is looked up and written with Clerk's spelling of it.
    const clerk = new ClerkService();
    const email = clerk.getPrimaryEmail(clerkUser);
    if (
      !email ||
      email.toLowerCase() !== requestedEmail.toLowerCase() ||
      !clerk.hasVerifiedPrimaryEmail(clerkUser)
    ) {
      throw new Error(
        `${requestedEmail} is not that Clerk user's verified primary address`,
      );
    }
    // Imported rows may carry an older Clerk id, so adopt by email as sign-in provisioning does.
    const existing =
      (await prisma.user.findUnique({ where: { auth_id: clerkUser.id } })) ??
      (await prisma.user.findUnique({ where: { email } }));
    // A row still owned by another live Clerk account is never handed over.
    if (
      existing &&
      existing.auth_id !== clerkUser.id &&
      (await clerk.isLiveUser(existing.auth_id))
    ) {
      throw new Error(
        `${email} belongs to another live account; promote that one`,
      );
    }
    const user = existing
      ? await prisma.user.update({
          where: { id: existing.id },
          data: { auth_id: clerkUser.id, email, role: UserRole.ADMIN },
        })
      : await prisma.user.create({
          data: { auth_id: clerkUser.id, email, role: UserRole.ADMIN },
        });
    await clerkClient.users.updateUserMetadata(user.auth_id, {
      publicMetadata: { dbUserId: user.id, role: user.role },
    });
    process.stdout.write(`${email} is now an admin\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
