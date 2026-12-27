/**
 * Core-owned security scanner outbound ports (OSV client & scanner assembly).
 */

import type { SecurityConfig } from '../config/types.js';
import type { Scanner } from '../scanners/types.js';

export interface OsvQuery {
  package: { name: string; ecosystem: string };
  version: string;
}

export interface OsvBatchHit {
  vulns?: Array<{ id: string; modified: string }>;
}

export interface OsvBatchResponse {
  results: OsvBatchHit[];
}

export interface OsvVuln {
  id: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  severity?: Array<{ type: string; score: string }>;
  affected?: Array<{
    package?: { name: string; ecosystem: string };
    ranges?: Array<{
      type: string;
      events: Array<{ introduced?: string; fixed?: string; last_affected?: string }>;
    }>;
  }>;
  database_specific?: { severity?: string };
}

export interface OsvRequestOptions {
  signal?: AbortSignal;
}

export interface OsvClient {
  queryBatch(queries: OsvQuery[], opts?: OsvRequestOptions): Promise<OsvBatchResponse>;
  getVuln(id: string, opts?: OsvRequestOptions): Promise<OsvVuln>;
}

export type OsvClientFactory = (opts?: {
  endpoint?: string;
  timeoutMs?: number;
  maxRetries?: number;
}) => OsvClient;

export class OsvClientError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'OsvClientError';
  }
}

export type ScannerRegistryPort = (config: SecurityConfig) => Scanner[];
