import {
  DEFAULT_MAX_PAGES,
  FULL_SHA_RE,
  MAX_SHARED_HEAD_PRS,
  STATUS_CONTEXT,
  aggregateHeadDecisions,
  evaluateCodexGate,
  truncateStatusDescription,
} from './domain.mjs';

export async function runCodexGateUseCase(config, ports) {
  const {
    owner,
    repo,
    pullNumber,
    token,
    targetBaseBranch,
    apiUrl,
    graphqlUrl,
    targetUrl,
    eventAction,
    fallbackHeadSha,
  } = config;
  const maxPages = ports.maxPages ?? DEFAULT_MAX_PAGES;
  const { sourceControl, summarySink, logger } = ports;

  let resolvedMeta = null;
  let postingStatus = false;
  let hasSurvivingOpenSiblings = false;

  try {
    const snapshot = await sourceControl.fetchPullRequestSnapshot({
      owner,
      repo,
      pullNumber,
      token,
      graphqlUrl,
      maxPages,
      onHeadResolved: (meta) => {
        resolvedMeta = meta;
      },
    });

    const primaryDecision = evaluateCodexGate(snapshot, {
      eventAction,
      targetBaseBranch,
    });

    let decision = primaryDecision;
    let shouldEvaluateSiblings = true;

    if (primaryDecision.action === 'skip') {
      const canReevaluateSiblings =
        primaryDecision.reason === 'pr_not_open' &&
        snapshot.baseRefName === targetBaseBranch &&
        typeof snapshot.headRefOid === 'string' &&
        FULL_SHA_RE.test(snapshot.headRefOid.toLowerCase());

      if (!canReevaluateSiblings) {
        logger.info(
          `codex-review-gate: skipped PR #${pullNumber} (${primaryDecision.reason}): ${primaryDecision.description}`,
        );
        summarySink.writeSummary([
          `### Codex Review Gate (PR #${pullNumber})`,
          '',
          `- Action: skipped (\`${primaryDecision.reason}\`)`,
          `- Detail: ${primaryDecision.description}`,
        ]);
        return { decision: primaryDecision, snapshot, posted: false };
      }

      // Closing a duplicate PR that shared a head SHA removes it from aggregation,
      // so re-evaluate any surviving open siblings targeting the base branch.
      // Addressing #219 (review comment 5102463628).
      const sharedPrsResult = await sourceControl.listOpenPullRequestsForHead({
        owner,
        repo,
        sha: snapshot.headRefOid,
        targetBaseBranch,
        token,
        apiUrl,
        maxPages,
      });

      const siblingPrNumbers = sharedPrsResult.pullNumbers.filter((num) => num !== pullNumber);
      if (!sharedPrsResult.truncated && siblingPrNumbers.length === 0) {
        logger.info(
          `codex-review-gate: skipped PR #${pullNumber} (${primaryDecision.reason}): ${primaryDecision.description}`,
        );
        summarySink.writeSummary([
          `### Codex Review Gate (PR #${pullNumber})`,
          '',
          `- Action: skipped (\`${primaryDecision.reason}\`)`,
          `- Detail: ${primaryDecision.description}`,
        ]);
        return { decision: primaryDecision, snapshot, posted: false };
      }

      if (sharedPrsResult.truncated || siblingPrNumbers.length > MAX_SHARED_HEAD_PRS) {
        decision = {
          action: 'status',
          state: 'failure',
          reason: 'shared_head_limit_exceeded',
          description: truncateStatusDescription(
            `Codex gate failed: too many open PRs share head ${snapshot.headRefOid.slice(0, 10)}.`,
          ),
        };
      } else {
        hasSurvivingOpenSiblings = true;
        const targetHeadSha = snapshot.headRefOid.toLowerCase();
        const evaluations = [];
        for (const siblingNumber of siblingPrNumbers) {
          const siblingSnapshot = await sourceControl.fetchPullRequestSnapshot({
            owner,
            repo,
            pullNumber: siblingNumber,
            token,
            graphqlUrl,
            maxPages,
          });
          if (
            typeof siblingSnapshot.headRefOid !== 'string' ||
            siblingSnapshot.headRefOid.toLowerCase() !== targetHeadSha
          ) {
            continue;
          }
          const siblingDecision = evaluateCodexGate(siblingSnapshot, {
            eventAction: '',
            targetBaseBranch,
          });
          evaluations.push({ pullNumber: siblingNumber, decision: siblingDecision });
        }
        decision = aggregateHeadDecisions(evaluations);
        if (decision.action === 'skip') {
          logger.info(
            `codex-review-gate: skipped PR #${pullNumber} (${decision.reason}): ${decision.description}`,
          );
          summarySink.writeSummary([
            `### Codex Review Gate (PR #${pullNumber})`,
            '',
            `- Action: skipped (\`${decision.reason}\`)`,
            `- Detail: ${decision.description}`,
          ]);
          return { decision, snapshot, posted: false };
        }
      }
      shouldEvaluateSiblings = false;
    }

    if (shouldEvaluateSiblings && primaryDecision.reason === 'invalid_head_sha') {
      throw new Error(primaryDecision.description);
    }

    if (shouldEvaluateSiblings) {
      const sharedPrsResult = await sourceControl.listOpenPullRequestsForHead({
        owner,
        repo,
        sha: snapshot.headRefOid,
        targetBaseBranch,
        token,
        apiUrl,
        maxPages,
      });

      const siblingPrNumbers = sharedPrsResult.pullNumbers.filter((num) => num !== pullNumber);
      if (sharedPrsResult.truncated || siblingPrNumbers.length > MAX_SHARED_HEAD_PRS) {
        decision = {
          action: 'status',
          state: 'failure',
          reason: 'shared_head_limit_exceeded',
          description: truncateStatusDescription(
            `Codex gate failed: too many open PRs share head ${snapshot.headRefOid.slice(0, 10)}.`,
          ),
        };
      } else if (siblingPrNumbers.length > 0) {
        const targetHeadSha = snapshot.headRefOid.toLowerCase();
        const evaluations = [{ pullNumber, decision: primaryDecision }];
        for (const siblingNumber of siblingPrNumbers) {
          const siblingSnapshot = await sourceControl.fetchPullRequestSnapshot({
            owner,
            repo,
            pullNumber: siblingNumber,
            token,
            graphqlUrl,
            maxPages,
          });
          // Recheck the fetched sibling head SHA to guard against stacked PRs or a
          // concurrent push moving the sibling off `snapshot.headRefOid` between
          // associated-PR lookup and GraphQL snapshot fetch. Addressing #219 (review).
          if (
            typeof siblingSnapshot.headRefOid !== 'string' ||
            siblingSnapshot.headRefOid.toLowerCase() !== targetHeadSha
          ) {
            continue;
          }
          // Sibling PRs are evaluated without the triggering PR's transient EVENT_ACTION.
          const siblingDecision = evaluateCodexGate(siblingSnapshot, {
            eventAction: '',
            targetBaseBranch,
          });
          evaluations.push({ pullNumber: siblingNumber, decision: siblingDecision });
        }
        decision = aggregateHeadDecisions(evaluations);
      }
    }

    postingStatus = true;
    await sourceControl.postCommitStatus({
      owner,
      repo,
      sha: snapshot.headRefOid,
      state: decision.state,
      description: decision.description,
      targetUrl,
      context: STATUS_CONTEXT,
      token,
      apiUrl,
    });
    postingStatus = false;

    logger.info(
      `codex-review-gate: PR #${pullNumber} head ${snapshot.headRefOid} -> ${decision.state} (${decision.reason}): ${decision.description}`,
    );
    summarySink.writeSummary([
      `### Codex Review Gate (PR #${pullNumber})`,
      '',
      `- Head commit: \`${snapshot.headRefOid}\``,
      `- Fork PR: \`${String(snapshot.isCrossRepository)}\``,
      `- Status: \`${decision.state}\` (\`${decision.reason}\`)`,
      `- Detail: ${decision.description}`,
    ]);
    return { decision, snapshot, posted: true };
  } catch (error) {
    if (!postingStatus) {
      const resolvedOpenMain =
        resolvedMeta !== null &&
        resolvedMeta.state === 'OPEN' &&
        resolvedMeta.baseRefName === targetBaseBranch &&
        typeof resolvedMeta.headRefOid === 'string' &&
        FULL_SHA_RE.test(resolvedMeta.headRefOid.toLowerCase());
      const resolvedHasSurviving =
        hasSurvivingOpenSiblings &&
        resolvedMeta !== null &&
        typeof resolvedMeta.headRefOid === 'string' &&
        FULL_SHA_RE.test(resolvedMeta.headRefOid.toLowerCase());

      const targetSha =
        resolvedOpenMain || resolvedHasSurviving
          ? resolvedMeta.headRefOid
          : resolvedMeta === null && fallbackHeadSha !== null && FULL_SHA_RE.test(fallbackHeadSha)
            ? fallbackHeadSha
            : null;

      if (targetSha !== null) {
        try {
          await sourceControl.postCommitStatus({
            owner,
            repo,
            sha: targetSha,
            state: 'error',
            description: `Codex gate error: ${error instanceof Error ? error.message : String(error)}`,
            targetUrl,
            context: STATUS_CONTEXT,
            token,
            apiUrl,
          });
        } catch {
          /* Preserve the original failure when best-effort error status reporting also fails. */
        }
      }
    }
    throw error;
  }
}
