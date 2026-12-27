/**
 * Typed error hierarchy. Caught at the orchestrator level for consistent logging.
 */

export class CodeReviewError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = this.constructor.name;
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export class ConfigError extends CodeReviewError {}

export class GitHubApiError extends CodeReviewError {
  constructor(
    message: string,
    public readonly status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export class AgentError extends CodeReviewError {}

export class BudgetError extends CodeReviewError {}

/** Thrown when there is nothing to review (clean tree, or identical refs). */
export class NothingToReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NothingToReviewError';
  }
}

/**
 * Thrown when the orchestrator skipped the run because the resolved provider's
 * API key is missing.
 */
export class ReviewSkippedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewSkippedError';
  }
}
