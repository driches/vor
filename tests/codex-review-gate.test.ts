import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  CODEX_BOT_LOGIN,
  CODEX_BOT_USER_ID,
  MAX_SHARED_HEAD_PRS,
  STATUS_CONTEXT,
  aggregateHeadDecisions,
  createStepSummaryAdapter,
  evaluateCodexGate,
  fetchPullRequestHead,
  fetchPullRequestSnapshot,
  isNegativeCodexIssueComment,
  isTrustedCodexActor,
  listOpenPullRequestsForHead,
  parseCodexReceiptComment,
  parseCodexSummaryComment,
  parseGateEnv,
  resolveGateTargetsUseCase,
  runCodexGateUseCase,
  runGate,
  runReevaluateShaUseCase,
  truncateStatusDescription,
  type CodexGateConfig,
  type CodexGateSourceControlPort,
  type GateActor,
  type GateComment,
  type GateReview,
  type PullRequestSnapshot,
} from '../.github/scripts/codex-review-gate.mjs';

const HEAD_SHA = '69d97c4b29d0d8cf460871aa4148a8e3271236f6';
const SHORT_HEAD = HEAD_SHA.slice(0, 10);
const OLD_SHA = '42bd559ee26242628da5479bc2c34a078720bd5b';
const OLDER_SHA = 'a4157c00fa8f7db819b89c4a945bc826e8be0d06';

const CODEX_ACTOR: GateActor = {
  typename: 'Bot',
  login: CODEX_BOT_LOGIN,
  databaseId: CODEX_BOT_USER_ID,
};

const MAINTAINER_ACTOR: GateActor = {
  typename: 'User',
  login: 'driches',
  databaseId: 3220070,
};

const FOREIGN_BOT_ACTOR: GateActor = {
  typename: 'Bot',
  login: 'other-review-bot',
  databaseId: 999999,
};

function makeReceiptBody(commitSha = SHORT_HEAD, emoji = ':+1:'): string {
  return [
    '<!-- codex-review-receipt:v1 -->',
    '',
    `Codex Review: Didn't find any major issues. ${emoji}`,
    '',
    `**Reviewed commit:** \`${commitSha}\``,
    '',
    '<details> <summary>About Codex in GitHub</summary>',
    'Details',
    '</details>',
  ].join('\n');
}

function makeSummaryBody(opts: {
  commitSha?: string | null;
  status?: string | null;
  hasAnyFindings?: boolean | null;
  hasUnresolvedFindings?: boolean | null;
  securityReview?: {
    commit_sha: string | null;
    status: string | null;
    has_any_findings: boolean | null;
    has_unresolved_findings: boolean | null;
  };
}): string {
  const state = {
    code_review: {
      commit_sha: opts.commitSha === undefined ? HEAD_SHA : opts.commitSha,
      has_any_findings: opts.hasAnyFindings === undefined ? false : opts.hasAnyFindings,
      has_unresolved_findings:
        opts.hasUnresolvedFindings === undefined ? false : opts.hasUnresolvedFindings,
      status: opts.status === undefined ? 'completed' : opts.status,
    },
    security_review: opts.securityReview ?? {
      commit_sha: null,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: null,
    },
  };
  return [
    '<!-- codex-pull-request-review-summary -->',
    `<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
    '',
    '<details><summary>Codex Review Summary</summary></details>',
  ].join('\n');
}

function makeErrorBody(commitSha?: string): string {
  const lines = [
    'Codex Review: Something went wrong. Try again later by commenting "@codex review".',
    '',
    '```',
    'An unknown error occurred',
    '```',
  ];
  if (commitSha) {
    lines.push('', `**Reviewed commit:** \`${commitSha}\``);
  }
  return lines.join('\n');
}

function makeComment(overrides: Partial<GateComment> = {}): GateComment {
  const createdAt = overrides.createdAt ?? '2026-12-27T14:23:04Z';
  return {
    databaseId: 100,
    body: '',
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    lastEditedAt: null,
    author: CODEX_ACTOR,
    editor: null,
    ...overrides,
  };
}

