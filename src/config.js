import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(serverRoot, '.env'), quiet: true });

const blankToUndefined = (v) => (v === '' ? undefined : v);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  // Render sets RENDER_EXTERNAL_URL to the service's public address.
  WEB_APP_URL: z.string().url().default(process.env.RENDER_EXTERNAL_URL || 'http://localhost:5173'),
  UPLOAD_DIR: z.string().default('./uploads'),
  SETUP_TOKEN: z.preprocess(blankToUndefined, z.string().min(16).optional()),
  SMTP_HOST: z.preprocess(blankToUndefined, z.string().optional()),
  SMTP_PORT: z.preprocess(blankToUndefined, z.coerce.number().int().default(587)),
  SMTP_USER: z.preprocess(blankToUndefined, z.string().optional()),
  SMTP_PASS: z.preprocess(blankToUndefined, z.string().optional()),
  MAIL_FROM: z.preprocess(blankToUndefined, z.string().optional()),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
  console.error(`Invalid server configuration:\n${lines.join('\n')}`);
  process.exit(1);
}
const env = parsed.data;

export const config = {
  env: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  port: env.PORT,
  databaseUrl: env.DATABASE_URL,
  jwtSecret: env.JWT_SECRET,
  webAppUrl: env.WEB_APP_URL.replace(/\/$/, ''),
  uploadDir: path.resolve(serverRoot, env.UPLOAD_DIR),
  migrationsDir: path.join(serverRoot, 'migrations'),
  setupToken: env.SETUP_TOKEN,
  smtp: env.SMTP_HOST
    ? { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER, pass: env.SMTP_PASS }
    : null,
  mailFrom: env.MAIL_FROM || 'no-reply@localhost',
  accessTokenTtlSeconds: 15 * 60,
  refreshTokenTtlDays: 14,
  inviteTtlHours: 72,
  resetTtlMinutes: 60,
};
