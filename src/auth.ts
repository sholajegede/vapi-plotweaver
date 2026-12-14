import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Check the shared secret Vapi sends: a Bearer Token custom credential arrives as
 * `Authorization: Bearer <token>`, the legacy `server.secret` as `X-Vapi-Secret`.
 */
export function isAuthorized(headers: IncomingHttpHeaders, secret: string): boolean {
  const auth = headers.authorization;
  const legacy = headers['x-vapi-secret'];
  const token = auth ? auth.replace(/^Bearer\s+/i, '') : Array.isArray(legacy) ? legacy[0] : legacy;
  if (!token || !secret) return false;
  return timingSafeEqual(digest(token), digest(secret));
}