function makeReview(overrides: Partial<GateReview> = {}): GateReview {
  return {
    databaseId: 200,
    state: 'COMMENTED',
    body: [
      '<!-- codex-review-receipt:v1 -->',
      '### Codex Review',
      'Here are some automated review suggestions for this pull request.',
      `**Reviewed commit:** \`${SHORT_HEAD}\``,
      '<!-- codex-review-turn:abc:findings -->',
    ].join('\n'),
    createdAt: '2026-12-27T14:23:00Z',
    updatedAt: '2026-12-27T14:23:00Z',
    submittedAt: '2026-12-27T14:23:00Z',
    lastEditedAt: null,
    commitOid: HEAD_SHA,
    author: CODEX_ACTOR,
    editor: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 182,
    state: 'OPEN',
    baseRefName: 'main',
    headRefOid: HEAD_SHA,
    isCrossRepository: false,
    comments: [],
    reviews: [],
    commentsTruncated: false,
    reviewsTruncated: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('isTrustedCodexActor', () => {
  it('accepts only the exact Codex Bot identity', () => {
    expect(isTrustedCodexActor(CODEX_ACTOR)).toBe(true);
    expect(isTrustedCodexActor({ ...CODEX_ACTOR, typename: 'User' })).toBe(false);
    expect(isTrustedCodexActor({ ...CODEX_ACTOR, login: 'chatgpt-codex-connector[bot]' })).toBe(
      false,
    );
    expect(isTrustedCodexActor({ ...CODEX_ACTOR, databaseId: 123 })).toBe(false);
    expect(isTrustedCodexActor(null)).toBe(false);
  });
});

describe('parseCodexReceiptComment', () => {
  it('accepts literal :+1: and Unicode thumbs-up receipts', () => {
    expect(parseCodexReceiptComment(makeReceiptBody(SHORT_HEAD, ':+1:'))).toEqual({
      matched: true,
      commitSha: SHORT_HEAD,
    });
    expect(parseCodexReceiptComment(makeReceiptBody(HEAD_SHA, '\u{1F44D}'))).toEqual({
      matched: true,
      commitSha: HEAD_SHA,
    });
  });

  it('rejects conflicting SHAs, short SHAs, missing thumbs-up, and negative text', () => {
    expect(
      parseCodexReceiptComment(
        `${makeReceiptBody(SHORT_HEAD)}\n**Reviewed commit:** \`${OLD_SHA.slice(0, 10)}\``,
      ),
    ).toEqual({ matched: false, reason: 'conflicting_reviewed_commits' });

    expect(parseCodexReceiptComment(makeReceiptBody('69d97c'))).toEqual({
      matched: false,
      reason: 'missing_reviewed_commit',
    });

    expect(parseCodexReceiptComment(makeReceiptBody('69d97c4b2'))).toEqual({
      matched: false,
      reason: 'missing_reviewed_commit',
    });

    expect(
      parseCodexReceiptComment(
        "Codex Review: Didn't find any major issues.\n**Reviewed commit:** `69d97c4b29`",
      ),
    ).toEqual({ matched: false, reason: 'missing_positive_headline' });

    expect(
      parseCodexReceiptComment(`${makeReceiptBody()}\nHere are some automated review suggestions.`),
    ).toEqual({ matched: false, reason: 'negative_marker_present' });
  });
});

describe('parseCodexSummaryComment and isNegativeCodexIssueComment', () => {
  it('parses valid summary comments and flags malformed JSON', () => {
    const valid = parseCodexSummaryComment(makeSummaryBody({}));
    expect(valid.isSummary).toBe(true);
    expect(valid.valid).toBe(true);

    const malformed = parseCodexSummaryComment(
      '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {not-json} -->',
    );
    expect(malformed).toEqual({ isSummary: true, valid: false, error: 'invalid_state_json' });
  });

  it('detects negative issue comments with optional commit SHAs', () => {
    expect(isNegativeCodexIssueComment(makeErrorBody())).toEqual({
      negative: true,
      commitShas: [],
    });
    expect(isNegativeCodexIssueComment(makeErrorBody(OLD_SHA.slice(0, 10)))).toEqual({
      negative: true,
      commitShas: [OLD_SHA.slice(0, 10)],
    });
    expect(isNegativeCodexIssueComment('Looks good!')).toEqual({
      negative: false,
      commitShas: [],
    });
  });
});

describe('evaluateCodexGate', () => {
  it('approves the live PR #182 shape (unedited receipt + Codex-edited summary + prior errors/reviews)', () => {
    const decision = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            databaseId: 8096786382,
            createdAt: '2026-12-26T15:38:51Z',
            updatedAt: '2026-12-27T14:23:06Z',
            lastEditedAt: '2026-12-27T14:23:06Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({ commitSha: HEAD_SHA }),
          }),
          makeComment({
            databaseId: 8122246119,
            createdAt: '2026-12-27T14:09:05Z',
            updatedAt: '2026-12-27T14:09:05Z',
            body: makeErrorBody(),
          }),
          makeComment({
            databaseId: 8122518919,
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD, ':+1:'),
          }),
        ],
        reviews: [
          makeReview({
            databaseId: 6515493751,
            commitOid: OLDER_SHA,
            submittedAt: '2026-12-26T15:41:42Z',
          }),
          makeReview({
            databaseId: 6521764513,
            commitOid: OLD_SHA,
            submittedAt: '2026-12-27T14:13:58Z',
          }),
        ],
      }),
    );

    expect(decision.action).toBe('status');
    if (decision.action === 'status') {
      expect(decision.state).toBe('success');
      expect(decision.reason).toBe('codex_approved');
      expect(decision.description).toContain('receipt + summary');
    }
  });

  it('approves auto-reviewed clean summary-only PRs (PR #178/#181 shape)', () => {
    const decision = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            createdAt: '2026-12-23T17:02:13Z',
            updatedAt: '2026-12-23T17:02:58Z',
            lastEditedAt: '2026-12-23T17:02:58Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({ commitSha: HEAD_SHA }),
          }),
        ],
      }),
    );

    expect(decision).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });
  });

  it('handles receipt-only approval and receipt-vs-running-summary ordering', () => {
    const receiptOnly = evaluateCodexGate(
      makeSnapshot({
        comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD, '\u{1F44D}') })],
      }),
    );
    expect(receiptOnly).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });

    const receiptNewerThanRunning = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            databaseId: 1,
            createdAt: '2026-12-27T14:20:00Z',
            updatedAt: '2026-12-27T14:22:00Z',
            lastEditedAt: '2026-12-27T14:22:00Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({
              commitSha: HEAD_SHA,
              status: 'running',
              hasAnyFindings: null,
              hasUnresolvedFindings: null,
            }),
          }),
          makeComment({
            databaseId: 2,
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
        ],
      }),
    );
    expect(receiptNewerThanRunning).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });

    const runningAfterReceipt = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            databaseId: 1,
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
          makeComment({
            databaseId: 2,
            createdAt: '2026-12-27T14:25:00Z',
            updatedAt: '2026-12-27T14:25:00Z',
            lastEditedAt: '2026-12-27T14:25:00Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({
              commitSha: HEAD_SHA,
              status: 'running',
              hasAnyFindings: null,
              hasUnresolvedFindings: null,
            }),
          }),
        ],
      }),
    );
    expect(runningAfterReceipt).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'codex_review_running',
    });
  });

  it('returns pending when review is missing or stale, and failure on deletion', () => {
    expect(evaluateCodexGate(makeSnapshot())).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'missing_codex_review',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_review',
    });

    expect(evaluateCodexGate(makeSnapshot(), { eventAction: 'deleted' })).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_review_deleted',
    });
  });

  it('fails closed on edited receipt or non-Codex-edited summary comments', () => {
    const editedReceiptByUser = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            body: makeReceiptBody(),
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:24:00Z',
            lastEditedAt: '2026-12-27T14:24:00Z',
            editor: MAINTAINER_ACTOR,
          }),
        ],
      }),
    );
    expect(editedReceiptByUser).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });

    const editedReceiptByBot = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            body: makeReceiptBody(),
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:24:00Z',
            lastEditedAt: null,
            editor: null,
          }),
        ],
      }),
    );
    expect(editedReceiptByBot).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });

    const editedReceiptByCodex = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            body: makeReceiptBody(),
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:24:00Z',
            lastEditedAt: '2026-12-27T14:24:00Z',
            editor: CODEX_ACTOR,
          }),
        ],
      }),
    );
    expect(editedReceiptByCodex).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });

    const editedSummaryByUser = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            body: makeSummaryBody({}),
            lastEditedAt: '2026-12-27T14:24:00Z',
            editor: MAINTAINER_ACTOR,
          }),
        ],
      }),
    );
    expect(editedSummaryByUser).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });

    const editedSummaryNullEditor = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            body: makeSummaryBody({}),
            lastEditedAt: '2026-12-27T14:24:00Z',
            editor: null,
          }),
        ],
      }),
    );
    expect(editedSummaryNullEditor).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });
  });

  it('ignores foreign or spoofed receipt and summary comments', () => {
    const decision = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({ author: MAINTAINER_ACTOR, body: makeReceiptBody() }),
          makeComment({ author: FOREIGN_BOT_ACTOR, body: makeSummaryBody({}) }),
          makeComment({
            author: { ...CODEX_ACTOR, databaseId: 42 },
            body: makeReceiptBody(),
          }),
        ],
      }),
    );
    expect(decision).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'missing_codex_review',
    });
  });

  it('fails on negative summaries, malformed summary JSON, and negative security reviews', () => {
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({ hasAnyFindings: true, hasUnresolvedFindings: true }),
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_negative' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {broken -->',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'malformed_codex_summary' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({
                securityReview: {
                  commit_sha: HEAD_SHA,
                  status: 'running',
                  has_any_findings: null,
                  has_unresolved_findings: null,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'codex_security_review_running',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({
                securityReview: {
                  commit_sha: HEAD_SHA,
                  status: 'completed',
                  has_any_findings: true,
                  has_unresolved_findings: true,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_security_review_negative',
    });
  });

  it('fails on negative Codex PR reviews and later error comments on head SHA', () => {
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [makeComment({ body: makeReceiptBody(), createdAt: '2026-12-27T14:20:00Z' })],
          reviews: [
            makeReview({
              state: 'COMMENTED',
              commitOid: HEAD_SHA,
              submittedAt: '2026-12-27T14:21:00Z',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_findings' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [makeComment({ body: makeReceiptBody(), createdAt: '2026-12-27T14:25:00Z' })],
          reviews: [
            makeReview({
              state: 'CHANGES_REQUESTED',
              commitOid: HEAD_SHA,
              submittedAt: '2026-12-27T14:20:00Z',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_changes_requested' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              body: makeReceiptBody(),
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
            }),
            makeComment({
              databaseId: 2,
              body: makeErrorBody(),
              createdAt: '2026-12-27T14:21:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_error' });

    // Error comment explicitly scoped to an older commit must not block head SHA.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              body: makeReceiptBody(),
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
            }),
            makeComment({
              databaseId: 2,
              body: makeErrorBody(OLD_SHA.slice(0, 10)),
              createdAt: '2026-12-27T14:21:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });
  });

  it('fails closed on base-branch retargeting, pre-push receipts, and SHA-1 prefix contradiction', () => {
    const preRetargetReceipt = evaluateCodexGate(
      makeSnapshot({
        latestBaseRefChangedAt: '2026-12-27T14:25:00Z',
        comments: [
          makeComment({
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
        ],
      }),
    );
    expect(preRetargetReceipt).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_review',
    });

    const postRetargetReceipt = evaluateCodexGate(
      makeSnapshot({
        latestBaseRefChangedAt: '2026-12-27T14:25:00Z',
        comments: [
          makeComment({
            createdAt: '2026-12-27T14:26:00Z',
            updatedAt: '2026-12-27T14:26:00Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
        ],
      }),
    );
    expect(postRetargetReceipt).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });

    const prePushReceipt = evaluateCodexGate(
      makeSnapshot({
        headPushedAt: '2026-12-27T14:24:00Z',
        comments: [
          makeComment({
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
        ],
      }),
    );
    expect(prePushReceipt).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_review',
    });

    const collidingFullSha = `${SHORT_HEAD}${'0'.repeat(30)}`;
    const prefixContradiction = evaluateCodexGate(
      makeSnapshot({
        comments: [
          makeComment({
            databaseId: 1,
            createdAt: '2026-12-27T14:23:04Z',
            updatedAt: '2026-12-27T14:23:04Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
          makeComment({
            databaseId: 2,
            createdAt: '2026-12-27T14:20:00Z',
            updatedAt: '2026-12-27T14:24:00Z',
            lastEditedAt: '2026-12-27T14:24:00Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({ commitSha: collidingFullSha }),
          }),
        ],
      }),
    );
    expect(prefixContradiction).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_review',
    });
  });

  it('blocks marker-stripping edits on non-edited events, allows legitimate summary edits, and recovers on new push', () => {
    const strippedNegative = evaluateCodexGate(
      makeSnapshot({
        headPushedAt: '2026-12-27T14:20:00Z',
        comments: [
          makeComment({
            databaseId: 1,
            createdAt: '2026-12-27T14:21:00Z',
            updatedAt: '2026-12-27T14:21:00Z',
            body: makeReceiptBody(SHORT_HEAD),
          }),
          makeComment({
            databaseId: 2,
            createdAt: '2026-12-27T14:22:00Z',
            updatedAt: '2026-12-27T14:23:00Z',
            lastEditedAt: '2026-12-27T14:23:00Z',
            editor: MAINTAINER_ACTOR,
            body: 'ok',
          }),
        ],
      }),
      { eventAction: 'ready_for_review' },
    );
    expect(strippedNegative).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
    });

    const summaryEditWithOlderEditedComment = evaluateCodexGate(
      makeSnapshot({
        headPushedAt: '2026-12-27T14:20:00Z',
        comments: [
          makeComment({
            databaseId: 1,
            createdAt: '2026-12-27T14:10:00Z',
            updatedAt: '2026-12-27T14:11:00Z',
            lastEditedAt: '2026-12-27T14:11:00Z',
            editor: MAINTAINER_ACTOR,
            body: 'older minimized comment',
          }),
          makeComment({
            databaseId: 2,
            createdAt: '2026-12-27T14:21:00Z',
            updatedAt: '2026-12-27T14:22:00Z',
            lastEditedAt: '2026-12-27T14:22:00Z',
            editor: CODEX_ACTOR,
            body: makeSummaryBody({ commitSha: HEAD_SHA }),
          }),
        ],
      }),
      { eventAction: 'edited' },
    );
    expect(summaryEditWithOlderEditedComment).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });
  });

  it('fails closed on null securityReview findings, stale securityReview commitSha, and null codeReview commitSha', () => {
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({
                securityReview: {
                  commit_sha: HEAD_SHA,
                  status: 'completed',
                  has_any_findings: null,
                  has_unresolved_findings: false,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_security_review_negative',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({
                securityReview: {
                  commit_sha: OLD_SHA,
                  status: 'completed',
                  has_any_findings: false,
                  has_unresolved_findings: false,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_security_review',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
              body: makeReceiptBody(SHORT_HEAD),
            }),
            makeComment({
              databaseId: 2,
              createdAt: '2026-12-27T14:21:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
              lastEditedAt: '2026-12-27T14:21:00Z',
              editor: CODEX_ACTOR,
              body: makeSummaryBody({
                commitSha: null,
                status: 'running',
                hasAnyFindings: null,
                hasUnresolvedFindings: null,
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'codex_review_running',
    });
  });

  it('aggregates shared head SHA decisions safely across PRs', () => {
    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 182,
          decision: {
            action: 'status',
            state: 'success',
            reason: 'codex_approved',
            description: 'Codex approved 69d97c4b29 (receipt).',
          },
        },
        {
          pullNumber: 199,
          decision: {
            action: 'status',
            state: 'pending',
            reason: 'missing_codex_review',
            description: 'Waiting for Codex review approval on 69d97c4b29.',
          },
        },
      ]),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });

    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 182,
          decision: {
            action: 'status',
            state: 'success',
            reason: 'codex_approved',
            description: 'Codex approved 69d97c4b29 (receipt).',
          },
        },
        {
          pullNumber: 199,
          decision: {
            action: 'status',
            state: 'failure',
            reason: 'codex_review_findings',
            description: 'Codex posted review findings on 69d97c4b29.',
          },
        },
      ]),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_findings' });
  });

  it('skips non-main base branches and closed PRs, and fails on truncated pagination', () => {
    expect(
      evaluateCodexGate(makeSnapshot({ baseRefName: 'feat/mcp-http-tailscale' })),
    ).toMatchObject({ action: 'skip', reason: 'base_not_main' });
    expect(evaluateCodexGate(makeSnapshot({ state: 'CLOSED' }))).toMatchObject({
      action: 'skip',
      reason: 'pr_not_open',
    });
    expect(evaluateCodexGate(makeSnapshot({ commentsTruncated: true }))).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'pagination_incomplete',
    });
    expect(evaluateCodexGate(makeSnapshot({ reviewsTruncated: true }))).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'pagination_incomplete',
    });
  });

  it('truncates commit status descriptions to 140 characters', () => {
    const long = `Codex gate failed: ${'x'.repeat(200)}`;
    const truncated = truncateStatusDescription(long);
    expect(truncated.length).toBeLessThanOrEqual(140);
    expect(truncated.endsWith('...')).toBe(true);
  });
});

