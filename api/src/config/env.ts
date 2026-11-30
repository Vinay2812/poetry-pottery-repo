import { z } from "zod";

import { loadDotEnv } from "./dotenv";

loadDotEnv();

const logLevels = [
  "error",
  "warn",
  "info",
  "http",
  "verbose",
  "debug",
  "silly",
] as const;

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    );

const port = (fallback: number) =>
  z.coerce.number().int().positive().max(65535).default(fallback);

const count = (fallback: number) =>
  z.coerce.number().int().positive().default(fallback);

// Empty values in .env mean "not configured" rather than "invalid".
const optionalString = z
  .string()
  .optional()
  .transform((value) =>
    value === undefined || value === "" ? undefined : value,
  );

const optionalUrl = z
  .union([z.url(), z.literal("")])
  .optional()
  .transform((value) =>
    value === undefined || value === "" ? undefined : value,
  );

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: port(6060),
  DATABASE_URL: z.url(),
  CORS_ORIGINS: csv("http://localhost:3030"),
  LOG_LEVEL: z.enum(logLevels).optional(),
  CLERK_PUBLISHABLE_KEY: z.string().min(1),
  CLERK_SECRET_KEY: z.string().min(1),
  SCHEMA_SYNC_KEY: z.string().min(1),
  THROTTLE_DEFAULT_LIMIT: count(100),
  THROTTLE_DEFAULT_TTL_MS: count(60_000),
  THROTTLE_SHORT_LIMIT: count(10),
  THROTTLE_SHORT_TTL_MS: count(1_000),
  THROTTLE_STRICT_LIMIT: count(5),
  THROTTLE_STRICT_TTL_MS: count(60_000),
  // Forms anyone can send without signing in; each send stores a row and queues mail.
  THROTTLE_FORM_LIMIT: count(10),
  THROTTLE_FORM_TTL_MS: count(3_600_000),
  // An empty value in .env means "disabled" rather than "invalid url".
  SENTRY_DSN: optionalUrl,
  REDIS_URL: z.url(),
  RABBITMQ_URL: z.url(),
  QUEUE_CONSUMERS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  EMBEDDINGS_MODEL: z.string().default("Xenova/all-MiniLM-L6-v2"),
  EMBEDDINGS_CACHE_DIR: z.string().default(".cache/models"),
  SMTP_HOST: optionalString,
  SMTP_PORT: port(587),
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,
  MAIL_FROM: z
    .string()
    .default("Poetry & Pottery <no-reply@poetryandpottery.in>"),
  // A plain address: the mail queue accepts exactly one recipient per job.
  BUSINESS_EMAIL: optionalString.pipe(z.email().optional()),
  R2_ACCOUNT_ID: optionalString,
  R2_ACCESS_KEY_ID: optionalString,
  R2_SECRET_ACCESS_KEY: optionalString,
  R2_BUCKET: optionalString,
  R2_PUBLIC_URL: optionalUrl,
  // Points uploads at a local S3 emulator (e.g. Floci) instead of Cloudflare; unset in production.
  R2_ENDPOINT: optionalUrl,
  FRONTEND_URL: z.url().default("http://localhost:3030"),
  // Reverse proxies in front of the API (nginx) whose X-Forwarded-For is trusted.
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  // Shared with the Next server so its server-side calls are rate limited per visitor, not as one client.
  VISITOR_IP_SECRET: optionalString.refine(
    (value) => value === undefined || value.length >= 32,
    "must be at least 32 characters",
  ),
});

export type RawEnv = z.infer<typeof envSchema>;

export type Env = Omit<RawEnv, "LOG_LEVEL"> & {
  LOG_LEVEL: (typeof logLevels)[number];
  isProduction: boolean;
  isDevelopment: boolean;
  isTest: boolean;
};

export function buildEnv(source: unknown): Env {
  const raw = envSchema.parse(source);
  return {
    ...raw,
    LOG_LEVEL:
      raw.LOG_LEVEL ?? (raw.NODE_ENV === "production" ? "info" : "debug"),
    isProduction: raw.NODE_ENV === "production",
    isDevelopment: raw.NODE_ENV === "development",
    isTest: raw.NODE_ENV === "test",
  };
}

function loadEnv(): Env {
  try {
    return buildEnv(process.env);
  } catch (error) {
    if (!(error instanceof z.ZodError)) {
      throw error;
    }
    const lines = error.issues.map((issue) => {
      const name = issue.path.join(".") || "(root)";
      return `  - ${name}: ${issue.message}`;
    });
    process.stderr.write(
      `Invalid environment configuration:\n${lines.join("\n")}\n`,
    );
    return process.exit(1);
  }
}

export const env: Env = loadEnv();
