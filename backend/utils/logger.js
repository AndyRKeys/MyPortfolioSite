/**
 * Shared structured logger (pino) — #153.
 *
 * Severity-levelled JSON logs with secret redaction. Level is controlled
 * by LOG_LEVEL (default 'info'). In non-production, logs are pretty-printed
 * for readability; in production they stay as JSON for ingestion.
 *
 * Redaction is deliberate and reviewable (SECURITY.md): auth headers,
 * tokens, passwords, and refresh tokens are never written to logs even if
 * they appear in a logged object. Never hand raw secrets to the logger
 * outside the redacted paths below.
 */
import pino from 'pino';

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.token',
  '*.refresh_token',
  '*.refreshToken',
  '*.password',
  '*.jwt',
  'token',
  'password',
  'refresh_token',
  'authorization',
];

// Tests log through console so Vitest can tie each line to a test and print it
// only if that test fails. pino-pretty writes from a worker thread, which Vitest
// can't capture (#610). Stacks are unescaped to keep them readable.
const testStream = {
  write: (line) => console.log(line.trimEnd().replaceAll('\\n', '\n')),
};

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  redact: { paths: redactPaths, censor: '[redacted]' },
  ...(isProd || isTest
    ? {}
    : { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } } }),
}, ...(isTest ? [testStream] : []));