describe('runGate end-to-end', () => {
  const baseEnv = {
    GITHUB_REPOSITORY: 'driches/vor',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '12345',
    PR_NUMBER: '182',
    GITHUB_TOKEN: 'test-token',
    EVENT_ACTION: 'created',
  };

  it('posts success status to a fork PR head SHA', async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, method: init?.method ?? 'GET', body });
      if (url.endsWith('/graphql')) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                number: 182,
                state: 'OPEN',
                baseRefName: 'main',
                headRefOid: HEAD_SHA,
                isCrossRepository: true,
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      ...makeComment({ body: makeReceiptBody(SHORT_HEAD) }),
                      author: {
                        __typename: 'Bot',
                        login: CODEX_BOT_LOGIN,
                        databaseId: CODEX_BOT_USER_ID,
                      },
                    },
                  ],
                },
                reviews: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          },
        });
      }
      if (url.includes(`/commits/${HEAD_SHA}/pulls`)) {
        return jsonResponse([
          { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
        ]);
      }
      return jsonResponse({ id: 1 }, 201);
    });

    const result = await runGate(baseEnv, {
      fetchImpl: fetchMock as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    });

    expect(result.posted).toBe(true);
    expect(result.decision).toMatchObject({ action: 'status', state: 'success' });
    const statusCall = calls.find((c) => c.url.endsWith(`/repos/driches/vor/statuses/${HEAD_SHA}`));
    expect(statusCall).toBeDefined();
    expect(statusCall?.body).toMatchObject({
      state: 'success',
      context: STATUS_CONTEXT,
      target_url: 'https://github.com/driches/vor/actions/runs/12345',
    });
  });

  it('paginates comments and reviews and fails if a later review page has findings', async () => {
    let graphqlStep = 0;
    const postedStates: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        graphqlStep += 1;
        if (graphqlStep === 1) {
          return jsonResponse({
            data: {
              repository: {
                pullRequest: {
                  number: 182,
                  state: 'OPEN',
                  baseRefName: 'main',
                  headRefOid: HEAD_SHA,
                  isCrossRepository: false,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'c1' },
                    nodes: [],
                  },
                  reviews: {
                    pageInfo: { hasNextPage: true, endCursor: 'r1' },
                    nodes: [],
                  },
                },
              },
            },
          });
        }
        if (graphqlStep === 2) {
          return jsonResponse({
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'c2' },
                    nodes: [],
                  },
                },
              },
            },
          });
        }
        if (graphqlStep === 3) {
          return jsonResponse({
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        ...makeComment({
                          body: makeReceiptBody(SHORT_HEAD),
                          createdAt: '2026-12-27T14:20:00Z',
                          updatedAt: '2026-12-27T14:20:00Z',
                        }),
                        author: {
                          __typename: 'Bot',
                          login: CODEX_BOT_LOGIN,
                          databaseId: CODEX_BOT_USER_ID,
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      ...makeReview({
                        state: 'COMMENTED',
                        submittedAt: '2026-12-27T14:21:00Z',
                      }),
                      commit: { oid: HEAD_SHA },
                      author: {
                        __typename: 'Bot',
                        login: CODEX_BOT_LOGIN,
                        databaseId: CODEX_BOT_USER_ID,
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      if (url.includes(`/commits/${HEAD_SHA}/pulls`)) {
        return jsonResponse([
          { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
        ]);
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      postedStates.push(payload.state);
      return jsonResponse({ id: 1 }, 201);
    });

    const result = await runGate(baseEnv, {
      fetchImpl: fetchMock as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    });

    expect(graphqlStep).toBe(4);
    expect(result.decision).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_review_findings',
    });
    expect(postedStates).toEqual(['failure']);
  });

  it('posts error status when pagination fails mid-run and retries transient 503', async () => {
    const postedStates: string[] = [];
    let callCount = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({ message: 'temporary' }, 503);
        }
        if (callCount === 2) {
          return jsonResponse({
            data: {
              repository: {
                pullRequest: {
                  number: 182,
                  state: 'OPEN',
                  baseRefName: 'main',
                  headRefOid: HEAD_SHA,
                  isCrossRepository: false,
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: 'c1' },
                    nodes: [],
                  },
                  reviews: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            },
          });
        }
        return jsonResponse({ errors: [{ message: 'boom on page 2' }] });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      postedStates.push(payload.state);
      return jsonResponse({ id: 1 }, 201);
    });

    await expect(
      runGate(baseEnv, {
        fetchImpl: fetchMock as typeof fetch,
        sleepImpl: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow(/boom on page 2/);

    expect(postedStates).toEqual(['error']);
  });

  it('validates PR_NUMBER strictly and skips non-main PRs without posting a status', async () => {
    await expect(
      runGate({ ...baseEnv, PR_NUMBER: '182abc' }, { sleepImpl: async () => {}, log: () => {} }),
    ).rejects.toThrow(/Invalid PR_NUMBER/);

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: {
          repository: {
            pullRequest: {
              number: 183,
              state: 'OPEN',
              baseRefName: 'feat/mcp-http-tailscale',
              headRefOid: HEAD_SHA,
              isCrossRepository: false,
              comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      }),
    );

    const result = await runGate(baseEnv, {
      fetchImpl: fetchMock as typeof fetch,
      sleepImpl: async () => {},
      log: () => {},
    });
    expect(result.posted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('posts error status using EVENT_HEAD_SHA when initial GraphQL fails', async () => {
    const postedStates: Array<{ url: string; state: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return jsonResponse({ errors: [{ message: 'initial outage' }] });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { state: string };
      postedStates.push({ url, state: payload.state });
      return jsonResponse({ id: 1 }, 201);
    });

    await expect(
      runGate(
        { ...baseEnv, EVENT_HEAD_SHA: HEAD_SHA },
        { fetchImpl: fetchMock as typeof fetch, sleepImpl: async () => {}, log: () => {} },
      ),
    ).rejects.toThrow(/initial outage/);

    expect(postedStates).toEqual([
      { url: `https://api.github.com/repos/driches/vor/statuses/${HEAD_SHA}`, state: 'error' },
    ]);
  });

  it('does not retry posting error status when postCommitStatus itself fails', async () => {
    let statusCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                number: 182,
                state: 'OPEN',
                baseRefName: 'main',
                headRefOid: HEAD_SHA,
                isCrossRepository: false,
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      ...makeComment({ body: makeReceiptBody(SHORT_HEAD) }),
                      author: {
                        __typename: 'Bot',
                        login: CODEX_BOT_LOGIN,
                        databaseId: CODEX_BOT_USER_ID,
                      },
                    },
                  ],
                },
                reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        });
      }
      if (url.includes(`/commits/${HEAD_SHA}/pulls`)) {
        return jsonResponse([
          { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
        ]);
      }
      statusCalls += 1;
      return jsonResponse({ message: 'forbidden' }, 403);
    });

    await expect(
      runGate(baseEnv, {
        fetchImpl: fetchMock as typeof fetch,
        sleepImpl: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow(/HTTP 403/);

    expect(statusCalls).toBe(1);
  });
});

