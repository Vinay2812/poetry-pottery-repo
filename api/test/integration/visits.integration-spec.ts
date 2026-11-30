import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { VISIT_SLOT_MINUTES } from "@/features/visits/visits.service";
import {
  addDays,
  fromWallClock,
  toWallClock,
} from "@/features/workshops/schedule";
import {
  createHarness,
  type Harness,
  MailRecorder,
  makeStudio,
  makeUsers,
  race,
  resetData,
  type StudioConfig,
} from "./harness";

// A signed-in visitor asks for a half hour; only the studio's approval holds it. Two races
// matter: one account flooding requests (the advisory lock), and two approvals for one window
// (the partial unique index on approved, live starts).

const RACERS = 20;

function visitWindow(config: StudioConfig, dayOffset: number, index: number) {
  const today = toWallClock(new Date(), config.timezone).date;
  return fromWallClock(
    addDays(today, dayOffset),
    config.opening_minutes + index * VISIT_SLOT_MINUTES,
    config.timezone,
  );
}

function request(starts: Date, name = "Maya") {
  return { starts_at: starts, name, phone: "9876543210" };
}

describe("studio visits under concurrency", () => {
  let harness: Harness;
  let studio: StudioConfig;
  const mail = new MailRecorder();

  beforeAll(async () => {
    harness = await createHarness({ mail });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetData(harness.prisma);
    mail.reset();
    studio = await makeStudio(harness.prisma, 6);
  });

  async function isOffered(starts: Date): Promise<boolean | undefined> {
    const days = await harness.visits.availability(
      toWallClock(starts, studio.timezone).date,
      1,
    );
    return days[0]?.windows.find(
      (window) => window.starts_at.getTime() === starts.getTime(),
    )?.is_available;
  }

  it("files twenty people's requests for one window, none of them holding it", async () => {
    const starts = visitWindow(studio, 2, 0);
    const users = await makeUsers(harness.prisma, RACERS);

    const outcome = await race(
      users.map(
        (user, index) => () =>
          harness.visits.book(request(starts, `Guest ${index}`), user.id),
      ),
    );

    expect(outcome.errors).toEqual([]);
    expect(outcome.wins).toHaveLength(RACERS);
    expect(
      await harness.prisma.studioVisit.count({
        where: { starts_at: starts, approved_at: null },
      }),
    ).toBe(RACERS);
    expect(await isOffered(starts)).toBe(true);
  });

  it("approves exactly one of twenty requests for one window when the console races", async () => {
    const starts = visitWindow(studio, 2, 0);
    const users = await makeUsers(harness.prisma, RACERS);
    const requests = await Promise.all(
      users.map((user, index) =>
        harness.visits.book(request(starts, `Guest ${index}`), user.id),
      ),
    );
    mail.reset();

    const outcome = await race(
      requests.map((visit) => () => harness.visits.approve(visit.id)),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(outcome.errors).toHaveLength(RACERS - 1);
    expect(
      outcome.errors.every((message) =>
        message.includes("Another visit is already approved for that window"),
      ),
    ).toBe(true);
    expect(
      await harness.prisma.studioVisit.count({
        where: { starts_at: starts, approved_at: { not: null } },
      }),
    ).toBe(1);
    // Only the winner hears back.
    expect(
      mail.sent.filter((message) => message.subject.includes("confirmed")),
    ).toHaveLength(1);
    expect(await isOffered(starts)).toBe(false);
  });

  it("lets one account hold only one live request, however fast it asks", async () => {
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");

    const outcome = await race(
      Array.from(
        { length: 10 },
        (_, index) => () =>
          harness.visits.book(request(visitWindow(studio, 2, index)), user.id),
      ),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(outcome.errors).toHaveLength(9);
    expect(
      outcome.errors.every((message) =>
        message.includes("You already have a studio visit requested"),
      ),
    ).toBe(true);
    expect(
      await harness.prisma.studioVisit.count({ where: { user_id: user.id } }),
    ).toBe(1);
  });

  it("lets a queue of people each ask for their own window", async () => {
    const users = await makeUsers(harness.prisma, 6);

    const outcome = await race(
      users.map(
        (user, index) => () =>
          harness.visits.book(
            request(visitWindow(studio, 2, index), `Guest ${index}`),
            user.id,
          ),
      ),
    );

    expect(outcome.errors).toEqual([]);
    expect(outcome.wins).toHaveLength(6);
    expect(await harness.prisma.studioVisit.count()).toBe(6);
  });

  it("keeps a window on offer while it waits, and closes it on approval", async () => {
    const starts = visitWindow(studio, 2, 3);
    const [maya, ravi] = await makeUsers(harness.prisma, 2);
    if (!maya || !ravi) throw new Error("no users");

    const visit = await harness.visits.book(request(starts), maya.id);
    expect(visit.approved_at).toBeNull();
    expect(await isOffered(starts)).toBe(true);

    const approved = await harness.visits.approve(visit.id);
    expect(approved.approved_at).toBeInstanceOf(Date);
    expect(await isOffered(starts)).toBe(false);

    await expect(
      harness.visits.book(request(starts, "Ravi"), ravi.id),
    ).rejects.toThrow("That window is taken, pick another");
  });

  it("mails the visitor on request and on approval, and the studio on request", async () => {
    const starts = visitWindow(studio, 2, 2);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const { email } = await harness.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { email: true },
    });

    const visit = await harness.visits.book(request(starts), user.id);
    expect(mail.to(email).map((message) => message.subject)).toEqual([
      expect.stringContaining("Studio visit requested"),
    ]);

    await harness.visits.approve(visit.id);
    expect(mail.to(email).map((message) => message.subject)).toEqual([
      expect.stringContaining("Studio visit requested"),
      expect.stringContaining("Studio visit confirmed"),
    ]);
  });

  it("lands one approval when two admins approve the same request at once", async () => {
    const starts = visitWindow(studio, 2, 4);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const visit = await harness.visits.book(request(starts), user.id);
    mail.reset();

    const outcome = await race(
      Array.from({ length: 5 }, () => () => harness.visits.approve(visit.id)),
    );

    // A late reader sees it approved and answers as it stands; a racing writer is told to refresh.
    expect(outcome.wins.length).toBeGreaterThanOrEqual(1);
    expect(
      outcome.errors.every((message) =>
        message.includes("This visit was just updated"),
      ),
    ).toBe(true);
    expect(
      mail.sent.filter((message) => message.subject.includes("confirmed")),
    ).toHaveLength(1);
  });

  it("mails one cancellation when the console and a second tab cancel at once", async () => {
    const starts = visitWindow(studio, 2, 6);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const { email } = await harness.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { email: true },
    });
    const visit = await harness.visits.approve(
      (await harness.visits.book(request(starts), user.id)).id,
    );
    mail.reset();

    const outcome = await race(
      Array.from(
        { length: 5 },
        () => () => harness.visits.cancel(visit.id, "The kiln is running"),
      ),
    );

    // Every caller sees the visit cancelled; only the write that moved it sends mail.
    expect(outcome.errors).toEqual([]);
    expect(outcome.wins).toHaveLength(5);
    expect(
      outcome.wins.every((cancelled) => cancelled.cancelled_at !== null),
    ).toBe(true);
    expect(
      mail.to(email).filter((message) => message.subject.includes("cancelled")),
    ).toHaveLength(1);
    expect(await isOffered(starts)).toBe(true);
  });

  it("refuses to approve a cancelled request", async () => {
    const starts = visitWindow(studio, 2, 5);
    const [user] = await makeUsers(harness.prisma, 1);
    if (!user) throw new Error("no user");
    const visit = await harness.visits.book(request(starts), user.id);
    await harness.visits.cancel(visit.id, null);

    await expect(harness.visits.approve(visit.id)).rejects.toThrow(
      "This visit was cancelled",
    );
  });

  it("puts a cancelled approval back on offer and frees its owner to ask again", async () => {
    const starts = visitWindow(studio, 2, 1);
    const [maya, ...others] = await makeUsers(harness.prisma, 6);
    if (!maya) throw new Error("no users");
    const first = await harness.visits.book(request(starts), maya.id);
    await harness.visits.approve(first.id);
    await harness.visits.cancel(first.id, "The kiln is running");

    expect(await isOffered(starts)).toBe(true);
    await expect(
      harness.visits.book(request(visitWindow(studio, 3, 0)), maya.id),
    ).resolves.toMatchObject({ approved_at: null });

    const requests = await Promise.all(
      others.map((user, index) =>
        harness.visits.book(request(starts, `Guest ${index}`), user.id),
      ),
    );
    const outcome = await race(
      requests.map((visit) => () => harness.visits.approve(visit.id)),
    );

    expect(outcome.wins).toHaveLength(1);
    expect(outcome.errors).toHaveLength(others.length - 1);
    // The cancelled row stays for the record; only one approved live row holds the window.
    expect(
      await harness.prisma.studioVisit.count({
        where: {
          starts_at: starts,
          cancelled_at: null,
          approved_at: { not: null },
        },
      }),
    ).toBe(1);
  });

  it("refuses a window that is not on the half-hour grid, however hard it is pushed", async () => {
    const offGrid = new Date(visitWindow(studio, 2, 0).getTime() + 7 * 60_000);
    const users = await makeUsers(harness.prisma, 5);

    const outcome = await race(
      users.map((user) => () => harness.visits.book(request(offGrid), user.id)),
    );

    expect(outcome.wins).toHaveLength(0);
    expect(await harness.prisma.studioVisit.count()).toBe(0);
  });

  it("holds the window in the database itself: two approved live rows cannot share a start", async () => {
    const starts = visitWindow(studio, 2, 0);
    const ends = new Date(starts.getTime() + VISIT_SLOT_MINUTES * 60_000);
    // Every visit belongs to an account; one each keeps the rows apart from the per-user rule.
    const users = await makeUsers(harness.prisma, 5);
    const row = (index: number, approved: boolean) => {
      const user = users[index];
      if (!user) throw new Error("no user");
      return {
        starts_at: starts,
        ends_at: ends,
        name: `Guest ${index}`,
        phone: "9876543210",
        approved_at: approved ? new Date() : null,
        user_id: user.id,
      };
    };

    // Pending and cancelled rows may pile up on one start.
    await harness.prisma.studioVisit.createMany({
      data: [row(0, false), row(1, false)],
    });
    await harness.prisma.studioVisit.create({
      data: { ...row(2, true), cancelled_at: new Date() },
    });
    await harness.prisma.studioVisit.create({ data: row(3, true) });

    await expect(
      harness.prisma.studioVisit.create({ data: row(4, true) }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
});
