import { DEFAULT_MAX_PAGES, STATUS_CONTEXT, truncateStatusDescription } from './domain.mjs';

const MAX_FETCH_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [500, 1500, 3000];
const MAX_RETRY_AFTER_MS = 10_000;

const INITIAL_PR_QUERY = `
query CodexGateInitial($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      state
      baseRefName
      headRefOid
      isCrossRepository
      commits(last: 1) {
        nodes {
          commit {
            oid
            pushedDate
          }
        }
      }
      comments(first: 100) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          body
          createdAt
          updatedAt
          lastEditedAt
          author {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
          editor {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
        }
      }
      reviews(first: 100) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          state
          body
          createdAt
          updatedAt
          submittedAt
          lastEditedAt
          commit {
            oid
          }
          author {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
          editor {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
        }
      }
      timelineItems(first: 100, itemTypes: [BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          __typename
          ... on BaseRefChangedEvent {
            createdAt
            currentRefName
            previousRefName
          }
          ... on HeadRefForcePushedEvent {
            createdAt
            afterCommit {
              oid
            }
          }
        }
      }
    }
  }
}
`;

const MORE_COMMENTS_QUERY = `
query CodexGateComments($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          body
          createdAt
          updatedAt
          lastEditedAt
          author {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
          editor {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
        }
      }
    }
  }
}
`;

const MORE_REVIEWS_QUERY = `
query CodexGateReviews($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          databaseId
          state
          body
          createdAt
          updatedAt
          submittedAt
          lastEditedAt
          commit {
            oid
          }
          author {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
          editor {
            __typename
            login
            ... on Bot {
              databaseId
            }
          }
        }
      }
    }
  }
}
`;

const MORE_TIMELINE_QUERY = `
query CodexGateTimeline($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      timelineItems(first: 100, after: $after, itemTypes: [BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          __typename
          ... on BaseRefChangedEvent {
            createdAt
            currentRefName
            previousRefName
          }
          ... on HeadRefForcePushedEvent {
            createdAt
            afterCommit {
              oid
            }
          }
        }
      }
    }
  }
}
`;

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(response, fallbackMs) {
  const raw = response.headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

async function fetchWithRetry(
  url,
  init,
  { fetchImpl = globalThis.fetch, sleepImpl = defaultSleep },
) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    const fallbackDelay =
      RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
    try {
      const response = await fetchImpl(url, init);
      if (response.ok || !isRetryableStatus(response.status) || attempt === MAX_FETCH_ATTEMPTS) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
      await sleepImpl(parseRetryAfterMs(response, fallbackDelay));
      continue;
    } catch (error) {
      lastError = error;
      if (attempt === MAX_FETCH_ATTEMPTS) {
        throw error;
      }
    }
    await sleepImpl(fallbackDelay);
  }
  throw lastError;
}

function normalizeActor(node) {
  if (node === null || typeof node !== 'object') return null;
  return {
    typename: typeof node.__typename === 'string' ? node.__typename : null,
    login: typeof node.login === 'string' ? node.login : null,
    databaseId: typeof node.databaseId === 'number' ? node.databaseId : null,
  };
}

function normalizeComment(node) {
  return {
    databaseId: typeof node.databaseId === 'number' ? node.databaseId : 0,
    body: typeof node.body === 'string' ? node.body : '',
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
    updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : null,
    lastEditedAt: typeof node.lastEditedAt === 'string' ? node.lastEditedAt : null,
    author: normalizeActor(node.author),
    editor: normalizeActor(node.editor),
  };
}

function normalizeReview(node) {
  return {
    databaseId: typeof node.databaseId === 'number' ? node.databaseId : 0,
    state: typeof node.state === 'string' ? node.state : '',
    body: typeof node.body === 'string' ? node.body : '',
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
    updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : null,
    submittedAt: typeof node.submittedAt === 'string' ? node.submittedAt : null,
    lastEditedAt: typeof node.lastEditedAt === 'string' ? node.lastEditedAt : null,
    commitOid: node.commit && typeof node.commit.oid === 'string' ? node.commit.oid : null,
    author: normalizeActor(node.author),
    editor: normalizeActor(node.editor),
  };
}

function pickLatestIsoTimestamp(current, candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return current;
  if (current === null) return candidate;
  const currentMs = Date.parse(current);
  const candidateMs = Date.parse(candidate);
  if (!Number.isFinite(candidateMs)) return candidate;
  if (!Number.isFinite(currentMs)) return current;
  return candidateMs > currentMs ? candidate : current;
}

function applyTimelineNodes(state, nodes) {
  for (const node of nodes ?? []) {
    if (!node || typeof node !== 'object') continue;
    if (node.__typename === 'BaseRefChangedEvent') {
      state.latestBaseRefChangedAt = pickLatestIsoTimestamp(
        state.latestBaseRefChangedAt,
        node.createdAt,
      );
    } else if (node.__typename === 'HeadRefForcePushedEvent') {
      state.latestForcePushedAt = pickLatestIsoTimestamp(state.latestForcePushedAt, node.createdAt);
    }
  }
}