describe('codex-review-gate workflow invariants', () => {
  it('uses minimal permissions, safe triggers, no PR checkout, and no script interpolation', () => {
    const workflowPath = resolve(process.cwd(), '.github/workflows/codex-review-gate.yml');
    const raw = readFileSync(workflowPath, 'utf-8');
    type WorkflowJob = {
      name: string;
      'runs-on': string;
      if?: string;
      needs?: string;
      permissions?: Record<string, string>;
      concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
      steps: Array<{
        uses?: string;
        with?: Record<string, unknown>;
        env?: Record<string, string>;
        run?: string;
      }>;
    };
    const workflow = parseYaml(raw) as {
      permissions: Record<string, string>;
      on: {
        pull_request_target?: { branches?: string[]; types?: string[] };
        issue_comment?: { types?: string[] };
        workflow_dispatch?: unknown;
        pull_request_review?: unknown;
      };
      jobs: {
        resolve: WorkflowJob;
        gate: WorkflowJob;
        'reevaluate-previous-head': WorkflowJob;
      };
      concurrency?: unknown;
    };

    expect(workflow.permissions).toEqual({
      contents: 'read',
    });
    expect(workflow.on.pull_request_review).toBeUndefined();
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.on.pull_request_target?.branches).toBeUndefined();
    expect(workflow.on.pull_request_target?.types).toEqual([
      'opened',
      'reopened',
      'closed',
      'synchronize',
      'edited',
      'ready_for_review',
      'converted_to_draft',
    ]);
    expect(workflow.on.issue_comment?.types).toEqual(['created', 'edited', 'deleted']);
    expect(workflow.on.workflow_dispatch).toBeDefined();

    const resolveJob = workflow.jobs.resolve;
    expect(resolveJob.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(resolveJob.if).toContain("changes.base.ref.from == 'main'");
    expect(resolveJob.concurrency).toBeUndefined();

    const gateJob = workflow.jobs.gate;
    expect(gateJob.name).not.toBe(STATUS_CONTEXT);
    expect(gateJob.needs).toBe('resolve');
    expect(gateJob.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    expect(gateJob.concurrency?.group).toBe(
      'codex-review-gate-sha-${{ needs.resolve.outputs.head_sha }}',
    );
    expect(gateJob.concurrency?.['cancel-in-progress']).toBe(false);

    const prevJob = workflow.jobs['reevaluate-previous-head'];
    expect(prevJob.needs).toBe('resolve');
    expect(prevJob.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
      statuses: 'write',
    });
    expect(prevJob.concurrency?.group).toBe(
      'codex-review-gate-sha-${{ needs.resolve.outputs.before_sha }}',
    );
    expect(prevJob.concurrency?.['cancel-in-progress']).toBe(false);

    const resolveStep = resolveJob.steps.find((s) => typeof s.run === 'string');
    expect(resolveStep?.env?.GATE_MODE).toBe('resolve');
    expect(resolveStep?.env?.EVENT_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
    expect(resolveStep?.env?.EVENT_BEFORE_SHA).toBe('${{ github.event.before }}');

    const gateStep = gateJob.steps.find((s) => typeof s.run === 'string');
    expect(gateStep?.env?.EXPECTED_HEAD_SHA).toBe('${{ needs.resolve.outputs.head_sha }}');
    expect(gateStep?.env?.EVENT_PREVIOUS_BASE_REF).toBe(
      '${{ github.event.changes.base.ref.from }}',
    );

    const prevStep = prevJob.steps.find((s) => typeof s.run === 'string');
    expect(prevStep?.env?.GATE_MODE).toBe('reevaluate-sha');
    expect(prevStep?.env?.TARGET_HEAD_SHA).toBe('${{ needs.resolve.outputs.before_sha }}');

    for (const job of [resolveJob, gateJob, prevJob]) {
      expect(job['runs-on']).toBe('ubuntu-latest');
      const checkoutStep = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkoutStep?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
      expect(checkoutStep?.with?.['persist-credentials']).toBe(false);
      expect(checkoutStep?.with?.['ref']).toBeUndefined();

      const setupNodeStep = job.steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
      expect(setupNodeStep?.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
      expect(setupNodeStep?.with?.['node-version']).toBe('24');

      for (const step of job.steps) {
        if (typeof step.run === 'string') {
          expect(step.run).not.toContain('${{');
          expect(step.run).not.toMatch(/\bnpm\s+(ci|install)\b/);
        }
      }
    }
  });

  it('keeps domain.mjs free of node:, fetch, and process.env references', () => {
    const domainPath = resolve(process.cwd(), '.github/scripts/codex-review-gate/domain.mjs');
    const source = readFileSync(domainPath, 'utf-8');
    expect(source).not.toMatch(/['"]node:/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toContain('process.env');
  });
});

describe('domain edge cases', () => {
  it('validates and normalizes environment config in parseGateEnv', () => {
    expect(() =>
      parseGateEnv({ GITHUB_REPOSITORY: 'bad', PR_NUMBER: '1', GITHUB_TOKEN: 'tok' }),
    ).toThrow(/Invalid GITHUB_REPOSITORY/);
    for (const badPr of ['0', '-1', '', '12a']) {
      expect(() =>
        parseGateEnv({
          GITHUB_REPOSITORY: 'driches/vor',
          PR_NUMBER: badPr,
          GITHUB_TOKEN: 'tok',
        }),
      ).toThrow(/Invalid PR_NUMBER/);
    }
    expect(() => parseGateEnv({ GITHUB_REPOSITORY: 'driches/vor', PR_NUMBER: '182' })).toThrow(
      /Missing GITHUB_TOKEN/,
    );

    const config = parseGateEnv({
      GITHUB_REPOSITORY: 'driches/vor',
      PR_NUMBER: '182',
      GITHUB_TOKEN: 'tok',
      GITHUB_API_URL: 'https://api.example.test///',
      GITHUB_GRAPHQL_URL: 'https://gql.example.test/graphql/',
      GITHUB_SERVER_URL: 'https://git.example.test/',
      GITHUB_RUN_ID: '77',
      TARGET_BASE_BRANCH: 'release',
      EVENT_HEAD_SHA: HEAD_SHA.toUpperCase(),
      EVENT_BEFORE_SHA: OLD_SHA.toUpperCase(),
    });
    expect(config.apiUrl).toBe('https://api.example.test');
    expect(config.graphqlUrl).toBe('https://gql.example.test/graphql');
    expect(config.serverUrl).toBe('https://git.example.test');
    expect(config.targetUrl).toBe('https://git.example.test/driches/vor/actions/runs/77');
    expect(config.targetBaseBranch).toBe('release');
    expect(config.fallbackHeadSha).toBe(HEAD_SHA);
    expect(config.previousHeadSha).toBe(OLD_SHA);

    const badFallback = parseGateEnv({
      GITHUB_REPOSITORY: 'driches/vor',
      PR_NUMBER: '182',
      GITHUB_TOKEN: 'tok',
      EVENT_HEAD_SHA: 'not-a-sha',
      EVENT_BEFORE_SHA: 'also-bad',
    });
    expect(badFallback.fallbackHeadSha).toBeNull();
    expect(badFallback.previousHeadSha).toBeNull();

    const reevalConfig = parseGateEnv({
      GITHUB_REPOSITORY: 'driches/vor',
      PR_NUMBER: '182',
      GITHUB_TOKEN: 'tok',
      GATE_MODE: 'reevaluate-sha',
      TARGET_HEAD_SHA: OLD_SHA.toUpperCase(),
      EXPECTED_HEAD_SHA: HEAD_SHA.toUpperCase(),
      EVENT_PREVIOUS_BASE_REF: ' main ',
    });
    expect(reevalConfig.gateMode).toBe('reevaluate-sha');
    expect(reevalConfig.targetHeadSha).toBe(OLD_SHA);
    expect(reevalConfig.expectedHeadSha).toBe(HEAD_SHA);
    expect(reevalConfig.previousBaseRef).toBe('main');

    expect(() =>
      parseGateEnv({
        GITHUB_REPOSITORY: 'driches/vor',
        PR_NUMBER: '182',
        GITHUB_TOKEN: 'tok',
        GATE_MODE: 'unknown',
      }),
    ).toThrow(/Invalid GATE_MODE/);

    expect(() =>
      parseGateEnv({
        GITHUB_REPOSITORY: 'driches/vor',
        PR_NUMBER: '182',
        GITHUB_TOKEN: 'tok',
        GATE_MODE: 'reevaluate-sha',
      }),
    ).toThrow(/Invalid TARGET_HEAD_SHA/);
  });

  it('enforces timeline pagination, unparseable timestamps, and exact boundary semantics', () => {
    expect(evaluateCodexGate(makeSnapshot({ timelineTruncated: true }))).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'pagination_incomplete',
    });

    for (const field of [
      'latestBaseRefChangedAt',
      'latestForcePushedAt',
      'headPushedAt',
    ] as const) {
      expect(evaluateCodexGate(makeSnapshot({ [field]: 'not-a-date' }))).toMatchObject({
        action: 'status',
        state: 'failure',
        reason: 'unparseable_timeline_timestamp',
      });
    }

    const receiptAt = '2026-12-27T14:25:00Z';
    const receiptComment = makeComment({
      createdAt: receiptAt,
      updatedAt: receiptAt,
      body: makeReceiptBody(SHORT_HEAD),
    });

    // Base-branch retarget requires strictly newer approval (same-second is stale).
    expect(
      evaluateCodexGate(
        makeSnapshot({
          latestBaseRefChangedAt: receiptAt,
          comments: [receiptComment],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'pending', reason: 'stale_codex_review' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          latestBaseRefChangedAt: '2026-12-27T14:24:59Z',
          comments: [receiptComment],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });

    // Force-push and head push allow same-second receipts and reject earlier ones.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          latestForcePushedAt: '2026-12-27T14:25:01Z',
          comments: [receiptComment],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'pending', reason: 'stale_codex_review' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          latestForcePushedAt: receiptAt,
          comments: [receiptComment],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          headPushedAt: receiptAt,
          comments: [receiptComment],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });
  });

  it('handles securityReview null unresolved findings, stale securityReview on retarget, uppercase COMPLETED, and null codeReview commit_sha', () => {
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({
                securityReview: {
                  commit_sha: HEAD_SHA,
                  status: 'completed',
                  has_any_findings: false,
                  has_unresolved_findings: null,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_security_review_negative',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          latestBaseRefChangedAt: '2026-12-27T14:25:00Z',
          comments: [
            makeComment({
              createdAt: '2026-12-27T14:23:00Z',
              updatedAt: '2026-12-27T14:23:00Z',
              body: makeSummaryBody({
                commitSha: HEAD_SHA,
                securityReview: {
                  commit_sha: HEAD_SHA,
                  status: 'completed',
                  has_any_findings: false,
                  has_unresolved_findings: false,
                },
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_security_review',
    });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              body: makeSummaryBody({ commitSha: HEAD_SHA, status: 'COMPLETED' }),
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });

    // Null code_review commit_sha with failed status supersedes an earlier receipt.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
              body: makeReceiptBody(SHORT_HEAD),
            }),
            makeComment({
              databaseId: 2,
              createdAt: '2026-12-27T14:21:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
              lastEditedAt: '2026-12-27T14:21:00Z',
              editor: CODEX_ACTOR,
              body: makeSummaryBody({
                commitSha: null,
                status: 'failed',
                hasAnyFindings: null,
                hasUnresolvedFindings: null,
              }),
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_negative' });

    // Older null-SHA failed summary does not supersede a newer receipt.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
              lastEditedAt: '2026-12-27T14:20:00Z',
              editor: CODEX_ACTOR,
              body: makeSummaryBody({
                commitSha: null,
                status: 'failed',
                hasAnyFindings: null,
                hasUnresolvedFindings: null,
              }),
            }),
            makeComment({
              databaseId: 2,
              createdAt: '2026-12-27T14:22:00Z',
              updatedAt: '2026-12-27T14:22:00Z',
              body: makeReceiptBody(SHORT_HEAD),
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });
  });

  it('enforces Codex-edited error comments, usage-limit markers, review edits, and invalid head SHA', () => {
    // Codex edits an error comment after an earlier positive receipt -> uses lastEditedAt.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
              body: makeReceiptBody(SHORT_HEAD),
            }),
            makeComment({
              databaseId: 2,
              createdAt: '2026-12-27T14:19:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
              lastEditedAt: '2026-12-27T14:21:00Z',
              editor: CODEX_ACTOR,
              body: makeErrorBody(),
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_error' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [
            makeComment({
              databaseId: 1,
              createdAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:20:00Z',
              body: makeReceiptBody(SHORT_HEAD),
            }),
            makeComment({
              databaseId: 2,
              createdAt: '2026-12-27T14:21:00Z',
              updatedAt: '2026-12-27T14:21:00Z',
              body: 'Codex hit your usage limit; try again later.',
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'codex_review_error' });

    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
          reviews: [
            makeReview({
              commitOid: HEAD_SHA,
              lastEditedAt: '2026-12-27T14:24:00Z',
              editor: MAINTAINER_ACTOR,
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'failure', reason: 'edited_codex_comment' });

    // Non-edit updatedAt bump (e.g. thread resolution) must not flag review as tampered.
    expect(
      evaluateCodexGate(
        makeSnapshot({
          comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
          reviews: [
            makeReview({
              commitOid: OLD_SHA,
              body: 'Older review without head sha',
              submittedAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:25:00Z',
              lastEditedAt: null,
              editor: null,
            }),
            makeReview({
              commitOid: HEAD_SHA,
              state: 'APPROVED',
              submittedAt: '2026-12-27T14:20:00Z',
              updatedAt: '2026-12-27T14:25:00Z',
              lastEditedAt: null,
              editor: null,
            }),
          ],
        }),
      ),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });

    expect(evaluateCodexGate(makeSnapshot({ headRefOid: 'not-a-sha' }))).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'invalid_head_sha',
    });
  });

  it('orders aggregateHeadDecisions precedence accurately', () => {
    expect(aggregateHeadDecisions([])).toMatchObject({ action: 'skip', reason: 'no_open_prs' });
    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 1,
          decision: { action: 'skip', reason: 'base_not_main', description: 'skip' },
        },
      ]),
    ).toMatchObject({ action: 'skip', reason: 'base_not_main' });

    const single = {
      action: 'status' as const,
      state: 'pending' as const,
      reason: 'missing_codex_review',
      description: 'waiting',
    };
    expect(aggregateHeadDecisions([{ pullNumber: 10, decision: single }])).toEqual(single);

    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 1,
          decision: {
            action: 'status',
            state: 'success',
            reason: 'codex_approved',
            description: 'ok',
          },
        },
        {
          pullNumber: 2,
          decision: {
            action: 'status',
            state: 'pending',
            reason: 'codex_review_running',
            description: 'running',
          },
        },
      ]),
    ).toMatchObject({ action: 'status', state: 'pending', reason: 'codex_review_running' });

    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 1,
          decision: {
            action: 'status',
            state: 'pending',
            reason: 'codex_security_review_running',
            description: 'sec running',
          },
        },
        {
          pullNumber: 2,
          decision: {
            action: 'status',
            state: 'error',
            reason: 'codex_error',
            description: 'err',
          },
        },
      ]),
    ).toMatchObject({ action: 'status', state: 'error', reason: 'codex_error' });

    expect(
      aggregateHeadDecisions([
        {
          pullNumber: 1,
          decision: {
            action: 'status',
            state: 'pending',
            reason: 'stale_codex_review',
            description: 'stale',
          },
        },
        {
          pullNumber: 2,
          decision: {
            action: 'status',
            state: 'success',
            reason: 'codex_approved',
            description: 'ok',
          },
        },
      ]),
    ).toMatchObject({ action: 'status', state: 'success', reason: 'codex_approved' });
  });
});

