/**
 * Everything handed to logger spies, as one string, for "never logs X" checks.
 *
 * Since pino 10 (#707 batch 2) a child logger inherits the root logger's level
 * methods instead of getting its own, so `vi.spyOn(logger, 'info')` also sees
 * child-logger calls: req.log in routes, and pino-http's own "request
 * completed" line, whose first argument holds the live ServerResponse
 * (circular, and carrying the raw request). Those objects are replaced with a
 * placeholder: pino-http writes them through its serializers, which never
 * include the body, with the logger's redaction applied (logFormat.test.js
 * pins that). Any other repeated object becomes '[Circular]'.
 */
import { IncomingMessage, ServerResponse } from 'node:http';

export function loggedText(...spies) {
  const calls = spies.flat().flatMap((spy) => spy.mock.calls);
  const seen = new WeakSet();
  return JSON.stringify(calls, (key, value) => {
    if (value instanceof ServerResponse || value instanceof IncomingMessage) return `[${value.constructor.name}]`;
    if (value && typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  });
}