async function runGraphqlQuery({ query, variables, token, graphqlUrl, fetchImpl, sleepImpl }) {
  const response = await fetchWithRetry(
    graphqlUrl,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'driches-vor-codex-review-gate',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ query, variables }),
    },
    { fetchImpl, sleepImpl },
  );

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`GraphQL request failed with HTTP ${response.status}: ${bodyText}`);
  }

  const payload = await response.json();
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    const messages = payload.errors.map((err) => err?.message ?? 'unknown error').join('; ');
    throw new Error(`GraphQL returned errors: ${messages}`);
  }
  return payload?.data;
}

export async function fetchPullRequestSnapshot({
  owner,
  repo,
  pullNumber,
  token,
  graphqlUrl = 'https://api.github.com/graphql',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  maxPages = DEFAULT_MAX_PAGES,
  onHeadResolved,
}) {
  const initialData = await runGraphqlQuery({
    query: INITIAL_PR_QUERY,
    variables: { owner, repo, number: pullNumber },
    token,
    graphqlUrl,
    fetchImpl,
    sleepImpl,
  });

  const pr = initialData?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request #${pullNumber} not found in ${owner}/${repo}.`);
  }

  const meta = {
    number: pr.number,
    state: pr.state,
    baseRefName: pr.baseRefName,
    headRefOid: pr.headRefOid,
    isCrossRepository: Boolean(pr.isCrossRepository),
  };
  if (typeof onHeadResolved === 'function') {
    onHeadResolved(meta);
  }

  // Only trust server-side `pushedDate` matching the current head OID, never
  // client-controlled `committedDate`.
  const lastCommitNode = pr.commits?.nodes?.[pr.commits.nodes.length - 1]?.commit ?? null;
  const headPushedAt =
    lastCommitNode &&
    typeof lastCommitNode.oid === 'string' &&
    typeof pr.headRefOid === 'string' &&
    lastCommitNode.oid.toLowerCase() === pr.headRefOid.toLowerCase() &&
    typeof lastCommitNode.pushedDate === 'string'
      ? lastCommitNode.pushedDate
      : null;

  const comments = (pr.comments?.nodes ?? []).map(normalizeComment);
  let commentsHasNext = Boolean(pr.comments?.pageInfo?.hasNextPage);
  let commentsCursor = pr.comments?.pageInfo?.endCursor ?? null;
  let commentsPages = 1;

  while (commentsHasNext && commentsPages < maxPages) {
    const pageData = await runGraphqlQuery({
      query: MORE_COMMENTS_QUERY,
      variables: { owner, repo, number: pullNumber, after: commentsCursor },
      token,
      graphqlUrl,
      fetchImpl,
      sleepImpl,
    });
    const connection = pageData?.repository?.pullRequest?.comments;
    if (!connection) {
      throw new Error(`Missing comments connection while paginating PR #${pullNumber}.`);
    }
    comments.push(...(connection.nodes ?? []).map(normalizeComment));
    commentsHasNext = Boolean(connection.pageInfo?.hasNextPage);
    commentsCursor = connection.pageInfo?.endCursor ?? null;
    commentsPages += 1;
  }

  const reviews = (pr.reviews?.nodes ?? []).map(normalizeReview);
  let reviewsHasNext = Boolean(pr.reviews?.pageInfo?.hasNextPage);
  let reviewsCursor = pr.reviews?.pageInfo?.endCursor ?? null;
  let reviewsPages = 1;

  while (reviewsHasNext && reviewsPages < maxPages) {
    const pageData = await runGraphqlQuery({
      query: MORE_REVIEWS_QUERY,
      variables: { owner, repo, number: pullNumber, after: reviewsCursor },
      token,
      graphqlUrl,
      fetchImpl,
      sleepImpl,
    });
    const connection = pageData?.repository?.pullRequest?.reviews;
    if (!connection) {
      throw new Error(`Missing reviews connection while paginating PR #${pullNumber}.`);
    }
    reviews.push(...(connection.nodes ?? []).map(normalizeReview));
    reviewsHasNext = Boolean(connection.pageInfo?.hasNextPage);
    reviewsCursor = connection.pageInfo?.endCursor ?? null;
    reviewsPages += 1;
  }

  const timelineState = {
    latestBaseRefChangedAt: null,
    latestForcePushedAt: null,
  };
  applyTimelineNodes(timelineState, pr.timelineItems?.nodes ?? []);
  let timelineHasNext = Boolean(pr.timelineItems?.pageInfo?.hasNextPage);
  let timelineCursor = pr.timelineItems?.pageInfo?.endCursor ?? null;
  let timelinePages = 1;

  while (timelineHasNext && timelinePages < maxPages) {
    const pageData = await runGraphqlQuery({
      query: MORE_TIMELINE_QUERY,
      variables: { owner, repo, number: pullNumber, after: timelineCursor },
      token,
      graphqlUrl,
      fetchImpl,
      sleepImpl,
    });
    const connection = pageData?.repository?.pullRequest?.timelineItems;
    if (!connection) {
      throw new Error(`Missing timelineItems connection while paginating PR #${pullNumber}.`);
    }
    applyTimelineNodes(timelineState, connection.nodes ?? []);
    timelineHasNext = Boolean(connection.pageInfo?.hasNextPage);
    timelineCursor = connection.pageInfo?.endCursor ?? null;
    timelinePages += 1;
  }

  return {
    ...meta,
    comments,
    reviews,
    commentsTruncated: commentsHasNext,
    reviewsTruncated: reviewsHasNext,
    timelineTruncated: timelineHasNext,
    headPushedAt,
    latestBaseRefChangedAt: timelineState.latestBaseRefChangedAt,
    latestForcePushedAt: timelineState.latestForcePushedAt,
  };
}