describe('runCodexGateUseCase with fake ports', () => {
  const baseConfig: CodexGateConfig = {
    owner: 'driches',
    repo: 'vor',
    repository: 'driches/vor',
    pullNumber: 199,
    token: 'tok',
    targetBaseBranch: 'main',
    apiUrl: 'https://api.github.com',
    graphqlUrl: 'https://api.github.com/graphql',
    serverUrl: 'https://github.com',
    runId: '42',
    targetUrl: 'https://github.com/driches/vor/actions/runs/42',
    eventName: 'pull_request_target',
    eventAction: 'opened',
    fallbackHeadSha: null,
  };

  function makeFakePorts(overrides: Partial<CodexGateSourceControlPort> = {}) {
    const summaries: string[][] = [];
    const logs: string[] = [];
    const sourceControl: CodexGateSourceControlPort = {
      fetchPullRequestSnapshot: vi.fn(async () => makeSnapshot()),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [199], truncated: false })),
      postCommitStatus: vi.fn(async () => ({})),
      ...overrides,
    };
    return {
      ports: {
        sourceControl,
        summarySink: { writeSummary: (lines: string[]) => summaries.push(lines) },
        logger: { info: (msg: string) => logs.push(msg) },
      },
      summaries,
      logs,
    };
  }

  it('uses fast path for a single PR without extra snapshot fetches', async () => {
    const fetchMock = vi.fn(async () =>
      makeSnapshot({
        number: 199,
        comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
      }),
    );
    const { ports, summaries, logs } = makeFakePorts({ fetchPullRequestSnapshot: fetchMock });

    const result = await runCodexGateUseCase(baseConfig, ports);
    expect(result.posted).toBe(true);
    expect(result.decision).toMatchObject({ state: 'success', reason: 'codex_approved' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summaries).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });

  it('preserves approval when an unreviewed fork clone shares the head SHA', async () => {
    const fetchMock = vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
      if (pullNumber === 199) {
        return makeSnapshot({ number: 199, isCrossRepository: true, comments: [] });
      }
      return makeSnapshot({
        number: 182,
        comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
      });
    });
    const postMock = vi.fn(async () => ({}));
    const { ports } = makeFakePorts({
      fetchPullRequestSnapshot: fetchMock,
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 199],
        truncated: false,
      })),
      postCommitStatus: postMock,
    });

    const result = await runCodexGateUseCase(baseConfig, ports);
    expect(result.decision).toMatchObject({ state: 'success', reason: 'codex_approved' });
    expect(postMock).toHaveBeenCalledWith(expect.objectContaining({ state: 'success' }));
  });

  it('fails closed when a sibling PR sharing the head SHA has negative findings or exceeds limit', async () => {
    const fetchMock = vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
      if (pullNumber === 182) {
        return makeSnapshot({
          number: 182,
          comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
        });
      }
      return makeSnapshot({
        number: 199,
        reviews: [makeReview({ state: 'CHANGES_REQUESTED', commitOid: HEAD_SHA })],
      });
    });
    const { ports } = makeFakePorts({
      fetchPullRequestSnapshot: fetchMock,
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 199],
        truncated: false,
      })),
    });

    const negResult = await runCodexGateUseCase({ ...baseConfig, pullNumber: 182 }, ports);
    expect(negResult.decision).toMatchObject({
      state: 'failure',
      reason: 'codex_changes_requested',
    });

    const tooMany = Array.from({ length: MAX_SHARED_HEAD_PRS + 2 }, (_, idx) => 100 + idx);
    const limitPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () => makeSnapshot({ number: 100 })),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: tooMany, truncated: false })),
    });
    const limitResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 100 },
      limitPorts.ports,
    );
    expect(limitResult.decision).toMatchObject({
      state: 'failure',
      reason: 'shared_head_limit_exceeded',
    });

    const truncatedPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () => makeSnapshot({ number: 199 })),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [199], truncated: true })),
    });
    const truncatedResult = await runCodexGateUseCase(baseConfig, truncatedPorts.ports);
    expect(truncatedResult.decision).toMatchObject({
      state: 'failure',
      reason: 'shared_head_limit_exceeded',
    });
  });

  it('ignores sibling PRs whose fetched headRefOid does not match the target head SHA', async () => {
    const ancestorUnreviewedPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 182) {
          return makeSnapshot({ number: 182, headRefOid: HEAD_SHA });
        }
        return makeSnapshot({
          number: 205,
          headRefOid: OLD_SHA,
          comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 205],
        truncated: false,
      })),
    });
    const ancestorResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 182 },
      ancestorUnreviewedPorts.ports,
    );
    expect(ancestorResult.decision).toMatchObject({
      state: 'pending',
      reason: 'missing_codex_review',
    });

    const ancestorApprovedPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 182) {
          return makeSnapshot({
            number: 182,
            headRefOid: HEAD_SHA,
            comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
          });
        }
        return makeSnapshot({
          number: 205,
          headRefOid: OLD_SHA,
          reviews: [makeReview({ state: 'CHANGES_REQUESTED', commitOid: OLD_SHA })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 205],
        truncated: false,
      })),
    });
    const approvedResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 182 },
      ancestorApprovedPorts.ports,
    );
    expect(approvedResult.decision).toMatchObject({
      state: 'success',
      reason: 'codex_approved',
    });
  });

  it('does not leak approval from a stacked descendant PR through runGate', async () => {
    const requestedPullNumbers: number[] = [];
    const postedBodies: Array<{ state: string; description: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          variables?: { number?: number };
        };
        const prNum = body.variables?.number ?? 0;
        requestedPullNumbers.push(prNum);
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                number: prNum,
                state: 'OPEN',
                baseRefName: 'main',
                headRefOid: prNum === 182 ? HEAD_SHA : OLD_SHA,
                isCrossRepository: false,
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes:
                    prNum === 205
                      ? [
                          {
                            ...makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) }),
                            author: {
                              __typename: 'Bot',
                              login: CODEX_BOT_LOGIN,
                              databaseId: CODEX_BOT_USER_ID,
                            },
                          },
                        ]
                      : [],
                },
                reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        });
      }
      if (url.includes(`/commits/${HEAD_SHA}/pulls`)) {
        return jsonResponse([
          { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
          { number: 205, state: 'open', base: { ref: 'main' }, head: { sha: OLD_SHA } },
        ]);
      }
      postedBodies.push(
        JSON.parse(String(init?.body ?? '{}')) as { state: string; description: string },
      );
      return jsonResponse({ id: 1 }, 201);
    });

    const result = await runGate(
      {
        GITHUB_REPOSITORY: 'driches/vor',
        PR_NUMBER: '182',
        GITHUB_TOKEN: 'test-token',
        EVENT_ACTION: 'opened',
      },
      { fetchImpl: fetchMock as typeof fetch, sleepImpl: async () => {}, log: () => {} },
    );

    expect(requestedPullNumbers).toEqual([182]);
    expect(result.decision).toMatchObject({
      state: 'pending',
      reason: 'missing_codex_review',
    });
    expect(postedBodies).toEqual([expect.objectContaining({ state: 'pending' })]);
  });

  it('reevaluates surviving open siblings when a shared-head PR targeting main closes', async () => {
    const postMock = vi.fn(async () => ({}));
    const survivingPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({
            number: 199,
            state: 'CLOSED',
            baseRefName: 'main',
            headRefOid: HEAD_SHA,
            reviews: [makeReview({ state: 'CHANGES_REQUESTED', commitOid: HEAD_SHA })],
          });
        }
        return makeSnapshot({
          number: 182,
          state: 'OPEN',
          baseRefName: 'main',
          headRefOid: HEAD_SHA,
          comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 199],
        truncated: false,
      })),
      postCommitStatus: postMock,
    });
    const survivingResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'closed' },
      survivingPorts.ports,
    );
    expect(survivingResult.posted).toBe(true);
    expect(survivingResult.decision).toMatchObject({
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
    });
    expect(postMock).toHaveBeenCalledWith(
      expect.objectContaining({ sha: HEAD_SHA, state: 'success' }),
    );

    const noSiblingPost = vi.fn(async () => ({}));
    const noSiblingPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, state: 'CLOSED', baseRefName: 'main', headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [], truncated: false })),
      postCommitStatus: noSiblingPost,
    });
    const noSiblingResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'closed' },
      noSiblingPorts.ports,
    );
    expect(noSiblingResult.posted).toBe(false);
    expect(noSiblingResult.decision).toMatchObject({ action: 'skip', reason: 'pr_not_open' });
    expect(noSiblingPost).not.toHaveBeenCalled();

    const movedSiblingPost = vi.fn(async () => ({}));
    const movedSiblingPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({
            number: 199,
            state: 'CLOSED',
            baseRefName: 'main',
            headRefOid: HEAD_SHA,
          });
        }
        return makeSnapshot({
          number: 182,
          state: 'OPEN',
          baseRefName: 'main',
          headRefOid: OLD_SHA,
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: false })),
      postCommitStatus: movedSiblingPost,
    });
    const movedSiblingResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'closed' },
      movedSiblingPorts.ports,
    );
    expect(movedSiblingResult.posted).toBe(false);
    expect(movedSiblingPost).not.toHaveBeenCalled();

    const truncatedPost = vi.fn(async () => ({}));
    const truncatedPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, state: 'CLOSED', baseRefName: 'main', headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: true })),
      postCommitStatus: truncatedPost,
    });
    const truncatedResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'closed' },
      truncatedPorts.ports,
    );
    expect(truncatedResult.posted).toBe(true);
    expect(truncatedResult.decision).toMatchObject({
      state: 'failure',
      reason: 'shared_head_limit_exceeded',
    });

    const nonMainList = vi.fn(async () => ({ pullNumbers: [], truncated: false }));
    const nonMainPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, state: 'CLOSED', baseRefName: 'dev', headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: nonMainList,
    });
    const nonMainResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'closed' },
      nonMainPorts.ports,
    );
    expect(nonMainResult.posted).toBe(false);
    expect(nonMainList).not.toHaveBeenCalled();
  });

  it('reevaluates surviving open siblings on previousHeadSha when a sibling PR advances via synchronize', async () => {
    const postCalls: Array<{ sha: string; state: string }> = [];
    const ports = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({
            number: 199,
            state: 'OPEN',
            baseRefName: 'main',
            headRefOid: HEAD_SHA,
          });
        }
        return makeSnapshot({
          number: 182,
          state: 'OPEN',
          baseRefName: 'main',
          headRefOid: OLD_SHA,
          comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async ({ sha }: { sha: string }) => ({
        pullNumbers: sha === OLD_SHA ? [182] : [199],
        truncated: false,
      })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        postCalls.push({ sha, state });
        return {};
      }),
    });

    const result = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'synchronize', previousHeadSha: OLD_SHA },
      ports.ports,
    );
    expect(result.posted).toBe(true);
    expect(postCalls).toEqual([
      { sha: HEAD_SHA, state: 'pending' },
      { sha: OLD_SHA, state: 'success' },
    ]);

    const singlePosts: string[] = [];
    const noSurvivingPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: vi.fn(async ({ sha }: { sha: string }) => ({
        pullNumbers: sha === OLD_SHA ? [] : [199],
        truncated: false,
      })),
      postCommitStatus: vi.fn(async ({ sha }: { sha: string }) => {
        singlePosts.push(sha);
        return {};
      }),
    });
    await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'synchronize', previousHeadSha: OLD_SHA },
      noSurvivingPorts.ports,
    );
    expect(singlePosts).toEqual([HEAD_SHA]);

    const sameShaList = vi.fn(async () => ({ pullNumbers: [199], truncated: false }));
    const sameShaPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: sameShaList,
    });
    await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'synchronize', previousHeadSha: HEAD_SHA },
      sameShaPorts.ports,
    );
    expect(sameShaList).toHaveBeenCalledTimes(1);

    const isolatedErrorPosts: Array<{ sha: string; state: string }> = [];
    const isolatedErrorPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({ number: 199, headRefOid: HEAD_SHA });
        }
        throw new Error('previous sibling fetch failed');
      }),
      listOpenPullRequestsForHead: vi.fn(async ({ sha }: { sha: string }) => ({
        pullNumbers: sha === OLD_SHA ? [182] : [199],
        truncated: false,
      })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        isolatedErrorPosts.push({ sha, state });
        return {};
      }),
    });
    await expect(
      runCodexGateUseCase(
        { ...baseConfig, pullNumber: 199, eventAction: 'synchronize', previousHeadSha: OLD_SHA },
        isolatedErrorPorts.ports,
      ),
    ).rejects.toThrow(/previous sibling fetch failed/);
    expect(isolatedErrorPosts).toEqual([
      { sha: HEAD_SHA, state: 'pending' },
      { sha: OLD_SHA, state: 'error' },
    ]);
  });

  it('resolves gate targets for pull_request_target, issue_comment, and workflow_dispatch', async () => {
    const { ports } = makeFakePorts();
    expect(
      await resolveGateTargetsUseCase(
        {
          ...baseConfig,
          eventName: 'pull_request_target',
          eventAction: 'synchronize',
          fallbackHeadSha: HEAD_SHA,
          previousHeadSha: OLD_SHA,
        },
        ports,
      ),
    ).toEqual({ headSha: HEAD_SHA, beforeSha: OLD_SHA, shouldRun: true });

    const openMainPorts = makeFakePorts({
      fetchPullRequestHead: vi.fn(async () => ({
        number: 182,
        state: 'OPEN',
        baseRefName: 'main',
        headRefOid: HEAD_SHA.toUpperCase(),
      })),
    });
    expect(
      await resolveGateTargetsUseCase(
        { ...baseConfig, eventName: 'issue_comment', fallbackHeadSha: null },
        openMainPorts.ports,
      ),
    ).toEqual({ headSha: HEAD_SHA, beforeSha: '', shouldRun: true });

    const closedPorts = makeFakePorts({
      fetchPullRequestHead: vi.fn(async () => ({
        number: 182,
        state: 'CLOSED',
        baseRefName: 'main',
        headRefOid: HEAD_SHA,
      })),
    });
    expect(
      await resolveGateTargetsUseCase(
        { ...baseConfig, eventName: 'issue_comment', fallbackHeadSha: null },
        closedPorts.ports,
      ),
    ).toEqual({ headSha: '', beforeSha: '', shouldRun: false });

    const nonMainPorts = makeFakePorts({
      fetchPullRequestHead: vi.fn(async () => ({
        number: 182,
        state: 'OPEN',
        baseRefName: 'dev',
        headRefOid: HEAD_SHA,
      })),
    });
    expect(
      await resolveGateTargetsUseCase(
        { ...baseConfig, eventName: 'workflow_dispatch', fallbackHeadSha: null },
        nonMainPorts.ports,
      ),
    ).toEqual({ headSha: '', beforeSha: '', shouldRun: false });
  });

  it('runs runReevaluateShaUseCase and enforces expectedHeadSha lock scoping', async () => {
    const postCalls: Array<{ sha: string; state: string }> = [];
    const reevalPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({
          number: 182,
          headRefOid: OLD_SHA,
          comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
        }),
      ),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: false })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        postCalls.push({ sha, state });
        return {};
      }),
    });
    const reevalRes = await runReevaluateShaUseCase(
      { ...baseConfig, pullNumber: 199, targetHeadSha: OLD_SHA },
      reevalPorts.ports,
    );
    expect(reevalRes.posted).toBe(true);
    expect(postCalls).toEqual([{ sha: OLD_SHA, state: 'success' }]);

    // If the triggering PR (#199) moved back onto OLD_SHA before the delayed
    // re-evaluation job ran, include its negative findings instead of posting
    // success solely from the approved sibling (#182).
    const returningFetched: number[] = [];
    const returningPosts: Array<{ sha: string; state: string; reason?: string }> = [];
    const returningPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        returningFetched.push(pullNumber);
        if (pullNumber === 182) {
          return makeSnapshot({
            number: 182,
            headRefOid: OLD_SHA,
            comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
          });
        }
        return makeSnapshot({
          number: 199,
          headRefOid: OLD_SHA,
          reviews: [makeReview({ state: 'CHANGES_REQUESTED', commitOid: OLD_SHA })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({
        pullNumbers: [182, 199],
        truncated: false,
      })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        returningPosts.push({ sha, state });
        return {};
      }),
    });
    const returningRes = await runReevaluateShaUseCase(
      { ...baseConfig, pullNumber: 199, targetHeadSha: OLD_SHA },
      returningPorts.ports,
    );
    expect(returningFetched).toEqual([182, 199]);
    expect(returningRes.decision).toMatchObject({
      action: 'status',
      state: 'failure',
      reason: 'codex_changes_requested',
    });
    expect(returningPosts).toEqual([{ sha: OLD_SHA, state: 'failure' }]);

    const errPosts: Array<{ sha: string; state: string }> = [];
    const errPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () => {
        throw new Error('reeval boom');
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: false })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        errPosts.push({ sha, state });
        return {};
      }),
    });
    await expect(
      runReevaluateShaUseCase(
        { ...baseConfig, pullNumber: 199, targetHeadSha: OLD_SHA },
        errPorts.ports,
      ),
    ).rejects.toThrow(/reeval boom/);
    expect(errPosts).toEqual([{ sha: OLD_SHA, state: 'error' }]);

    const movedPosts: Array<{ sha: string; state: string }> = [];
    const movedPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({ number: 199, headRefOid: HEAD_SHA });
        }
        return makeSnapshot({
          number: 182,
          headRefOid: OLD_SHA,
          comments: [makeComment({ body: makeReceiptBody(OLD_SHA.slice(0, 10)) })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: false })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        movedPosts.push({ sha, state });
        return {};
      }),
    });
    const movedRes = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, expectedHeadSha: OLD_SHA },
      movedPorts.ports,
    );
    expect(movedRes.posted).toBe(true);
    expect(movedPosts).toEqual([{ sha: OLD_SHA, state: 'success' }]);

    const movedNoSibling = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [], truncated: false })),
    });
    const movedSkip = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, expectedHeadSha: OLD_SHA },
      movedNoSibling.ports,
    );
    expect(movedSkip.posted).toBe(false);
    expect(movedSkip.decision).toMatchObject({ action: 'skip', reason: 'head_sha_moved' });
  });

  it('reevaluates surviving open siblings when a shared-head PR retargets off main', async () => {
    const postCalls: Array<{ sha: string; state: string }> = [];
    const departPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ pullNumber }: { pullNumber: number }) => {
        if (pullNumber === 199) {
          return makeSnapshot({
            number: 199,
            state: 'OPEN',
            baseRefName: 'release',
            headRefOid: HEAD_SHA,
            reviews: [makeReview({ state: 'CHANGES_REQUESTED', commitOid: HEAD_SHA })],
          });
        }
        return makeSnapshot({
          number: 182,
          state: 'OPEN',
          baseRefName: 'main',
          headRefOid: HEAD_SHA,
          comments: [makeComment({ body: makeReceiptBody(SHORT_HEAD) })],
        });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => ({ pullNumbers: [182], truncated: false })),
      postCommitStatus: vi.fn(async ({ sha, state }: { sha: string; state: string }) => {
        postCalls.push({ sha, state });
        return {};
      }),
    });
    const departResult = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'edited', previousBaseRef: 'main' },
      departPorts.ports,
    );
    expect(departResult.posted).toBe(true);
    expect(postCalls).toEqual([{ sha: HEAD_SHA, state: 'success' }]);

    const nonEditList = vi.fn(async () => ({ pullNumbers: [], truncated: false }));
    const nonEditPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () =>
        makeSnapshot({ number: 199, state: 'OPEN', baseRefName: 'release', headRefOid: HEAD_SHA }),
      ),
      listOpenPullRequestsForHead: nonEditList,
    });
    const nonEditRes = await runCodexGateUseCase(
      { ...baseConfig, pullNumber: 199, eventAction: 'opened', previousBaseRef: null },
      nonEditPorts.ports,
    );
    expect(nonEditRes.posted).toBe(false);
    expect(nonEditList).not.toHaveBeenCalled();
  });

  it('fetches PR head metadata via fetchPullRequestHead and fails cleanly on HTTP errors', async () => {
    const head = await fetchPullRequestHead({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 182,
      token: 'tok',
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          number: 182,
          state: 'open',
          base: { ref: 'main' },
          head: { sha: HEAD_SHA },
        }),
      ) as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(head).toEqual({
      number: 182,
      state: 'OPEN',
      baseRefName: 'main',
      headRefOid: HEAD_SHA,
    });

    await expect(
      fetchPullRequestHead({
        owner: 'driches',
        repo: 'vor',
        pullNumber: 182,
        token: 'tok',
        fetchImpl: vi.fn(async () => new Response('not found', { status: 404 })) as typeof fetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/HTTP 404/);
  });

  it('throws on invalid_head_sha without posting and handles best-effort error reporting properly', async () => {
    const postMock = vi.fn(async () => ({}));
    const { ports } = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () => makeSnapshot({ headRefOid: 'bad' })),
      postCommitStatus: postMock,
    });
    await expect(runCodexGateUseCase(baseConfig, ports)).rejects.toThrow(/invalid/i);
    expect(postMock).not.toHaveBeenCalled();

    const listErrPost = vi.fn(async () => {
      throw new Error('status down');
    });
    const listErrPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async ({ onHeadResolved }) => {
        onHeadResolved?.({
          number: 199,
          state: 'OPEN',
          baseRefName: 'main',
          headRefOid: HEAD_SHA,
          isCrossRepository: false,
        });
        return makeSnapshot({ number: 199 });
      }),
      listOpenPullRequestsForHead: vi.fn(async () => {
        throw new Error('pulls lookup failed');
      }),
      postCommitStatus: listErrPost,
    });
    await expect(runCodexGateUseCase(baseConfig, listErrPorts.ports)).rejects.toThrow(
      /pulls lookup failed/,
    );
    expect(listErrPost).toHaveBeenCalledTimes(1);

    const noFallbackPost = vi.fn(async () => ({}));
    const noFallbackPorts = makeFakePorts({
      fetchPullRequestSnapshot: vi.fn(async () => {
        throw new Error('graphql down');
      }),
      postCommitStatus: noFallbackPost,
    });
    await expect(runCodexGateUseCase(baseConfig, noFallbackPorts.ports)).rejects.toThrow(
      /graphql down/,
    );
    expect(noFallbackPost).not.toHaveBeenCalled();
  });
});

