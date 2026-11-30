import type { StudioVisit } from "@prisma/client";

import { renderMail } from "./layout";
import type { MailBody } from "./newsletter";

function whenLine(visit: StudioVisit, timezone: string): string {
  const when = new Intl.DateTimeFormat("en-IN", {
    timeZone: timezone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  return when.format(visit.starts_at);
}

export function studioVisitCancelledMail(
  visit: StudioVisit,
  timezone: string,
  reason: string | null,
): MailBody {
  const when = whenLine(visit, timezone);
  const body = renderMail({
    title: "Your studio visit is off",
    intro:
      visit.approved_at === null
        ? `We can't fit you in on ${when}. Sorry about that.`
        : `We have had to cancel the half hour you booked on ${when}. Sorry for the change.`,
    blocks: [
      {
        heading: "Visit details",
        lines: [`When: ${when}`, `Reference: ${visit.id}`],
      },
      ...(reason ? [{ heading: "Why", lines: reason.split("\n") }] : []),
    ],
    // The visit form lives on the contact page; there is no /visit route.
    cta: { label: "Pick another window", path: "/contact" },
  });
  return { subject: `Studio visit cancelled · ${when}`, ...body };
}

export function studioVisitRequestedMail(
  visit: StudioVisit,
  timezone: string,
): MailBody {
  const when = whenLine(visit, timezone);
  const body = renderMail({
    title: "We have your visit request",
    intro: `Thanks for asking to come by on ${when}. The window is not held yet: we will write again once the studio confirms it.`,
    blocks: [
      {
        heading: "What you asked for",
        lines: [`When: ${when}`, `Reference: ${visit.id}`],
      },
    ],
  });
  return { subject: `Studio visit requested · ${when}`, ...body };
}

export function studioVisitApprovedMail(
  visit: StudioVisit,
  timezone: string,
): MailBody {
  const when = whenLine(visit, timezone);
  const body = renderMail({
    title: "Your studio visit is confirmed",
    intro: `The half hour on ${when} is yours. See you at the studio.`,
    blocks: [
      {
        heading: "Your visit",
        lines: [`When: ${when}`, `Reference: ${visit.id}`],
      },
    ],
  });
  return { subject: `Studio visit confirmed · ${when}`, ...body };
}

export function studioVisitMail(
  visit: StudioVisit,
  timezone: string,
): MailBody {
  const when = whenLine(visit, timezone);
  const body = renderMail({
    title: "Someone wants to come by",
    intro: `${visit.name} asked for a half hour at the studio on ${when}. Approve it in the console to hold the window.`,
    blocks: [
      {
        heading: "The request",
        lines: [
          `When: ${when}`,
          `Name: ${visit.name}`,
          `Phone: ${visit.phone}`,
          `Reference: ${visit.id}`,
        ],
        links: [
          {
            label: "Message them on WhatsApp",
            href: `https://wa.me/91${visit.phone}?text=${encodeURIComponent(
              `Hi ${visit.name}, about your studio visit request for ${when}.`,
            )}`,
          },
        ],
      },
      ...(visit.note
        ? [{ heading: "They said", lines: visit.note.split("\n") }]
        : []),
    ],
    cta: { label: "Open studio visits", path: "/dashboard/visits" },
  });
  return { subject: `Studio visit request · ${when}`, ...body };
}
