/**
 * Pure SHA-256 hex digest helper shared across domain, application, and
 * outbound adapter layers.
 */

import { createHash } from 'node:crypto';

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
