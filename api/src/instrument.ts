import * as Sentry from "@sentry/nestjs";

import { env } from "@/config/env";
import { VISITOR_KEY_HEADER } from "@/common/visitor-ip";

// The schema key is spelled out: importing the GraphQL plugin here would load graphql before
// Sentry can instrument it.
const SECRET_HEADERS = new Set([
  VISITOR_KEY_HEADER,
  "x-schema-key",
  "authorization",
  "cookie",
]);

// Credentials never leave with a report: the visitor key, the schema key and the caller's
// session token, including the cookies the SDK keeps parsed apart from the raw header.
function scrubCredentials<T extends { request?: Sentry.RequestEventData }>(
  report: T,
): T {
  if (!report.request) return report;
  delete report.request.cookies;
  const headers = report.request.headers;
  if (headers) {
    for (const name of Object.keys(headers)) {
      if (SECRET_HEADERS.has(name.toLowerCase())) delete headers[name];
    }
  }
  return report;
}

if (env.SENTRY_DSN) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    tracesSampleRate: env.isProduction ? 0.1 : 1,
    beforeSend: scrubCredentials,
    beforeSendTransaction: scrubCredentials,
  });
}