function parseNextLinkUrl(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part);
    if (match) return match[1];
  }
  return null;
}

export async function listOpenPullRequestsForHead({
  owner,
  repo,
  sha,
  targetBaseBranch,
  token,
  apiUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const apiOrigin = new URL(apiUrl).origin;
  const normalizedSha = String(sha ?? '').toLowerCase();
  const pullNumbers = new Set();
  let nextUrl = `${apiUrl}/repos/${owner}/${repo}/commits/${sha}/pulls?per_page=100`;
  let pages = 0;

  while (nextUrl && pages < maxPages) {
    if (new URL(nextUrl).origin !== apiOrigin) {
      throw new Error(`Refusing cross-origin pagination URL: ${nextUrl}`);
    }
    const response = await fetchWithRetry(
      nextUrl,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'driches-vor-codex-review-gate',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
      { fetchImpl, sleepImpl },
    );

    if (!response.ok) {
      const bodyText = await response.text();
      throw new Error(`Associated PR lookup failed with HTTP ${response.status}: ${bodyText}`);
    }

    const pulls = await response.json();
    if (!Array.isArray(pulls)) {
      throw new Error('Associated PR lookup returned a non-array response.');
    }

    // GitHub's commits/{sha}/pulls endpoint returns any PR containing `sha`
    // in its history, not only PRs whose head is `sha`. Filter to exact head
    // matches so stacked descendant PRs cannot leak approvals or findings onto
    // an ancestor commit. Addressing #219 (review comment 5081849291).
    for (const pr of pulls) {
      if (
        pr &&
        typeof pr.number === 'number' &&
        pr.state === 'open' &&
        pr.base?.ref === targetBaseBranch &&
        typeof pr.head?.sha === 'string' &&
        pr.head.sha.toLowerCase() === normalizedSha
      ) {
        pullNumbers.add(pr.number);
      }
    }

    const linkNext = parseNextLinkUrl(response.headers?.get?.('link'));
    nextUrl = linkNext;
    pages += 1;
  }

  return {
    pullNumbers: Array.from(pullNumbers).sort((a, b) => a - b),
    truncated: nextUrl !== null,
  };
}

export async function postCommitStatus({
  owner,
  repo,
  sha,
  state,
  description,
  targetUrl,
  context = STATUS_CONTEXT,
  token,
  apiUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
}) {
  const url = `${apiUrl}/repos/${owner}/${repo}/statuses/${sha}`;
  const body = {
    state,
    context,
    description: truncateStatusDescription(description),
    ...(targetUrl ? { target_url: targetUrl } : {}),
  };

  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'driches-vor-codex-review-gate',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(body),
    },
    { fetchImpl, sleepImpl },
  );

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`Commit status request failed with HTTP ${response.status}: ${bodyText}`);
  }
  return response.json();
}

export async function fetchPullRequestHead({
  owner,
  repo,
  pullNumber,
  token,
  apiUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
}) {
  const url = `${apiUrl}/repos/${owner}/${repo}/pulls/${pullNumber}`;
  const response = await fetchWithRetry(
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'driches-vor-codex-review-gate',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
    { fetchImpl, sleepImpl },
  );

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`Pull request head lookup failed with HTTP ${response.status}: ${bodyText}`);
  }

  const pr = await response.json();
  return {
    number: typeof pr?.number === 'number' ? pr.number : pullNumber,
    state: typeof pr?.state === 'string' ? pr.state.toUpperCase() : '',
    baseRefName: typeof pr?.base?.ref === 'string' ? pr.base.ref : '',
    headRefOid: typeof pr?.head?.sha === 'string' ? pr.head.sha : '',
  };
}

export function createGitHubGateAdapter(deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sleepImpl = deps.sleepImpl ?? defaultSleep;

  return {
    fetchPullRequestHead: (args) => fetchPullRequestHead({ ...args, fetchImpl, sleepImpl }),
    fetchPullRequestSnapshot: (args) => fetchPullRequestSnapshot({ ...args, fetchImpl, sleepImpl }),
    listOpenPullRequestsForHead: (args) =>
      listOpenPullRequestsForHead({ ...args, fetchImpl, sleepImpl }),
    postCommitStatus: (args) => postCommitStatus({ ...args, fetchImpl, sleepImpl }),
  };
}