describe('outbound adapters', () => {
  it('fetches headPushedAt only on OID match, paginates timelineItems, and handles null PR', async () => {
    let step = 0;
    const fetchMock = vi.fn(async () => {
      step += 1;
      if (step === 1) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                number: 182,
                state: 'OPEN',
                baseRefName: 'main',
                headRefOid: HEAD_SHA,
                isCrossRepository: false,
                commits: {
                  nodes: [
                    { commit: { oid: HEAD_SHA.toUpperCase(), pushedDate: '2026-12-27T14:20:00Z' } },
                  ],
                },
                comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                timelineItems: {
                  pageInfo: { hasNextPage: true, endCursor: 't1' },
                  nodes: [
                    { __typename: 'BaseRefChangedEvent', createdAt: '2026-12-27T14:00:00Z' },
                    { __typename: 'HeadRefForcePushedEvent', createdAt: '2026-12-27T14:05:00Z' },
                  ],
                },
              },
            },
          },
        });
      }
      return jsonResponse({
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                pageInfo: { hasNextPage: true, endCursor: 't2' },
                nodes: [
                  { __typename: 'BaseRefChangedEvent', createdAt: '2026-12-27T14:10:00Z' },
                  { __typename: 'HeadRefForcePushedEvent', createdAt: '2026-12-27T14:01:00Z' },
                ],
              },
            },
          },
        },
      });
    });

    const snapshot = await fetchPullRequestSnapshot({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 182,
      token: 'tok',
      maxPages: 2,
      fetchImpl: fetchMock as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(snapshot.headPushedAt).toBe('2026-12-27T14:20:00Z');
    expect(snapshot.latestBaseRefChangedAt).toBe('2026-12-27T14:10:00Z');
    expect(snapshot.latestForcePushedAt).toBe('2026-12-27T14:05:00Z');
    expect(snapshot.timelineTruncated).toBe(true);

    const mismatchSnapshot = await fetchPullRequestSnapshot({
      owner: 'driches',
      repo: 'vor',
      pullNumber: 182,
      token: 'tok',
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          data: {
            repository: {
              pullRequest: {
                number: 182,
                state: 'OPEN',
                baseRefName: 'main',
                headRefOid: HEAD_SHA,
                isCrossRepository: false,
                commits: {
                  nodes: [{ commit: { oid: OLD_SHA, pushedDate: '2026-12-27T14:20:00Z' } }],
                },
                comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        }),
      ) as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(mismatchSnapshot.headPushedAt).toBeNull();

    await expect(
      fetchPullRequestSnapshot({
        owner: 'driches',
        repo: 'vor',
        pullNumber: 999,
        token: 'tok',
        fetchImpl: vi.fn(async () =>
          jsonResponse({ data: { repository: { pullRequest: null } } }),
        ) as typeof fetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/not found/);
  });

  it('retries 429 honoring capped Retry-After and retries network errors with backoff without retrying 403/404', async () => {
    const delays: number[] = [];
    let calls = 0;
    const retry429Fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '25' } });
      }
      return jsonResponse({ data: { repository: { pullRequest: null } } });
    });
    await expect(
      fetchPullRequestSnapshot({
        owner: 'driches',
        repo: 'vor',
        pullNumber: 1,
        token: 'tok',
        fetchImpl: retry429Fetch as typeof fetch,
        sleepImpl: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(/not found/);
    expect(delays).toEqual([10_000]);

    const netDelays: number[] = [];
    let netCalls = 0;
    const netFailFetch = vi.fn(async () => {
      netCalls += 1;
      throw new Error('socket hang up');
    });
    await expect(
      fetchPullRequestSnapshot({
        owner: 'driches',
        repo: 'vor',
        pullNumber: 1,
        token: 'tok',
        fetchImpl: netFailFetch as typeof fetch,
        sleepImpl: async (ms) => {
          netDelays.push(ms);
        },
      }),
    ).rejects.toThrow(/socket hang up/);
    expect(netCalls).toBe(3);
    expect(netDelays).toEqual([500, 1500]);

    for (const status of [403, 404]) {
      const noRetryFetch = vi.fn(async () => new Response('denied', { status }));
      await expect(
        fetchPullRequestSnapshot({
          owner: 'driches',
          repo: 'vor',
          pullNumber: 1,
          token: 'tok',
          fetchImpl: noRetryFetch as typeof fetch,
          sleepImpl: async () => {},
        }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}`));
      expect(noRetryFetch).toHaveBeenCalledTimes(1);
    }
  });

  it('paginates, filters, deduplicates, and sorts listOpenPullRequestsForHead', async () => {
    let page = 0;
    const fetchMock = vi.fn(async () => {
      page += 1;
      if (page === 1) {
        return new Response(
          JSON.stringify([
            {
              number: 205,
              state: 'open',
              base: { ref: 'main' },
              head: { sha: HEAD_SHA.toUpperCase() },
            },
            {
              number: 204,
              state: 'open',
              base: { ref: 'main' },
              head: { sha: OLD_SHA },
            },
            {
              number: 203,
              state: 'open',
              base: { ref: 'main' },
            },
            {
              number: 199,
              state: 'closed',
              base: { ref: 'main' },
              head: { sha: HEAD_SHA },
            },
            {
              number: 198,
              state: 'open',
              base: { ref: 'dev' },
              head: { sha: HEAD_SHA },
            },
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              link: '<https://api.github.com/repos/driches/vor/commits/abc/pulls?page=2>; rel="next"',
            },
          },
        );
      }
      return jsonResponse([
        { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
        { number: 205, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
      ]);
    });

    const result = await listOpenPullRequestsForHead({
      owner: 'driches',
      repo: 'vor',
      sha: HEAD_SHA,
      targetBaseBranch: 'main',
      token: 'tok',
      fetchImpl: fetchMock as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(result).toEqual({ pullNumbers: [182, 205], truncated: false });

    const truncated = await listOpenPullRequestsForHead({
      owner: 'driches',
      repo: 'vor',
      sha: HEAD_SHA,
      targetBaseBranch: 'main',
      token: 'tok',
      maxPages: 1,
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
            ]),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                link: '<https://api.github.com/repos/driches/vor/commits/abc/pulls?page=2>; rel="next"',
              },
            },
          ),
      ) as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(truncated).toEqual({ pullNumbers: [182], truncated: true });

    await expect(
      listOpenPullRequestsForHead({
        owner: 'driches',
        repo: 'vor',
        sha: HEAD_SHA,
        targetBaseBranch: 'main',
        token: 'tok',
        fetchImpl: vi.fn(async () => new Response('boom', { status: 500 })) as typeof fetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/HTTP 500/);

    await expect(
      listOpenPullRequestsForHead({
        owner: 'driches',
        repo: 'vor',
        sha: HEAD_SHA,
        targetBaseBranch: 'main',
        token: 'tok',
        fetchImpl: vi.fn(async () => jsonResponse({ not: 'array' })) as typeof fetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/non-array/);

    await expect(
      listOpenPullRequestsForHead({
        owner: 'driches',
        repo: 'vor',
        sha: HEAD_SHA,
        targetBaseBranch: 'main',
        token: 'tok',
        fetchImpl: vi.fn(
          async () =>
            new Response(JSON.stringify([]), {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                link: '<https://evil.example/steal-token?page=2>; rel="next"',
              },
            }),
        ) as typeof fetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/cross-origin/);
  });

  it('writes and appends step summary files and no-ops when path is undefined', () => {
    expect(() => createStepSummaryAdapter(undefined).writeSummary(['line'])).not.toThrow();

    const dir = mkdtempSync(join(tmpdir(), 'vor-gate-summary-'));
    try {
      const summaryPath = join(dir, 'summary.md');
      const adapter = createStepSummaryAdapter(summaryPath);
      adapter.writeSummary(['first']);
      adapter.writeSummary(['second']);
      expect(readFileSync(summaryPath, 'utf-8')).toBe('first\nsecond\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('standalone codex-review-gate CLI E2E', () => {
  it('runs via node .github/scripts/codex-review-gate.mjs for both success and error paths', async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mode: 'ok' | 'gql-error' = 'ok';
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        const url = req.url ?? '';
        res.setHeader('Content-Type', 'application/json');
        if (url === '/graphql') {
          if (mode === 'gql-error') {
            res.end(JSON.stringify({ errors: [{ message: 'simulated outage' }] }));
            return;
          }
          res.end(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    number: 182,
                    state: 'OPEN',
                    baseRefName: 'main',
                    headRefOid: HEAD_SHA,
                    isCrossRepository: false,
                    commits: {
                      nodes: [{ commit: { oid: HEAD_SHA, pushedDate: '2026-12-27T14:00:00Z' } }],
                    },
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          ...makeComment({
                            createdAt: '2026-12-27T14:23:04Z',
                            updatedAt: '2026-12-27T14:23:04Z',
                            body: makeReceiptBody(SHORT_HEAD),
                          }),
                          author: {
                            __typename: 'Bot',
                            login: CODEX_BOT_LOGIN,
                            databaseId: CODEX_BOT_USER_ID,
                          },
                        },
                      ],
                    },
                    reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                    timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  },
                },
              },
            }),
          );
          return;
        }
        if (url.includes(`/commits/${HEAD_SHA}/pulls`)) {
          res.end(
            JSON.stringify([
              { number: 182, state: 'open', base: { ref: 'main' }, head: { sha: HEAD_SHA } },
            ]),
          );
          return;
        }
        if (url.includes(`/statuses/${HEAD_SHA}`)) {
          posted.push({ url, body: JSON.parse(rawBody) as Record<string, unknown> });
          res.statusCode = 201;
          res.end(JSON.stringify({ id: 1 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'not found' }));
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind local mock server');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const scriptPath = resolve(process.cwd(), '.github/scripts/codex-review-gate.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'vor-gate-cli-'));
    const summaryPath = join(dir, 'summary.md');

    const runCli = (env: Record<string, string | undefined>) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolveRun, reject) => {
          const child = spawn(process.execPath, [scriptPath], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
          });
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('error', reject);
          child.on('close', (status) => {
            resolveRun({ status, stdout, stderr });
          });
        },
      );

    try {
      const okRun = await runCli({
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'driches/vor',
        GITHUB_API_URL: baseUrl,
        GITHUB_GRAPHQL_URL: `${baseUrl}/graphql`,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '999',
        GITHUB_TOKEN: 'test-token',
        GITHUB_STEP_SUMMARY: summaryPath,
        PR_NUMBER: '182',
        EVENT_ACTION: 'created',
      });
      expect(okRun.status).toBe(0);
      expect(okRun.stdout).toContain('-> success (codex_approved)');
      expect(readFileSync(summaryPath, 'utf-8')).toContain('Codex Review Gate (PR #182)');
      expect(posted[0]?.body).toMatchObject({ state: 'success', context: STATUS_CONTEXT });

      mode = 'gql-error';
      const errRun = await runCli({
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'driches/vor',
        GITHUB_API_URL: baseUrl,
        GITHUB_GRAPHQL_URL: `${baseUrl}/graphql`,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '1000',
        GITHUB_TOKEN: 'test-token',
        PR_NUMBER: '182',
        EVENT_ACTION: 'synchronize',
        EVENT_HEAD_SHA: HEAD_SHA,
      });
      expect(errRun.status).toBe(1);
      expect(errRun.stderr).toContain('simulated outage');
      expect(posted[1]?.body).toMatchObject({ state: 'error', context: STATUS_CONTEXT });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
