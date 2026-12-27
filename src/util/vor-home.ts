/**
 * Pure resolver for Vor's local state root (`$VOR_HOME` or `~/.vor`).
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Root of VOR's local state. Override with `$VOR_HOME` (used by tests). */
export function vorHome(): string {
  const override = process.env.VOR_HOME?.trim();
  return override && override.length > 0 ? resolve(override) : join(homedir(), '.vor');
}
